/**
 * A ticket provider belongs to one workspace (issue #867). Real Postgres and
 * Redis, the real `syncAllTickets`, task service, repo lookup and trigger
 * fan-out; only the ticket host is played (each provider answers with the
 * tickets the test filed under its `marker`).
 *
 * What is proved:
 *   - the upgrade changes no existing provider's routing: the migration marks
 *     every provider that exists deployment-wide, and such a provider routes
 *     as before — on a sign-in install with one real workspace (the oldest
 *     workspace there is the memberless `default` one), with sign-in off
 *     (repos filed under `default`, or with no workspace at all), and on a
 *     multi-workspace install where the repo's one registrant is not the
 *     oldest workspace;
 *   - a provider with a workspace keeps its tickets' tasks and trigger
 *     firings there and nowhere else, whichever workspaces registered the
 *     repo URL, with that workspace's repo row;
 *   - a provider whose workspace is deleted starts nothing: it neither moves
 *     to another workspace nor falls back to deployment-wide routing.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { repos, tasks, ticketProviders, workflowRuns, workspaces } from "../db/schema.js";
import { syncAllTickets } from "./ticket-sync-service.js";
import { getWorkLinkStatuses } from "./work-link-status-service.js";
import { createRepo } from "./repo-service.js";
import { getRedisClient } from "./event-bus.js";
import { reconcileQueue } from "./reconcile-queue.js";
import { taskQueue } from "../workers/task-worker.js";
import { workflowRunQueue } from "../workers/workflow-worker.js";
import {
  insertRepo,
  insertWorkflow,
  insertWorkflowTrigger,
  insertWorkspace,
} from "../test-utils/integration/fixtures.js";

// The ticket host: a provider whose config carries `marker` answers with the
// tickets filed under it.
const outside = vi.hoisted(() => ({
  tickets: new Map<string, Array<Record<string, unknown>>>(),
}));

vi.mock("@optio/ticket-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@optio/ticket-providers")>()),
  getTicketProvider: () => ({
    fetchActionableTickets: async (config: { marker?: string }) =>
      outside.tickets.get(config.marker ?? "") ?? [],
    fetchTicketComments: async () => [
      { author: "reporter", body: "confidential comment", createdAt: "2026-11-01T00:00:00Z" },
    ],
    addComment: async () => {},
    fetchTicketState: async () => "done",
  }),
}));

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  "../db/migrations/1795992000_ticket_provider_workspace.sql",
);

const uniq = () => randomUUID().slice(0, 8);

/**
 * A provider that has finished its first sweep (so its tickets auto-queue and
 * fire triggers). With a workspace it is that workspace's; `"pre-upgrade"`
 * is a row as it was before the migration (neither column set).
 */
async function insertProvider(
  workspaceId: string | "pre-upgrade",
  config: Record<string, unknown>,
  source = "linear",
) {
  const marker = `m-${uniq()}`;
  const [row] = await db
    .insert(ticketProviders)
    .values({
      source,
      workspaceId: workspaceId === "pre-upgrade" ? null : workspaceId,
      config: { ...config, marker },
      enabled: true,
      initialSyncAt: new Date(Date.now() - 60_000),
    })
    .returning();
  return { ...row, marker };
}

const providerRow = async (id: string) =>
  (await db.select().from(ticketProviders).where(eq(ticketProviders.id, id)))[0];

/** The workspace migration 0022 creates on every install: the oldest, with no members. */
async function defaultWorkspaceId() {
  const [row] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.slug, "default"));
  return row.id;
}

/** A Job in `workspaceId` with a ticket trigger on `label`. */
async function ticketJob(workspaceId: string | null, source: string, label: string) {
  const job = await insertWorkflow({ workspaceId });
  await insertWorkflowTrigger(job.id, {
    workflowId: job.id,
    targetType: "job",
    type: "ticket",
    config: { source, labels: [label] },
  });
  return job;
}

function fileTicket(marker: string, over: Record<string, unknown> = {}) {
  const externalId = `LIN-${uniq()}`;
  const label = `l-${uniq()}`;
  outside.tickets.set(marker, [
    {
      externalId,
      source: "linear",
      title: `Private incident ${externalId}`,
      body: "Confidential details",
      url: `https://linear.app/it/issue/${externalId}`,
      labels: [label],
      metadata: {},
      ...over,
    },
  ]);
  return { externalId, label };
}

const tasksFor = (externalId: string) =>
  db.select().from(tasks).where(eq(tasks.ticketExternalId, externalId));

const runsOf = (jobId: string) =>
  db.select().from(workflowRuns).where(eq(workflowRuns.workflowId, jobId));

afterAll(async () => {
  await Promise.allSettled([
    taskQueue.close(),
    workflowRunQueue.close(),
    reconcileQueue.close(),
    getRedisClient().quit(),
  ]);
});

describe("the upgrade changes no existing provider's routing", () => {
  // Rows as they were before the upgrade, then the migration itself,
  // statement by statement, as the runner applies it once (the columns exist
  // already in this database, so its ALTERs are their own no-ops).
  let signIn: Awaited<ReturnType<typeof insertProvider>>;
  let authOffDefault: Awaited<ReturnType<typeof insertProvider>>;
  let authOffNoWorkspace: Awaited<ReturnType<typeof insertProvider>>;
  let multi: Awaited<ReturnType<typeof insertProvider>>;
  let assigned: Awaited<ReturnType<typeof insertProvider>>;
  let assignedWorkspace: string;

  beforeAll(async () => {
    signIn = await insertProvider("pre-upgrade", {});
    authOffDefault = await insertProvider("pre-upgrade", {}, "github");
    authOffNoWorkspace = await insertProvider("pre-upgrade", {}, "github");
    multi = await insertProvider("pre-upgrade", {});
    assignedWorkspace = (await insertWorkspace()).id;
    assigned = await insertProvider(assignedWorkspace, {});
    for (const statement of readFileSync(MIGRATION, "utf-8").split("--> statement-breakpoint")) {
      await db.execute(sql.raw(statement));
    }
  });

  const pointAt = (provider: { id: string; config: unknown }, repoUrl: string) =>
    db
      .update(ticketProviders)
      .set({ config: { ...(provider.config as Record<string, unknown>), repoUrl } })
      .where(eq(ticketProviders.id, provider.id));

  it("marks existing providers deployment-wide and assigns none to a workspace", async () => {
    for (const p of [signIn, authOffDefault, authOffNoWorkspace, multi]) {
      expect(await providerRow(p.id)).toMatchObject({ workspaceId: null, deploymentWide: true });
    }
    // One that has a workspace is left as it is.
    expect(await providerRow(assigned.id)).toMatchObject({
      workspaceId: assignedWorkspace,
      deploymentWide: false,
    });
    // The two states never mix.
    await expect(
      db
        .update(ticketProviders)
        .set({ deploymentWide: true })
        .where(eq(ticketProviders.id, assigned.id)),
    ).rejects.toThrow();
  });

  it("(a) sign-in install, one real workspace: tasks stay in it, not in the memberless default", async () => {
    // The oldest workspace is `default` (no members); the first person to
    // sign in got a workspace of their own, and registered the repo there.
    const defaultWs = await defaultWorkspaceId();
    const real = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: real.id, defaultAgentType: "codex" });
    await pointAt(signIn, repo.repoUrl);
    const { externalId, label } = fileTicket(signIn.marker);
    const realJob = await ticketJob(real.id, "linear", label);
    const defaultJob = await ticketJob(defaultWs, "linear", label);

    await syncAllTickets();

    const created = await tasksFor(externalId);
    expect(created).toHaveLength(1);
    expect(created[0].workspaceId).toBe(real.id);
    expect(created[0].agentType).toBe("codex");
    expect(await runsOf(realJob.id)).toHaveLength(1);
    expect(await runsOf(defaultJob.id)).toHaveLength(0);
  });

  it("(b) sign-in off, repo filed under default (what createRepo does with no workspace)", async () => {
    const defaultWs = await defaultWorkspaceId();
    const path = `acme/app-${uniq()}`;
    // The real service, called as the repos route calls it with no req.user.
    const repo = await createRepo({
      repoUrl: `https://git.selfhosted.example/${path}`,
      fullName: path,
    });
    expect(repo.workspaceId).toBe(defaultWs);
    await db.update(repos).set({ defaultAgentType: "codex" }).where(eq(repos.id, repo.id));
    const { externalId, label } = fileTicket(authOffDefault.marker, {
      source: "github",
      repo: path,
    });
    // Work made with sign-in off has no workspace.
    const job = await ticketJob(null, "github", label);

    await syncAllTickets();

    const created = await tasksFor(externalId);
    expect(created).toHaveLength(1);
    expect(created[0].repoUrl).toBe(repo.repoUrl);
    expect(created[0].workspaceId).toBe(defaultWs);
    expect(created[0].agentType).toBe("codex");
    expect(await runsOf(job.id)).toHaveLength(1);
  });

  it("(b) sign-in off, repo row with no workspace at all (older installs)", async () => {
    const path = `acme/app-${uniq()}`;
    const repo = await insertRepo({
      workspaceId: null,
      repoUrl: `https://git.selfhosted.example/${path}`,
      fullName: path,
      defaultAgentType: "codex",
    });
    const { externalId, label } = fileTicket(authOffNoWorkspace.marker, {
      source: "github",
      repo: path,
    });
    const job = await ticketJob(null, "github", label);

    await syncAllTickets();

    const created = await tasksFor(externalId);
    expect(created).toHaveLength(1);
    // The short name still resolves to the registered self-hosted repo, the
    // task has no workspace (so the worker finds the same repo row), and
    // the repo's settings still apply.
    expect(created[0].repoUrl).toBe(repo.repoUrl);
    expect(created[0].workspaceId).toBeNull();
    expect(created[0].agentType).toBe("codex");
    expect(await runsOf(job.id)).toHaveLength(1);
  });

  it("(c) several workspaces: tickets keep following the repo's one registrant", async () => {
    const defaultWs = await defaultWorkspaceId();
    const bystander = await insertWorkspace();
    const registrant = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: registrant.id, defaultAgentType: "codex" });
    await pointAt(multi, repo.repoUrl);
    const { externalId, label } = fileTicket(multi.marker);
    const registrantJob = await ticketJob(registrant.id, "linear", label);
    const bystanderJob = await ticketJob(bystander.id, "linear", label);
    const defaultJob = await ticketJob(defaultWs, "linear", label);

    await syncAllTickets();

    const created = await tasksFor(externalId);
    expect(created).toHaveLength(1);
    expect(created[0].workspaceId).toBe(registrant.id);
    expect(created[0].agentType).toBe("codex");
    expect(await runsOf(registrantJob.id)).toHaveLength(1);
    expect(await runsOf(bystanderJob.id)).toHaveLength(0);
    expect(await runsOf(defaultJob.id)).toHaveLength(0);
  });

  it("given a workspace, such a provider stops following the repo", async () => {
    const registrant = await insertWorkspace();
    const chosen = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: registrant.id, defaultAgentType: "codex" });
    await pointAt(multi, repo.repoUrl);
    // What PATCH /api/tickets/providers/:id writes.
    await db
      .update(ticketProviders)
      .set({ workspaceId: chosen.id, deploymentWide: false })
      .where(eq(ticketProviders.id, multi.id));
    const { externalId } = fileTicket(multi.marker);

    await syncAllTickets();

    const created = await tasksFor(externalId);
    expect(created).toHaveLength(1);
    expect(created[0].workspaceId).toBe(chosen.id);
  });
});

describe("a provider whose workspace is deleted", () => {
  it("starts nothing: not elsewhere, and not by falling back to following the repo", async () => {
    const doomed = await insertWorkspace();
    const registrant = await insertWorkspace();
    // Exactly one workspace has the repo: deployment-wide routing would send
    // the ticket there.
    const repo = await insertRepo({ workspaceId: registrant.id });
    const provider = await insertProvider(doomed.id, { repoUrl: repo.repoUrl });
    const { externalId, label } = fileTicket(provider.marker);
    const registrantJob = await ticketJob(registrant.id, "linear", label);
    const unscopedJob = await ticketJob(null, "linear", label);

    await db.delete(workspaces).where(eq(workspaces.id, doomed.id));
    expect(await providerRow(provider.id)).toMatchObject({
      workspaceId: null,
      deploymentWide: false,
      enabled: true,
    });

    await syncAllTickets();

    expect(await tasksFor(externalId)).toHaveLength(0);
    expect(await runsOf(registrantJob.id)).toHaveLength(0);
    expect(await runsOf(unscopedJob.id)).toHaveLength(0);
    expect(
      await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.repoUrl, repo.repoUrl), eq(tasks.ticketSource, "linear"))),
    ).toHaveLength(0);
  });
});

describe("a ticket provider's tickets stay in its workspace", () => {
  const savedAuth = process.env.OPTIO_AUTH_DISABLED;
  afterEach(() => {
    process.env.OPTIO_AUTH_DISABLED = savedAuth;
  });

  it("creates the task and fires the trigger only there when two workspaces registered the repo", async () => {
    const first = await insertWorkspace();
    const owner = await insertWorkspace();
    // The same URL in both; the other workspace registered it first.
    const shared = await insertRepo({ workspaceId: first.id, defaultAgentType: "copilot" });
    await insertRepo({
      workspaceId: owner.id,
      repoUrl: shared.repoUrl,
      fullName: shared.fullName,
      defaultAgentType: "codex",
    });
    const provider = await insertProvider(owner.id, { repoUrl: shared.repoUrl });
    const { externalId, label } = fileTicket(provider.marker);
    const otherJob = await ticketJob(first.id, "linear", label);
    const ownJob = await ticketJob(owner.id, "linear", label);

    await syncAllTickets();

    const created = await tasksFor(externalId);
    expect(created).toHaveLength(1);
    expect(created[0].workspaceId).toBe(owner.id);
    // The provider's workspace's own repo row, not the other one's.
    expect(created[0].agentType).toBe("codex");
    expect(created[0].prompt).toContain("confidential comment");

    expect(await runsOf(ownJob.id)).toHaveLength(1);
    expect(await runsOf(otherJob.id)).toHaveLength(0);
  });

  it("does not follow the repo to the one workspace that registered it", async () => {
    const registrar = await insertWorkspace();
    const owner = await insertWorkspace();
    // Only the other workspace has the repo: the rule this replaces sent the
    // ticket there.
    const repo = await insertRepo({ workspaceId: registrar.id, defaultAgentType: "codex" });
    const provider = await insertProvider(owner.id, { repoUrl: repo.repoUrl });
    const { externalId, label } = fileTicket(provider.marker);
    const registrarJob = await ticketJob(registrar.id, "linear", label);
    const ownJob = await ticketJob(owner.id, "linear", label);

    await syncAllTickets();

    const created = await tasksFor(externalId);
    expect(created).toHaveLength(1);
    expect(created[0].workspaceId).toBe(owner.id);
    // No repo row of its own: the default agent, not the registrar's setting.
    expect(created[0].agentType).toBe("claude-code");
    expect(await runsOf(ownJob.id)).toHaveLength(1);
    expect(await runsOf(registrarJob.id)).toHaveLength(0);
    // Nothing of the ticket reached the registrar's workspace.
    expect(
      await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.workspaceId, registrar.id), eq(tasks.ticketExternalId, externalId))),
    ).toHaveLength(0);
  });

  it("resolves a short owner/repo against its own workspace's repos only", async () => {
    const other = await insertWorkspace();
    const owner = await insertWorkspace();
    const path = `acme/app-${uniq()}`;
    // Another workspace has a repo with this path on a host of its own.
    await insertRepo({
      workspaceId: other.id,
      repoUrl: `https://git.other.example/${path}`,
      fullName: path,
    });
    const provider = await insertProvider(owner.id, {}, "github");
    const { externalId } = fileTicket(provider.marker, { source: "github", repo: path });

    await syncAllTickets();

    const created = await tasksFor(externalId);
    expect(created).toHaveLength(1);
    expect(created[0].workspaceId).toBe(owner.id);
    expect(created[0].repoUrl).toBe(`https://github.com/${path}`);
  });

  it("still fires work that has no workspace at all, as before", async () => {
    const owner = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: owner.id });
    const provider = await insertProvider(owner.id, { repoUrl: repo.repoUrl });
    const { label } = fileTicket(provider.marker);
    const unscoped = await ticketJob(null, "linear", label);

    await syncAllTickets();

    expect(await runsOf(unscoped.id)).toHaveLength(1);
  });

  it("looks a ticket link up with a provider the asking workspace may use", async () => {
    const owner = await insertWorkspace();
    const other = await insertWorkspace();
    const host = `jira-${uniq()}.example.com`;
    await insertProvider(owner.id, { baseUrl: `https://${host}` }, "jira");
    const link = () => `https://${host}/browse/ENG-${Math.floor(Math.random() * 1e9)}`;

    let url = link();
    expect(await getWorkLinkStatuses([url], { workspaceId: other.id })).toEqual([
      expect.objectContaining({ url, state: null }),
    ]);
    // Signed in but in no workspace: not "any provider" either.
    url = link();
    expect(await getWorkLinkStatuses([url], { workspaceId: null })).toEqual([
      expect.objectContaining({ url, state: null }),
    ]);
    url = link();
    expect(await getWorkLinkStatuses([url], { workspaceId: owner.id })).toEqual([
      expect.objectContaining({ url, state: "done" }),
    ]);

    // Only a deployment with sign-in off (one tenant) may use any provider.
    process.env.OPTIO_AUTH_DISABLED = "true";
    url = link();
    expect(await getWorkLinkStatuses([url], { workspaceId: null })).toEqual([
      expect.objectContaining({ url, state: "done" }),
    ]);
  });
});
