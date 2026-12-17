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
import { optioActions, podHealthEvents, users } from "../db/schema.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import { activityRoutes } from "./activity.js";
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

  async function listed(user: { id: string; workspaceId: string; role: Role } | null) {
    const app = await buildRouteTestApp(optioRoutes, {
      user: user && { id: user.id, workspaceId: user.workspaceId, workspaceRole: user.role },
    });
    const res = await app.inject({ method: "GET", url: "/api/optio/actions?limit=500" });
    await app.close();
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{ actions: { action: string }[]; total: number }>();
    return { names: body.actions.map((a) => a.action).sort(), total: body.total };
  }

  async function feed(user: { id: string; workspaceId: string; role: Role }) {
    const app = await buildRouteTestApp(activityRoutes, {
      user: { id: user.id, workspaceId: user.workspaceId, workspaceRole: user.role },
    });
    const res = await app.inject({ method: "GET", url: "/api/activity?type=action&limit=200" });
    await app.close();
    expect(res.statusCode, res.body).toBe(200);
    return res
      .json<{ items: { action: string }[] }>()
      .items.map((i) => i.action)
      .sort();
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
    async function alerts(user: { id: string; workspaceId: string; role: Role }) {
      const app = await buildRouteTestApp(optioRoutes, {
        user: { id: user.id, workspaceId: user.workspaceId, workspaceRole: user.role },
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
    await db.delete(podHealthEvents);
  });

  it("lets the operator read everything with auth disabled (local dev)", async () => {
    process.env.OPTIO_AUTH_DISABLED = "true";
    expect(await listed(null)).toEqual({
      names: ["repo.update", "secret.create", "task.retry", "usage.export"],
      total: 4,
    });
  });
});
