/**
 * A ticket provider belongs to one workspace (issue #867). Real Postgres and
 * Redis, the real `syncAllTickets`, task service, repo lookup and trigger
 * fan-out; only the ticket host is played (each provider answers with the
 * tickets the test filed under its `marker`).
 *
 * What is proved: a provider's tickets become tasks, and fire ticket
 * triggers, in the provider's own workspace and nowhere else — whichever
 * workspaces registered the ticket's repo URL — with that workspace's repo
 * row; the upgrade puts existing providers in the founding workspace, where
 * a single-workspace install behaves as it did; and a provider left without
 * a workspace starts nothing.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { tasks, ticketProviders, workflowRuns, workspaces } from "../db/schema.js";
import { syncAllTickets } from "./ticket-sync-service.js";
import { getWorkLinkStatuses } from "./work-link-status-service.js";
import { foundingWorkspaceId } from "./founding-workspace.js";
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

/** A provider that has finished its first sweep (so its tickets auto-queue and fire triggers). */
async function insertProvider(
  workspaceId: string | null,
  config: Record<string, unknown>,
  source = "linear",
) {
  const marker = `m-${uniq()}`;
  const [row] = await db
    .insert(ticketProviders)
    .values({
      source,
      workspaceId,
      config: { ...config, marker },
      enabled: true,
      initialSyncAt: new Date(Date.now() - 60_000),
    })
    .returning();
  return { ...row, marker };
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

describe("a ticket provider's tickets stay in its workspace", () => {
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

  it("looks a ticket link up with a provider of the asking workspace only", async () => {
    const owner = await insertWorkspace();
    const other = await insertWorkspace();
    await insertProvider(owner.id, {});
    const url = `https://linear.app/it/issue/ENG-${Math.floor(Math.random() * 1e6)}`;

    expect(await getWorkLinkStatuses([url], { workspaceId: other.id })).toEqual([
      expect.objectContaining({ url, state: null }),
    ]);
    expect(await getWorkLinkStatuses([url], { workspaceId: owner.id })).toEqual([
      expect.objectContaining({ url, state: "done" }),
    ]);
  });
});

describe("upgrading a deployment whose providers had no workspace", () => {
  it("files existing providers under the founding workspace, where they work as before", async () => {
    const founding = await foundingWorkspaceId();
    expect(founding).toBeTruthy();
    // A newer workspace exists too: the backfill must not pick it.
    const newer = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: founding!, defaultAgentType: "codex" });
    const legacy = await insertProvider(null, { repoUrl: repo.repoUrl });
    const moved = await insertProvider(newer.id, {});
    const { externalId, label } = fileTicket(legacy.marker);
    const foundingJob = await ticketJob(founding, "linear", label);
    const newerJob = await ticketJob(newer.id, "linear", label);

    // Before the upgrade's backfill the row has no workspace and starts nothing.
    await syncAllTickets();
    expect(await tasksFor(externalId)).toHaveLength(0);

    // The migration itself, statement by statement, as the runner applies it
    // (the column exists already here, so the ALTER is its own no-op).
    for (const statement of readFileSync(MIGRATION, "utf-8").split("--> statement-breakpoint")) {
      await db.execute(sql.raw(statement));
    }

    const [after] = await db
      .select()
      .from(ticketProviders)
      .where(eq(ticketProviders.id, legacy.id));
    expect(after.workspaceId).toBe(founding);
    // A provider that already has a workspace is left where it is.
    const [untouched] = await db
      .select()
      .from(ticketProviders)
      .where(eq(ticketProviders.id, moved.id));
    expect(untouched.workspaceId).toBe(newer.id);

    await syncAllTickets();

    const created = await tasksFor(externalId);
    expect(created).toHaveLength(1);
    expect(created[0].workspaceId).toBe(founding);
    expect(created[0].agentType).toBe("codex");
    expect(await runsOf(foundingJob.id)).toHaveLength(1);
    expect(await runsOf(newerJob.id)).toHaveLength(0);
  });

  it("a provider whose workspace is deleted starts nothing, anywhere", async () => {
    const doomed = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: (await foundingWorkspaceId())! });
    const provider = await insertProvider(doomed.id, { repoUrl: repo.repoUrl });
    const { externalId } = fileTicket(provider.marker);

    await db.delete(workspaces).where(eq(workspaces.id, doomed.id));
    const [row] = await db
      .select()
      .from(ticketProviders)
      .where(eq(ticketProviders.id, provider.id));
    expect(row.workspaceId).toBeNull();

    await syncAllTickets();

    expect(await tasksFor(externalId)).toHaveLength(0);
  });
});
