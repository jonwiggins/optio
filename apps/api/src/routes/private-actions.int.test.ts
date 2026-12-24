import type { FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client.js";
import {
  connectionAssignments,
  connectionProviders,
  connections,
  optioActions,
  users,
  workDefinitions,
} from "../db/schema.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import {
  insertWorkflow,
  insertWorkflowRun,
  insertWorkspace,
} from "../test-utils/integration/fixtures.js";
import { authenticateWs } from "../ws/ws-auth.js";
import { wsActor } from "../ws/ws-authz.js";
import { globalEventFor } from "../services/event-visibility.js";
import { logAction } from "../services/optio-action-service.js";
import { activityRoutes } from "./activity.js";
import { connectionRoutes } from "./connections.js";
import { optioRoutes } from "./optio.js";
import { workflowRoutes } from "./workflows.js";

async function person(deploymentAdmin = false) {
  const [row] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: randomUUID(),
      email: `${randomUUID()}@example.test`,
      displayName: "Test user",
      deploymentAdmin,
    })
    .returning();
  return row.id;
}

describe("private audit entries", () => {
  let owner: string;
  let admin: string;
  let peer: string;
  beforeAll(async () => {
    delete process.env.OPTIO_AUTH_DISABLED;
    owner = await person();
    admin = await person(true);
    peer = await person();
  });

  function routes(id: string, workspaceId: string) {
    return buildRouteTestApp(
      async (app) => {
        await optioRoutes(app);
        await activityRoutes(app);
        await workflowRoutes(app);
        await connectionRoutes(app);
      },
      { user: { id, workspaceId, workspaceRole: id === admin ? "admin" : "member" } },
    );
  }

  async function waitForAction(workspaceId: string, action: string) {
    await expect
      .poll(() =>
        db
          .select({ id: optioActions.id })
          .from(optioActions)
          .where(and(eq(optioActions.workspaceId, workspaceId), eq(optioActions.action, action))),
      )
      .toHaveLength(1);
  }

  // Check row contents, totals and stats, including filters that name the actor.
  async function visible(workspaceId: string, viewer: string, names: string[], query = "") {
    const app = await routes(viewer, workspaceId);
    try {
      const actions = await app.inject({ url: "/api/optio/actions?limit=500" + query });
      const activity = await app.inject({ url: "/api/activity?type=action&limit=200" + query });
      expect(actions.statusCode, actions.body).toBe(200);
      expect(activity.statusCode, activity.body).toBe(200);
      const namesOf = (rows: { action: string }[]) => rows.map((r) => r.action).sort();
      expect(namesOf(actions.json().actions)).toEqual([...names].sort());
      expect(actions.json().total).toBe(names.length);
      expect(namesOf(activity.json().items)).toEqual([...names].sort());
      expect(activity.json()).toMatchObject({
        total: names.length,
        stats: { actions: names.length },
      });
    } finally {
      await app.close();
    }
  }

  it("uses the owner across both Job APIs, triggers, runs and MCP, even after sharing and deletion", async () => {
    const { id: workspaceId } = await insertWorkspace();
    const job = await insertWorkflow({ workspaceId, ownerUserId: owner });
    const run = await insertWorkflowRun(job.id);
    const shared = await insertWorkflow({ workspaceId });
    const rows = [
      {
        action: "work.create",
        params: { kind: "standalone", name: job.name },
        result: { id: job.id },
      },
      {
        action: "task.create",
        params: { type: "standalone", workflowId: job.id },
        result: { id: job.id },
      },
      { action: "task.run", params: { type: "standalone" }, result: { runId: run.id } },
      { action: "workflow.create", params: { name: job.name }, result: { id: job.id } },
      {
        action: "workflow_trigger.create",
        params: { workflowId: job.id },
        result: { id: randomUUID() },
      },
      { action: "workflow_run.create", params: { workflowId: job.id }, result: { id: run.id } },
      { action: "workflow_run.retry", params: { workflowRunId: run.id }, result: { id: run.id } },
      { action: "mcp.run_work", params: { id: job.id } },
      { action: "mcp.control_run", params: { id: run.id } },
      { action: "mcp.send_message", params: { runId: run.id } },
    ];
    await db.insert(optioActions).values([
      ...rows.map((row) => ({ ...row, userId: owner, workspaceId, success: true })),
      {
        workspaceId,
        userId: owner,
        action: "workflow.enable",
        params: { workflowId: shared.id },
        success: true,
      },
      {
        workspaceId,
        userId: admin,
        action: "workflow.update",
        result: { id: randomUUID() },
        success: true,
      },
      {
        workspaceId,
        userId: admin,
        action: "workflow_run.cancel",
        params: { workflowRunId: "missing" },
        success: true,
      },
      {
        workspaceId: null,
        userId: owner,
        action: "workflow.delete",
        result: { id: randomUUID() },
        success: true,
      },
    ]);
    const names = rows.map((row) => row.action);
    await visible(workspaceId, owner, [...names, "workflow.enable"]);
    await visible(workspaceId, peer, ["workflow.enable"]);
    await visible(workspaceId, admin, ["workflow.enable"], "&userId=" + owner);
    await db
      .update(workDefinitions)
      .set({ ownerUserId: null })
      .where(eq(workDefinitions.id, job.id));
    await visible(workspaceId, admin, ["workflow.enable"]);
    await db
      .update(workDefinitions)
      .set({ ownerUserId: owner })
      .where(eq(workDefinitions.id, shared.id));
    await visible(workspaceId, peer, []);
    await db
      .update(workDefinitions)
      .set({ ownerUserId: owner })
      .where(eq(workDefinitions.id, job.id));
    const app = await routes(admin, workspaceId);
    const res = await app.inject({ method: "DELETE", url: "/api/jobs/" + job.id });
    await app.close();
    expect(res.statusCode, res.body).toBe(204);
    await waitForAction(workspaceId, "workflow.delete");
    await visible(workspaceId, owner, [...names, "workflow.enable", "workflow.delete"]);
    await visible(workspaceId, admin, []);
  });

  it("keeps a private connection's name, assignments and admin deletion owner-only", async () => {
    const { id: workspaceId } = await insertWorkspace();
    const [provider] = await db
      .insert(connectionProviders)
      .values({ slug: randomUUID(), name: "Mock" })
      .returning();
    const [conn, shared] = await db
      .insert(connections)
      .values([
        { workspaceId, ownerUserId: owner, name: "Private", providerId: provider.id },
        { workspaceId, name: "Shared", providerId: provider.id },
      ])
      .returning();
    const [assignment] = await db
      .insert(connectionAssignments)
      .values({ connectionId: conn.id })
      .returning();
    const rows = [
      { action: "connection.create", params: { name: conn.name }, result: { id: conn.id } },
      {
        action: "connection.assign",
        params: { connectionId: conn.id },
        result: { id: assignment.id },
      },
      {
        action: "connection_assignment.update",
        params: { assignmentId: assignment.id },
        result: { id: assignment.id },
      },
      { action: "connection.test", params: { id: conn.id }, result: { status: "healthy" } },
    ];
    await db.insert(optioActions).values([
      ...rows.map((row) => ({ ...row, userId: admin, workspaceId, success: true })),
      {
        workspaceId,
        userId: admin,
        action: "connection.update",
        params: { connectionId: shared.id },
        success: true,
      },
    ]);
    const names = rows.map((r) => r.action);
    await visible(workspaceId, owner, [...names, "connection.update"]);
    await visible(workspaceId, peer, ["connection.update"]);
    await visible(workspaceId, admin, ["connection.update"]);
    const app = await routes(admin, workspaceId);
    const res = await app.inject({ method: "DELETE", url: "/api/connections/" + conn.id });
    await app.close();
    expect(res.statusCode, res.body).toBe(204);
    await waitForAction(workspaceId, "connection.delete");
    await visible(workspaceId, owner, [...names, "connection.update", "connection.delete"]);
    await visible(workspaceId, admin, ["connection.update"]);
  });

  it("delivers null-workspace activity only to the auth-disabled operator", async () => {
    const [row] = await db
      .insert(optioActions)
      .values({ workspaceId: null, action: "usage.export", success: true })
      .returning();
    const event = {
      type: "activity:new",
      action: row.action,
      audience: { workspaceId: null, ownerUserId: null, actionId: row.id },
    };
    process.env.OPTIO_AUTH_DISABLED = "true";
    try {
      const local = await authenticateWs(
        {
          close() {
            throw new Error("closed");
          },
        },
        { headers: {} } as FastifyRequest,
      );
      const actor = wsActor(local!);
      expect(await globalEventFor(event, actor)).toMatchObject({ action: row.action });
      expect(
        await globalEventFor(
          { ...event, audience: { ...event.audience, workspaceId: randomUUID() } },
          actor,
        ),
      ).toBeNull();
    } finally {
      delete process.env.OPTIO_AUTH_DISABLED;
    }
    expect(
      await globalEventFor(event, { userId: admin, workspaceId: null, isAdmin: true }),
    ).toBeNull();
    expect(
      await globalEventFor(event, { userId: "local", workspaceId: null, isAdmin: true }),
    ).toBeNull();
    // The deployment's own entry is the deployment admin's to list: don't
    // leave it in the lists the tests below read as that admin.
    await db.delete(optioActions).where(eq(optioActions.id, row.id));
  });

  it("keeps private live activity from non-owners, including admins", async () => {
    const { id: workspaceId } = await insertWorkspace();
    const job = await insertWorkflow({ workspaceId, ownerUserId: owner });
    const [row] = await db
      .insert(optioActions)
      .values({
        workspaceId,
        userId: admin,
        action: "workflow.create",
        result: { id: job.id },
        success: true,
      })
      .returning();
    const event = {
      type: "activity:new",
      action: row.action,
      userId: admin,
      audience: { workspaceId, ownerUserId: owner, actionId: row.id },
    };
    expect(await globalEventFor(event, { userId: admin, workspaceId, isAdmin: true })).toBeNull();
    expect(
      await globalEventFor(event, { userId: owner, workspaceId, isAdmin: false }),
    ).toMatchObject({ action: row.action });
  });

  // ── The owner's side of the rule ────────────────────────────────────────
  // Private entries are the owner's to read: through the routes that write
  // them, after the resource is shared, and on the live stream.

  /** The audience each entry of a workspace was recorded for. */
  async function audiences(workspaceId: string) {
    const rows = await db
      .select({ action: optioActions.action, audience: optioActions.audience })
      .from(optioActions)
      .where(eq(optioActions.workspaceId, workspaceId));
    return Object.fromEntries(rows.map((r) => [r.action, r.audience]));
  }

  async function mockProvider() {
    const [provider] = await db
      .insert(connectionProviders)
      .values({ slug: randomUUID(), name: "Mock" })
      .returning();
    return provider;
  }

  it("shows a private Job's owner what their own requests recorded, and nobody else", async () => {
    const { id: workspaceId } = await insertWorkspace();
    const app = await routes(owner, workspaceId);
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/jobs",
        payload: { name: `private-${randomUUID()}`, promptTemplate: "Say hi", owner: "me" },
      });
      expect(created.statusCode, created.body).toBe(201);
      const jobId = created.json<{ workflow: { id: string } }>().workflow.id;
      const [stored] = await db
        .select({ ownerUserId: workDefinitions.ownerUserId })
        .from(workDefinitions)
        .where(eq(workDefinitions.id, jobId));
      expect(stored.ownerUserId).toBe(owner);
      // logAction is fire-and-forget and reads the Job's owner as it lands:
      // wait for each entry before the next request changes the Job.
      await waitForAction(workspaceId, "workflow.create");
      const paused = await app.inject({
        method: "PATCH",
        url: "/api/jobs/" + jobId,
        payload: { enabled: false },
      });
      expect(paused.statusCode, paused.body).toBe(200);
      await waitForAction(workspaceId, "workflow.disable");
      const removed = await app.inject({ method: "DELETE", url: "/api/jobs/" + jobId });
      expect(removed.statusCode, removed.body).toBe(204);
      await waitForAction(workspaceId, "workflow.delete");
    } finally {
      await app.close();
    }
    const names = ["workflow.create", "workflow.disable", "workflow.delete"];
    expect(await audiences(workspaceId)).toEqual(Object.fromEntries(names.map((n) => [n, owner])));
    await visible(workspaceId, owner, names);
    await visible(workspaceId, owner, names, "&userId=" + owner);
    await visible(workspaceId, peer, []);
    await visible(workspaceId, admin, []);
    await visible(workspaceId, admin, [], "&userId=" + owner);
  });

  it("shows a private connection's owner what their own requests recorded, and nobody else", async () => {
    const { id: workspaceId } = await insertWorkspace();
    const provider = await mockProvider();
    const app = await routes(owner, workspaceId);
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/connections",
        payload: { name: "Mine", providerId: provider.id, owner: "me" },
      });
      expect(created.statusCode, created.body).toBe(201);
      const connId = created.json<{ connection: { id: string } }>().connection.id;
      const [stored] = await db
        .select({ ownerUserId: connections.ownerUserId })
        .from(connections)
        .where(eq(connections.id, connId));
      expect(stored.ownerUserId).toBe(owner);
      await waitForAction(workspaceId, "connection.create");

      const assigned = await app.inject({
        method: "POST",
        url: `/api/connections/${connId}/assignments`,
        payload: { permission: "read" },
      });
      expect(assigned.statusCode, assigned.body).toBe(201);
      const assignmentId = assigned.json<{ assignment: { id: string } }>().assignment.id;
      await waitForAction(workspaceId, "connection.assign");

      const changed = await app.inject({
        method: "PATCH",
        url: "/api/connection-assignments/" + assignmentId,
        payload: { enabled: false },
      });
      expect(changed.statusCode, changed.body).toBe(200);
      await waitForAction(workspaceId, "connection_assignment.update");

      const unassigned = await app.inject({
        method: "DELETE",
        url: "/api/connection-assignments/" + assignmentId,
      });
      expect(unassigned.statusCode, unassigned.body).toBe(204);
      await waitForAction(workspaceId, "connection_assignment.delete");

      const removed = await app.inject({ method: "DELETE", url: "/api/connections/" + connId });
      expect(removed.statusCode, removed.body).toBe(204);
      await waitForAction(workspaceId, "connection.delete");
    } finally {
      await app.close();
    }
    const names = [
      "connection.create",
      "connection.assign",
      "connection_assignment.update",
      "connection_assignment.delete",
      "connection.delete",
    ];
    expect(await audiences(workspaceId)).toEqual(Object.fromEntries(names.map((n) => [n, owner])));
    await visible(workspaceId, owner, names);
    await visible(workspaceId, owner, names, "&userId=" + owner);
    await visible(workspaceId, peer, []);
    await visible(workspaceId, admin, []);
    await visible(workspaceId, admin, [], "&userId=" + owner);
  });

  it("keeps entries with the owner they were recorded for when the resource is shared or changes hands", async () => {
    const { id: workspaceId } = await insertWorkspace();
    const { id: elsewhere } = await insertWorkspace();
    const job = await insertWorkflow({ workspaceId, ownerUserId: owner });
    const provider = await mockProvider();
    const [conn] = await db
      .insert(connections)
      .values({ workspaceId, ownerUserId: owner, name: "Private", providerId: provider.id })
      .returning();
    await db.insert(optioActions).values([
      {
        workspaceId,
        userId: owner,
        action: "workflow.update",
        params: { workflowId: job.id },
        success: true,
      },
      {
        workspaceId,
        userId: owner,
        action: "connection.update",
        params: { connectionId: conn.id },
        success: true,
      },
    ]);
    const names = ["connection.update", "workflow.update"];
    const handTo = async (ownerUserId: string | null) => {
      await db.update(workDefinitions).set({ ownerUserId }).where(eq(workDefinitions.id, job.id));
      await db.update(connections).set({ ownerUserId }).where(eq(connections.id, conn.id));
    };
    await visible(workspaceId, owner, names);
    // The entries belong to the workspace they were recorded in: the owner
    // reads them there, not from another workspace.
    await visible(elsewhere, owner, []);

    // Shared with the organization: what was recorded while private is still
    // the owner's to read, and still nobody else's.
    await handTo(null);
    await visible(workspaceId, owner, names);
    await visible(workspaceId, peer, []);
    await visible(workspaceId, admin, []);

    // Handed to someone else: the new owner doesn't inherit the old owner's
    // entries, and the old owner no longer reads about what isn't theirs.
    await handTo(peer);
    await visible(workspaceId, peer, []);
    await visible(workspaceId, owner, []);
    await visible(workspaceId, admin, []);

    await handTo(owner);
    await visible(workspaceId, owner, names);
  });

  it("delivers a private connection's live activity to its owner in that workspace only", async () => {
    const { id: workspaceId } = await insertWorkspace();
    const { id: elsewhere } = await insertWorkspace();
    const provider = await mockProvider();
    const [conn] = await db
      .insert(connections)
      .values({ workspaceId, ownerUserId: owner, name: "Private", providerId: provider.id })
      .returning();
    const [row] = await db
      .insert(optioActions)
      .values({
        workspaceId,
        userId: admin,
        action: "connection.test",
        params: { id: conn.id },
        success: true,
      })
      .returning();
    expect(row.audience).toBe(owner);
    const event = {
      type: "activity:new",
      action: row.action,
      userId: admin,
      audience: { workspaceId, ownerUserId: owner, actionId: row.id },
    };
    // The owner gets the frame, without the routing envelope.
    expect(await globalEventFor(event, { userId: owner, workspaceId, isAdmin: false })).toEqual({
      type: "activity:new",
      action: row.action,
      userId: admin,
    });
    expect(await globalEventFor(event, { userId: peer, workspaceId, isAdmin: false })).toBeNull();
    expect(await globalEventFor(event, { userId: admin, workspaceId, isAdmin: true })).toBeNull();
    expect(
      await globalEventFor(event, { userId: owner, workspaceId: elsewhere, isAdmin: false }),
    ).toBeNull();
    // The stored entry decides, not what the frame says about its audience.
    const forged = { ...event, audience: { ...event.audience, ownerUserId: null } };
    expect(await globalEventFor(forged, { userId: peer, workspaceId, isAdmin: false })).toBeNull();
    expect(await globalEventFor(forged, { userId: admin, workspaceId, isAdmin: true })).toBeNull();
    expect(
      await globalEventFor(forged, { userId: owner, workspaceId, isAdmin: false }),
    ).toMatchObject({ action: row.action });

    // Shared afterwards: the entry recorded while private stays the owner's.
    await db.update(connections).set({ ownerUserId: null }).where(eq(connections.id, conn.id));
    expect(await globalEventFor(forged, { userId: peer, workspaceId, isAdmin: false })).toBeNull();
    expect(await globalEventFor(forged, { userId: admin, workspaceId, isAdmin: true })).toBeNull();
    expect(
      await globalEventFor(event, { userId: owner, workspaceId, isAdmin: false }),
    ).toMatchObject({ action: row.action });
  });

  it("addresses published activity to the private resource's owner, and never publishes an unresolved entry", async () => {
    const { id: workspaceId } = await insertWorkspace();
    const provider = await mockProvider();
    const [conn] = await db
      .insert(connections)
      .values({ workspaceId, ownerUserId: owner, name: "Private", providerId: provider.id })
      .returning();
    type Frame = { type: string; audience?: { actionId?: string } };
    const frames: Frame[] = [];
    const subscriber = new Redis(process.env.REDIS_URL!);
    try {
      subscriber.on("message", (_channel, message) => frames.push(JSON.parse(message) as Frame));
      await subscriber.subscribe("optio:events");
      const about = (id: string) => frames.filter((f) => f.audience?.actionId === id);
      const audienceOf = async (id: string) =>
        (
          await db
            .select({ audience: optioActions.audience })
            .from(optioActions)
            .where(eq(optioActions.id, id))
        )[0].audience;

      // An admin acts on someone else's private connection: the admin is the
      // actor, the owner the audience.
      const entry = await logAction({
        workspaceId,
        userId: admin,
        action: "connection.test",
        params: { id: conn.id },
        success: true,
      });
      expect(await audienceOf(entry.id)).toBe(owner);
      await expect.poll(() => about(entry.id)).toHaveLength(1);
      expect(about(entry.id)[0]).toMatchObject({
        type: "activity:new",
        action: "connection.test",
        userId: admin,
        audience: { workspaceId, ownerUserId: owner, actionId: entry.id },
      });

      // A target that can't be verified has no audience: stored hidden,
      // never broadcast. The next entry's frame is the barrier.
      const unresolved = await logAction({
        workspaceId,
        userId: admin,
        action: "connection.test",
        params: { id: randomUUID() },
        success: true,
      });
      expect(await audienceOf(unresolved.id)).toBeNull();
      const barrier = await logAction({
        workspaceId,
        userId: owner,
        action: "connection.test",
        params: { id: conn.id },
        success: true,
      });
      await expect.poll(() => about(barrier.id)).toHaveLength(1);
      expect(about(unresolved.id)).toEqual([]);
    } finally {
      subscriber.disconnect();
    }
  });

  it("keeps the action log unfiltered for the auth-disabled operator (local development)", async () => {
    const { id: workspaceId } = await insertWorkspace();
    const job = await insertWorkflow({ workspaceId, ownerUserId: owner });
    const inserted = await db
      .insert(optioActions)
      .values([
        // Private (the owner's), and unresolved (no Job to verify an owner from).
        {
          workspaceId,
          userId: owner,
          action: "workflow.update",
          params: { workflowId: job.id },
          success: true,
        },
        {
          workspaceId,
          userId: owner,
          action: "workflow.update",
          params: { workflowId: randomUUID() },
          success: true,
        },
      ])
      .returning();
    expect(inserted.map((r) => r.audience)).toEqual([owner, null]);
    const ids = inserted.map((r) => r.id).sort();

    async function seen(user: Parameters<typeof buildRouteTestApp>[1]) {
      const app = await buildRouteTestApp(async (server) => {
        await optioRoutes(server);
        await activityRoutes(server);
      }, user);
      try {
        const actions = await app.inject({ url: `/api/optio/actions?limit=500&userId=${owner}` });
        const activity = await app.inject({
          url: `/api/activity?type=action&limit=200&userId=${owner}`,
        });
        expect(actions.statusCode, actions.body).toBe(200);
        expect(activity.statusCode, activity.body).toBe(200);
        const mine = (rows: { id: string }[]) =>
          rows
            .map((r) => r.id)
            .filter((id) => ids.includes(id))
            .sort();
        return {
          actions: mine(actions.json<{ actions: { id: string }[] }>().actions),
          activity: mine(activity.json<{ items: { id: string }[] }>().items),
        };
      } finally {
        await app.close();
      }
    }

    process.env.OPTIO_AUTH_DISABLED = "true";
    try {
      expect(await seen({ user: null })).toEqual({ actions: ids, activity: ids });
    } finally {
      delete process.env.OPTIO_AUTH_DISABLED;
    }
    // Signed in, the private entry is its owner's and the unresolved one nobody's.
    const mineOnly = { actions: [inserted[0].id], activity: [inserted[0].id] };
    expect(await seen({ user: { id: owner, workspaceId, workspaceRole: "member" } })).toEqual(
      mineOnly,
    );
    expect(await seen({ user: { id: admin, workspaceId, workspaceRole: "admin" } })).toEqual({
      actions: [],
      activity: [],
    });
  });
});
