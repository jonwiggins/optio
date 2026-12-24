/**
 * GET /api/activity against real Postgres. The feed is one raw UNION ALL over
 * four sources, so type mistakes (e.g. COALESCE of the `task_state` enum with
 * a text literal) only show up on a real database — a mocked db happily
 * returned rows while every real call 500'd.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { db } from "../db/client.js";
import { authEvents, optioActions, podHealthEvents, taskEvents, users } from "../db/schema.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { insertTask, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { activityRoutes } from "./activity.js";

async function insertUser(displayName: string, deploymentAdmin = false) {
  const [row] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: `it-${randomBytes(4).toString("hex")}`,
      email: `${displayName.toLowerCase()}-${randomBytes(4).toString("hex")}@activity.it`,
      displayName,
      deploymentAdmin,
    })
    .returning();
  return row;
}

type Item = {
  id: string;
  type: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  summary: string;
  actor: { id: string; displayName: string } | null;
  details: Record<string, unknown> | null;
};

async function seedFeed() {
  // auth / infra events are deployment-wide (no workspace column): start each
  // test from none so the counts below are this test's rows only.
  await db.delete(authEvents);
  await db.delete(podHealthEvents);
  const ws = await insertWorkspace();
  const other = await insertWorkspace();
  const user = await insertUser("Ada");
  const task = await insertTask({ workspaceId: ws.id, title: "feed task", state: "running" });
  const foreignTask = await insertTask({ workspaceId: other.id, title: "other ws task" });

  // The first transition has no from_state (task creation) — the row that
  // used to break the query — then an ordinary one with a user attached.
  await db.insert(taskEvents).values([
    { taskId: task.id, fromState: null, toState: "pending", trigger: "created" },
    {
      taskId: task.id,
      fromState: "pending",
      toState: "queued",
      trigger: "submit",
      userId: user.id,
    },
    { taskId: foreignTask.id, fromState: null, toState: "pending", trigger: "created" },
  ]);
  await db.insert(optioActions).values({
    workspaceId: ws.id,
    userId: user.id,
    action: "task.retry",
    params: { taskId: task.id, apiKey: "must-not-leak" },
    success: true,
  });
  await db.insert(authEvents).values({
    tokenType: "claude",
    source: "it",
    errorMessage: "token expired",
  });
  await db.insert(podHealthEvents).values([
    {
      workspaceId: ws.id,
      repoPodId: task.id,
      repoUrl: task.repoUrl,
      eventType: "oom_killed",
      podName: null,
      message: "OOMKilled",
    },
    // Another workspace's pod, and one whose workspace is unknown.
    {
      workspaceId: other.id,
      repoPodId: foreignTask.id,
      repoUrl: foreignTask.repoUrl,
      eventType: "crashed",
      podName: "other-ws-pod",
      message: "other tenant crash",
    },
    {
      workspaceId: null,
      repoPodId: randomUUID(),
      repoUrl: "https://git.example.com/legacy/repo",
      eventType: "restarted",
      podName: "unattributed-pod",
      message: "legacy",
    },
  ]);
  return { ws, other, user, task, foreignTask };
}

type Feed = { items: Item[]; total: number; stats: Record<string, number> };

/** The feed as `user` reads it (`null` = no one signed in). */
async function read(
  user: { id: string; workspaceId: string; workspaceRole: "admin" | "member" } | null,
  query = "",
): Promise<Feed> {
  const app = await buildRouteTestApp(activityRoutes, { user });
  try {
    const res = await app.inject({ method: "GET", url: "/api/activity?days=1&limit=200" + query });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<Feed>();
  } finally {
    await app.close();
  }
}

const EMPTY: Feed = {
  items: [],
  total: 0,
  stats: { actions: 0, taskEvents: 0, authEvents: 0, infraEvents: 0 },
};

describe("GET /api/activity (integration)", () => {
  afterEach(() => {
    delete process.env.OPTIO_AUTH_DISABLED;
  });

  it("returns every source, including task events with no from_state", async () => {
    const { ws, user, task } = await seedFeed();
    const app = await buildRouteTestApp(activityRoutes, {
      user: { id: user.id, workspaceId: ws.id, workspaceRole: "admin" },
    });

    const res = await app.inject({ method: "GET", url: "/api/activity?days=1&limit=200" });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{ items: Item[]; total: number; stats: Record<string, number> }>();

    // Workspace admin: own workspace's task events, actions and pod events;
    // never another workspace's, nor the deployment's auth events or pod
    // events with no workspace (anyone can create a workspace and be its admin).
    expect(body.stats).toEqual({ actions: 1, taskEvents: 2, authEvents: 0, infraEvents: 1 });
    expect(body.total).toBe(4);

    const taskItems = body.items.filter((i) => i.type === "task_event");
    const created = taskItems.find((i) => i.action === "task:new→pending");
    expect(created).toMatchObject({
      resourceType: "task",
      resourceId: task.id,
      summary: "Task transitioned to pending via created",
      actor: null,
      details: { fromState: null, toState: "pending", trigger: "created" },
    });
    const queued = taskItems.find((i) => i.action === "task:pending→queued");
    expect(queued).toMatchObject({
      summary: "Task transitioned to queued via submit",
      actor: { id: user.id, displayName: "Ada" },
      details: { fromState: "pending", toState: "queued", trigger: "submit" },
    });

    const action = body.items.find((i) => i.type === "action");
    expect(action).toMatchObject({
      action: "task.retry",
      resourceType: "task",
      resourceId: task.id,
      summary: "task.retry succeeded",
    });
    expect(action?.details).not.toHaveProperty("apiKey");

    expect(body.items.some((i) => i.type === "auth_event")).toBe(false);
    expect(body.items.filter((i) => i.type === "infra_event")).toHaveLength(1);
    expect(body.items.find((i) => i.type === "infra_event")).toMatchObject({
      action: "pod:oom_killed",
      summary: "Pod unknown oom_killed",
      details: { eventType: "oom_killed", podName: null, message: "OOMKilled" },
    });
    await app.close();
  });

  it("gives a deployment admin the auth events and the pod events with no workspace", async () => {
    const { ws } = await seedFeed();
    const dee = await insertUser("Dee", true);
    const app = await buildRouteTestApp(activityRoutes, {
      user: { id: dee.id, workspaceId: ws.id, workspaceRole: "member" },
    });

    const res = await app.inject({ method: "GET", url: "/api/activity?days=1&limit=200" });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{ items: Item[]; stats: Record<string, number> }>();
    expect(body.stats).toMatchObject({ authEvents: 1, infraEvents: 2 });
    expect(body.items.find((i) => i.type === "auth_event")).toMatchObject({
      action: "auth:claude_failed",
      summary: "claude auth failed: token expired",
    });
    const pods = body.items
      .filter((i) => i.type === "infra_event")
      .map((i) => i.action)
      .sort();
    // Their workspace's pod and the unattributed one; never another workspace's.
    expect(pods).toEqual(["pod:oom_killed", "pod:restarted"]);
    await app.close();
  });

  it("filters to task events for a member, scoped to their workspace", async () => {
    const { ws, user, foreignTask } = await seedFeed();
    const app = await buildRouteTestApp(activityRoutes, {
      user: { id: user.id, workspaceId: ws.id, workspaceRole: "member" },
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/activity?type=task_event&resourceType=task",
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{ items: Item[]; stats: Record<string, number> }>();
    expect(body.items.map((i) => i.action).sort()).toEqual([
      "task:new→pending",
      "task:pending→queued",
    ]);
    expect(body.items.some((i) => i.resourceId === foreignTask.id)).toBe(false);
    expect(body.stats).toEqual({ actions: 0, taskEvents: 2, authEvents: 0, infraEvents: 0 });
    await app.close();
  });

  it("filters by actor across actions and task events", async () => {
    const { ws, user } = await seedFeed();
    const app = await buildRouteTestApp(activityRoutes, {
      user: { id: user.id, workspaceId: ws.id, workspaceRole: "admin" },
    });

    const res = await app.inject({ method: "GET", url: `/api/activity?userId=${user.id}` });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{ items: Item[] }>();
    expect(body.items.map((i) => i.type).sort()).toEqual(["action", "task_event"]);
    expect(body.items.every((i) => i.actor?.id === user.id)).toBe(true);
    await app.close();
  });

  it("paginates the merged feed newest first", async () => {
    const { ws, user } = await seedFeed();
    const app = await buildRouteTestApp(activityRoutes, {
      user: { id: user.id, workspaceId: ws.id, workspaceRole: "admin" },
    });

    const page1 = (await app.inject({ method: "GET", url: "/api/activity?limit=2" })).json();
    const page2 = (
      await app.inject({ method: "GET", url: "/api/activity?limit=2&offset=2" })
    ).json();
    expect(page1.total).toBe(4);
    expect(page1.items).toHaveLength(2);
    expect(page2.items).toHaveLength(2);
    const ids = [...page1.items, ...page2.items].map((i: Item) => i.id);
    expect(new Set(ids).size).toBe(4);
    const stamps = [...page1.items, ...page2.items].map((i: { timestamp: string }) =>
      Date.parse(i.timestamp),
    );
    expect([...stamps].sort((a, b) => b - a)).toEqual(stamps);
    await app.close();
  });

  it("shows a member their workspace's actions and task events, no pod or auth events", async () => {
    const { ws, user, task } = await seedFeed();
    const member = { id: user.id, workspaceId: ws.id, workspaceRole: "member" as const };

    const body = await read(member);
    expect(body.stats).toEqual({ actions: 1, taskEvents: 2, authEvents: 0, infraEvents: 0 });
    expect(body.total).toBe(3);
    expect(body.items.map((i) => i.type).sort()).toEqual(["action", "task_event", "task_event"]);
    expect(body.items.filter((i) => i.type === "task_event").map((i) => i.resourceId)).toEqual([
      task.id,
      task.id,
    ]);
    // Asking for the admin-only sources by name gets nothing, counts included.
    expect(await read(member, "&type=infra_event")).toEqual(EMPTY);
    expect(await read(member, "&type=auth_event")).toEqual(EMPTY);
  });

  it("gives a workspace admin their own pods' events and no auth events, by name too", async () => {
    const { ws, user } = await seedFeed();
    const admin = { id: user.id, workspaceId: ws.id, workspaceRole: "admin" as const };

    const pods = await read(admin, "&type=infra_event");
    expect(pods.stats).toEqual({ actions: 0, taskEvents: 0, authEvents: 0, infraEvents: 1 });
    expect(pods.total).toBe(1);
    expect(pods.items.map((i) => i.action)).toEqual(["pod:oom_killed"]);
    expect(await read(admin, "&type=auth_event")).toEqual(EMPTY);
  });

  it("gives the other workspace its own feed, and nothing of the first's", async () => {
    const { ws, other, user, task, foreignTask } = await seedFeed();
    const outsider = await insertUser("Olu");
    await db.insert(optioActions).values({
      workspaceId: other.id,
      userId: outsider.id,
      action: "repo.update",
      success: true,
    });

    const body = await read({ id: outsider.id, workspaceId: other.id, workspaceRole: "admin" });
    expect(body.stats).toEqual({ actions: 1, taskEvents: 1, authEvents: 0, infraEvents: 1 });
    expect(body.total).toBe(3);
    expect(body.items.find((i) => i.type === "action")).toMatchObject({
      action: "repo.update",
      actor: { id: outsider.id },
    });
    expect(body.items.find((i) => i.type === "task_event")).toMatchObject({
      resourceId: foreignTask.id,
    });
    expect(body.items.find((i) => i.type === "infra_event")).toMatchObject({
      action: "pod:crashed",
      summary: "Pod other-ws-pod crashed",
    });
    expect(body.items.some((i) => i.resourceId === task.id)).toBe(false);
    // A filter naming the first workspace's actor finds nothing of theirs here.
    expect(
      await read(
        { id: outsider.id, workspaceId: other.id, workspaceRole: "admin" },
        `&userId=${user.id}`,
      ),
    ).toEqual(EMPTY);

    // And the first workspace still reads only its own.
    const first = await read({ id: user.id, workspaceId: ws.id, workspaceRole: "admin" });
    expect(first.stats).toEqual({ actions: 1, taskEvents: 2, authEvents: 0, infraEvents: 1 });
    expect(first.items.find((i) => i.type === "action")).toMatchObject({ action: "task.retry" });
    expect(first.items.some((i) => i.resourceId === foreignTask.id)).toBe(false);
  });

  it("adds only what has no workspace for a deployment admin, never another workspace's", async () => {
    const { ws, other, user, task, foreignTask } = await seedFeed();
    const dee = await insertUser("Dee", true);
    await db.insert(optioActions).values([
      { workspaceId: null, userId: dee.id, action: "usage.export", success: true },
      { workspaceId: other.id, userId: dee.id, action: "secret.create", success: true },
    ]);
    // A task from before workspaces has none: the deployment's, like the rest.
    const legacy = await insertTask({ workspaceId: null, title: "legacy task" });
    await db
      .insert(taskEvents)
      .values({ taskId: legacy.id, fromState: null, toState: "pending", trigger: "created" });

    const body = await read({ id: dee.id, workspaceId: ws.id, workspaceRole: "member" });
    const actions = body.items.filter((i) => i.type === "action").map((i) => i.action);
    expect(actions).toContain("task.retry");
    expect(actions).toContain("usage.export");
    expect(actions).not.toContain("secret.create");
    const taskIds = body.items.filter((i) => i.type === "task_event").map((i) => i.resourceId);
    expect([...taskIds].sort()).toEqual([legacy.id, task.id, task.id].sort());
    expect(taskIds).not.toContain(foreignTask.id);
    expect(JSON.stringify(body.items)).not.toContain("other tenant crash");
    expect(body.stats).toMatchObject({ taskEvents: 3, authEvents: 1, infraEvents: 2 });

    // The same workspace's own admin gets none of the deployment's rows.
    const own = await read({ id: user.id, workspaceId: ws.id, workspaceRole: "admin" });
    expect(own.stats).toEqual({ actions: 1, taskEvents: 2, authEvents: 0, infraEvents: 1 });
    expect(own.items.some((i) => i.resourceId === legacy.id)).toBe(false);
    expect(own.items.some((i) => i.action === "usage.export")).toBe(false);
  });

  it("leaves the feed unscoped for the auth-disabled operator (local development)", async () => {
    const { task, foreignTask } = await seedFeed();
    process.env.OPTIO_AUTH_DISABLED = "true";

    const body = await read(null);
    // Auth and pod events start from none in each test: all of them show.
    expect(body.stats).toMatchObject({ authEvents: 1, infraEvents: 3 });
    expect(
      body.items
        .filter((i) => i.type === "infra_event")
        .map((i) => i.action)
        .sort(),
    ).toEqual(["pod:crashed", "pod:oom_killed", "pod:restarted"]);
    const taskIds = body.items.filter((i) => i.type === "task_event").map((i) => i.resourceId);
    expect(taskIds).toContain(task.id);
    expect(taskIds).toContain(foreignTask.id);
    expect(body.items.some((i) => i.type === "action" && i.resourceId === task.id)).toBe(true);
  });
});
