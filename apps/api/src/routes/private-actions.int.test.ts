import type { FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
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
});
