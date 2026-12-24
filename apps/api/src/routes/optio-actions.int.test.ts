/**
 * The Optio action log against real Postgres: one table for the whole
 * deployment, read through `GET /api/optio/actions` and the `action` source of
 * `GET /api/activity`. A caller reads their current workspace's entries; the
 * deployment's own entries (no workspace: usage exports, restores, key
 * rotations) take a deployment admin; another workspace's never show.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { connectionProviders, optioActions, podHealthEvents, users } from "../db/schema.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import { activityRoutes } from "./activity.js";
import { connectionRoutes } from "./connections.js";
import { optioRoutes } from "./optio.js";
import { workflowRoutes } from "./workflows.js";

async function person(displayName: string, deploymentAdmin = false) {
  const [u] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: randomUUID(),
      email: `${randomUUID()}@test.invalid`,
      displayName,
      deploymentAdmin,
    })
    .returning();
  return u;
}

type Role = "admin" | "member" | "viewer";
/** A signed-in caller; `workspaceId` null = no current workspace. */
type Caller = { id: string; workspaceId: string | null; role: Role };

describe("Optio action log scope (integration)", () => {
  let wsA: string;
  let wsB: string;
  let member: Awaited<ReturnType<typeof person>>;
  let coworker: Awaited<ReturnType<typeof person>>;
  let deploymentAdmin: Awaited<ReturnType<typeof person>>;

  beforeAll(async () => {
    delete process.env.OPTIO_AUTH_DISABLED;
    wsA = (await insertWorkspace({ name: "Team A" })).id;
    wsB = (await insertWorkspace({ name: "Team B" })).id;
    member = await person("Ana");
    coworker = await person("Ben");
    deploymentAdmin = await person("Dee", true);
    await db.insert(optioActions).values([
      { workspaceId: wsA, userId: member.id, action: "task.retry", success: true },
      { workspaceId: wsA, userId: coworker.id, action: "repo.update", success: true },
      { workspaceId: wsB, userId: coworker.id, action: "secret.create", success: true },
      {
        workspaceId: null,
        userId: deploymentAdmin.id,
        action: "usage.export",
        params: { kind: "workspace" },
        result: { workspaceId: wsB, count: 3 },
        success: true,
      },
    ]);
  });

  afterEach(() => {
    delete process.env.OPTIO_AUTH_DISABLED;
  });

  async function listed(user: Caller | null, query = "") {
    const app = await buildRouteTestApp(optioRoutes, {
      user: user && { id: user.id, workspaceId: user.workspaceId, workspaceRole: user.role },
    });
    const res = await app.inject({ method: "GET", url: "/api/optio/actions?limit=500" + query });
    await app.close();
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{ actions: { action: string }[]; total: number }>();
    return { names: body.actions.map((a) => a.action).sort(), total: body.total };
  }

  async function feed(user: Caller | null, query = "") {
    const app = await buildRouteTestApp(activityRoutes, {
      user: user && { id: user.id, workspaceId: user.workspaceId, workspaceRole: user.role },
    });
    const res = await app.inject({
      method: "GET",
      url: "/api/activity?type=action&limit=200" + query,
    });
    await app.close();
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{
      items: { action: string }[];
      total: number;
      stats: { actions: number };
    }>();
    // The counts are scoped like the rows: neither says more than the list.
    expect(body.total).toBe(body.items.length);
    expect(body.stats.actions).toBe(body.items.length);
    return body.items.map((i) => i.action).sort();
  }

  it("shows a member only their workspace's entries", async () => {
    // In-workspace entries are shared (a coworker's included), as before.
    expect(await listed({ id: member.id, workspaceId: wsA, role: "member" })).toEqual({
      names: ["repo.update", "task.retry"],
      total: 2,
    });
    expect(await listed({ id: coworker.id, workspaceId: wsB, role: "member" })).toEqual({
      names: ["secret.create"],
      total: 1,
    });
  });

  it("shows a member the same workspace-only entries in the activity feed", async () => {
    expect(await feed({ id: member.id, workspaceId: wsA, role: "member" })).toEqual([
      "repo.update",
      "task.retry",
    ]);
    expect(await feed({ id: coworker.id, workspaceId: wsB, role: "member" })).toEqual([
      "secret.create",
    ]);
  });

  it("follows the caller's current workspace, not the entries' actor", async () => {
    // Ben acted in both workspaces: each shows what he did there, and a
    // filter naming him (or an action of the other workspace) adds nothing.
    const inA: Caller = { id: coworker.id, workspaceId: wsA, role: "member" };
    const inB: Caller = { id: coworker.id, workspaceId: wsB, role: "member" };
    const byBen = "&userId=" + coworker.id;
    expect(await listed(inA, byBen)).toEqual({ names: ["repo.update"], total: 1 });
    expect(await feed(inA, byBen)).toEqual(["repo.update"]);
    expect(await listed(inB, byBen)).toEqual({ names: ["secret.create"], total: 1 });
    expect(await feed(inB, byBen)).toEqual(["secret.create"]);
    expect(await listed(inA, "&action=secret.create")).toEqual({ names: [], total: 0 });
    expect(await listed(inB, "&action=secret.create")).toEqual({
      names: ["secret.create"],
      total: 1,
    });
    // Ana reads Ben's entry in the workspace they share, never his other one.
    const ana: Caller = { id: member.id, workspaceId: wsA, role: "member" };
    expect(await listed(ana, byBen)).toEqual({ names: ["repo.update"], total: 1 });
    expect(await feed(ana, byBen)).toEqual(["repo.update"]);
    expect(await listed(ana, "&action=usage.export")).toEqual({ names: [], total: 0 });
  });

  it("shows nothing without a current workspace, bar the deployment's own to its admin", async () => {
    expect(await listed({ id: member.id, workspaceId: null, role: "member" })).toEqual({
      names: [],
      total: 0,
    });
    expect(await feed({ id: member.id, workspaceId: null, role: "member" })).toEqual([]);
    expect(await listed({ id: deploymentAdmin.id, workspaceId: null, role: "member" })).toEqual({
      names: ["usage.export"],
      total: 1,
    });
    expect(await feed({ id: deploymentAdmin.id, workspaceId: null, role: "member" })).toEqual([
      "usage.export",
    ]);
  });

  it("refuses a viewer both the log and the feed", async () => {
    const app = await buildRouteTestApp(
      async (server) => {
        await optioRoutes(server);
        await activityRoutes(server);
      },
      { user: { id: member.id, workspaceId: wsA, workspaceRole: "viewer" } },
    );
    for (const url of ["/api/optio/actions", "/api/activity", "/api/activity?type=action"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(403);
      expect(res.body).not.toContain("task.retry");
    }
    await app.close();
  });

  it("keeps the deployment's entries from a workspace admin", async () => {
    // Anyone can create a workspace and be its admin.
    expect(await listed({ id: member.id, workspaceId: wsB, role: "admin" })).toEqual({
      names: ["secret.create"],
      total: 1,
    });
    expect(await feed({ id: member.id, workspaceId: wsB, role: "admin" })).toEqual([
      "secret.create",
    ]);
  });

  it("adds the deployment's entries for a deployment admin, never another workspace's", async () => {
    expect(await listed({ id: deploymentAdmin.id, workspaceId: wsA, role: "member" })).toEqual({
      names: ["repo.update", "task.retry", "usage.export"],
      total: 3,
    });
    expect(await feed({ id: deploymentAdmin.id, workspaceId: wsA, role: "member" })).toEqual([
      "repo.update",
      "task.retry",
      "usage.export",
    ]);
  });

  it("files a Job's actions under its workspace, for that workspace's admin", async () => {
    const app = await buildRouteTestApp(workflowRoutes, {
      user: { id: member.id, workspaceId: wsA, workspaceRole: "admin" },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/jobs",
      payload: { name: `audit-${randomUUID()}`, promptTemplate: "Say hi" },
    });
    await app.close();
    expect(res.statusCode, res.body).toBe(201);
    const jobId = res.json<{ workflow: { id: string } }>().workflow.id;

    // logAction is fire-and-forget: wait for the row.
    await expect
      .poll(async () => (await db.select().from(optioActions)).find((a) => a.result?.id === jobId))
      .toMatchObject({ action: "workflow.create", workspaceId: wsA });
    const seen = await listed({ id: member.id, workspaceId: wsA, role: "admin" });
    expect(seen.names).toContain("workflow.create");
    expect(
      (await listed({ id: coworker.id, workspaceId: wsB, role: "admin" })).names,
    ).not.toContain("workflow.create");
    await db.delete(optioActions).where(eq(optioActions.action, "workflow.create"));
  });

  it("files a connection's actions under its workspace, for that workspace alone", async () => {
    const [provider] = await db
      .insert(connectionProviders)
      .values({ slug: randomUUID(), name: "Mock" })
      .returning();
    const app = await buildRouteTestApp(connectionRoutes, {
      user: { id: member.id, workspaceId: wsA, workspaceRole: "admin" },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/connections",
      payload: { name: `audit-${randomUUID()}`, providerId: provider.id },
    });
    await app.close();
    expect(res.statusCode, res.body).toBe(201);
    const connectionId = res.json<{ connection: { id: string } }>().connection.id;

    // logAction is fire-and-forget: wait for the row.
    await expect
      .poll(async () =>
        (await db.select().from(optioActions)).find((a) => a.result?.id === connectionId),
      )
      .toMatchObject({ action: "connection.create", workspaceId: wsA, audience: "shared" });
    // An organization connection's entry is the whole workspace's to read.
    for (const role of ["admin", "member"] as const) {
      const caller: Caller = {
        id: role === "admin" ? member.id : coworker.id,
        workspaceId: wsA,
        role,
      };
      expect((await listed(caller)).names).toContain("connection.create");
      expect(await feed(caller)).toContain("connection.create");
    }
    const outside: Caller = { id: coworker.id, workspaceId: wsB, role: "admin" };
    expect((await listed(outside)).names).not.toContain("connection.create");
    expect(await feed(outside)).not.toContain("connection.create");
    await db.delete(optioActions).where(eq(optioActions.action, "connection.create"));
  });

  it("keeps the system status's pod alerts to the caller's workspace", async () => {
    await db.insert(podHealthEvents).values([
      {
        workspaceId: wsA,
        repoPodId: randomUUID(),
        repoUrl: "https://g.test/a",
        eventType: "crashed",
        podName: "pod-a",
        message: "A crashed",
      },
      {
        workspaceId: wsB,
        repoPodId: randomUUID(),
        repoUrl: "https://g.test/b",
        eventType: "oom_killed",
        podName: "pod-b",
        message: "B oom",
      },
      {
        workspaceId: null,
        repoPodId: randomUUID(),
        repoUrl: "https://g.test/x",
        eventType: "crashed",
        podName: "pod-x",
        message: "unattributed",
      },
    ]);
    async function alerts(user: Caller | null) {
      const app = await buildRouteTestApp(optioRoutes, {
        user: user && { id: user.id, workspaceId: user.workspaceId, workspaceRole: user.role },
      });
      const res = await app.inject({ method: "GET", url: "/api/optio/system-status" });
      await app.close();
      expect(res.statusCode, res.body).toBe(200);
      return res
        .json<{ alerts: { message: string }[] }>()
        .alerts.map((a) => a.message)
        .sort();
    }
    expect(await alerts({ id: member.id, workspaceId: wsA, role: "admin" })).toEqual(["A crashed"]);
    expect(await alerts({ id: deploymentAdmin.id, workspaceId: wsA, role: "member" })).toEqual([
      "A crashed",
      "unattributed",
    ]);
    // The other workspace reads its own pod's alert, and only that.
    expect(await alerts({ id: coworker.id, workspaceId: wsB, role: "admin" })).toEqual(["B oom"]);
    expect(await alerts({ id: coworker.id, workspaceId: wsB, role: "member" })).toEqual(["B oom"]);
    // Local development with auth disabled is unchanged: the operator sees all.
    process.env.OPTIO_AUTH_DISABLED = "true";
    expect(await alerts(null)).toEqual(["A crashed", "B oom", "unattributed"]);
    delete process.env.OPTIO_AUTH_DISABLED;
    await db.delete(podHealthEvents);
  });

  it("lets the operator read everything with auth disabled (local dev)", async () => {
    process.env.OPTIO_AUTH_DISABLED = "true";
    expect(await listed(null)).toEqual({
      names: ["repo.update", "secret.create", "task.retry", "usage.export"],
      total: 4,
    });
    expect(await feed(null)).toEqual([
      "repo.update",
      "secret.create",
      "task.retry",
      "usage.export",
    ]);
  });
});
