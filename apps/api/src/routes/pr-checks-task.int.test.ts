import { workLinkFromUrl } from "@optio/shared";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import {
  localHosts,
  localTerminals,
  repos,
  taskPrs,
  tasks,
  users,
  workspaces,
} from "../db/schema.js";
import { getGitHubToken } from "../services/github-token-service.js";
import { registerHost } from "../services/local-host-service.js";
import { createRepo } from "../services/repo-service.js";
import { updateTaskPr } from "../services/task-service.js";
import { createWork } from "../services/work-write-service.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import {
  insertRepo,
  insertSessionWithChatEvents,
  insertWorkspace,
} from "../test-utils/integration/fixtures.js";
import { prReviewRoutes } from "./pr-reviews.js";

vi.mock("../services/github-token-service.js", async (orig) => ({
  ...(await orig<typeof import("../services/github-token-service.js")>()),
  getGitHubToken: vi.fn(async () => "test-only"),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  const [{ taskQueue }, { workflowRunQueue }, { reconcileQueue }, { getRedisClient }] =
    await Promise.all([
      import("../workers/task-worker.js"),
      import("../workers/workflow-worker.js"),
      import("../services/reconcile-queue.js"),
      import("../services/event-bus.js"),
    ]);
  await Promise.allSettled([
    taskQueue.close(),
    workflowRunQueue.close(),
    reconcileQueue.close(),
    getRedisClient().quit(),
  ]);
});

const path = "/api/pull-requests/checks";
const scope = { workspaceId: null, userId: null };

async function fixture(runTarget: "local" | "cluster") {
  vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
  const name = "app-" + crypto.randomUUID().slice(0, 8);
  const repoUrl = `https://github.com/acme/${name}`;
  const prUrl = repoUrl + "/pull/7";
  const dir = "/checkout";
  const host = await registerHost({
    ...scope,
    hostname: name,
    platform: "linux",
    dirs: [{ path: dir, repoUrl: `git@github.com:Acme/${name}.git` }],
  });
  const task = await createWork(
    {
      name,
      when: { type: "manual" },
      where: {
        runTarget,
        repoUrl,
        repoBranch: "main",
        ...(runTarget === "local" ? { localHostId: host.id, localDir: dir } : {}),
      },
      who: { runtime: "claude-code" },
      what: { prompt: "Fixture" },
      then: "until-merged",
      mergeWhenReady: false,
    },
    { ...scope, isAdmin: true },
  );
  expect(task.kind).toBe("repo-task");
  await updateTaskPr(task.id, prUrl);
  const send = vi.fn(async (url: string) => {
    const endpoint = new URL(url);
    expect(endpoint.origin).toBe("https://api.github.com");
    const base = "/repos/acme/" + name;
    if (endpoint.pathname === base + "/pulls/7")
      return Response.json({
        number: 7,
        head: { sha: "actualhead" },
        html_url: prUrl,
        state: "open",
      });
    if (endpoint.pathname === base + "/commits/actualhead/check-runs")
      return Response.json({
        total_count: 1,
        check_runs: [{ name: "Build", status: "completed", conclusion: "success" }],
      });
    if (endpoint.pathname === base + "/commits/actualhead/status")
      return Response.json({ total_count: 1, statuses: [{ context: "Deploy", state: "pending" }] });
    throw new Error("Unexpected fixture request");
  });
  vi.stubGlobal("fetch", send);
  return { taskId: task.id, hostId: host.id, repoUrl, prUrl, send };
}

it.each(["local", "cluster"] as const)(
  "expands a %s coding task's detected PR on an unregistered checkout",
  async (target) => {
    const { taskId, repoUrl, prUrl, send } = await fixture(target);
    // A different GitHub host with the same owner and name is unrelated.
    await insertRepo({ repoUrl: repoUrl.replace("github.com", "github.example.org") });
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    try {
      expect((await app.inject({ url: path, query: { prUrl } })).statusCode).toBe(404);
      expect(send).not.toHaveBeenCalled();
      const result = await app.inject({ url: path, query: { prUrl, taskId, headSha: "invented" } });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({
        headSha: "actualhead",
        partial: false,
        checks: [
          { name: "Build", status: "success" },
          { name: "Deploy", status: "pending" },
        ],
      });
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
    }
  },
);

it.each(["local", "cluster"] as const)(
  "allows saved %s task and session links for Default or unscoped aliases, denies foreign-only aliases",
  async (target) => {
    const { taskId, hostId, repoUrl, prUrl, send } = await fixture(target);
    const workspace = await insertWorkspace();
    const [defaultWorkspace] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.slug, "default"));
    const links = [workLinkFromUrl(prUrl)!];
    const session =
      target === "local"
        ? (
            await db
              .insert(localTerminals)
              .values({ hostId, title: "CI", dir: "/checkout", spec: {}, links })
              .returning()
          )[0]
        : await insertSessionWithChatEvents(0, { links });
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    const signedIn = await buildRouteTestApp(prReviewRoutes, {
      user: { id: crypto.randomUUID(), workspaceId: crypto.randomUUID(), workspaceRole: "viewer" },
    });
    const queries: Record<string, string>[] = [
      { prUrl, taskId },
      { prUrl, sessionId: session.id },
    ];
    try {
      for (const alias of [
        repoUrl.replace("github.com", "github.com:443"),
        repoUrl + "/tree/main",
        repoUrl + "?tab=readme",
        repoUrl.toUpperCase() + ".GIT",
        repoUrl + ".git/tree/main",
        repoUrl.replace("/acme/", "/%61cme/"),
      ]) {
        const registration = await createRepo({
          repoUrl: alias,
          fullName: new URL(repoUrl).pathname.slice(1),
          workspaceId: workspace.id,
        });
        send.mockClear();
        vi.mocked(getGitHubToken).mockClear();
        for (const query of queries) {
          const result = await app.inject({ url: path, query });
          expect(result.statusCode, alias).toBe(404);
        }
        expect(send).not.toHaveBeenCalled();
        expect(getGitHubToken).not.toHaveBeenCalled();

        // Keep the foreign registration. A matching eligible scope allows the saved
        // link but must never choose another workspace's credential.
        for (const workspaceId of [defaultWorkspace.id, null]) {
          const eligible = await insertRepo({ repoUrl: registration.repoUrl, workspaceId });
          vi.mocked(getGitHubToken).mockClear();
          expect((await app.inject({ url: path, query: { prUrl } })).statusCode).toBe(404);
          for (const query of queries) {
            expect((await signedIn.inject({ url: path, query })).statusCode).toBe(404);
            const result = await app.inject({ url: path, query });
            expect(result.statusCode, alias).toBe(200);
            expect(result.json().headSha).toBe("actualhead");
          }
          expect(vi.mocked(getGitHubToken).mock.calls).toEqual(
            queries.map(() => [{ server: true, workspaceId: null }]),
          );
          await db.delete(repos).where(eq(repos.id, eligible.id));
        }
        await db.delete(repos).where(eq(repos.id, registration.id));
      }
    } finally {
      await Promise.all([app.close(), signedIn.close()]);
    }
  },
);

it("denies other users, workspaces, stale PRs and unverified tasks before any provider read", async () => {
  const { taskId, hostId, prUrl, repoUrl, send } = await fixture("local");
  const ws = await insertWorkspace();
  const [user] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: "fixture",
      email: "viewer@example.test",
      displayName: "Viewer",
    })
    .returning();
  const app = await buildRouteTestApp(prReviewRoutes, { user: null });
  const signedIn = await buildRouteTestApp(prReviewRoutes, {
    user: { id: user.id, workspaceId: ws.id, workspaceRole: "viewer" },
  });
  const read = (
    query: { taskId?: string; sessionId?: string; prUrl?: string } = {},
    client = app,
  ) => client.inject({ url: path, query: { prUrl, taskId, ...query } });
  try {
    for (const other of [
      { taskId: crypto.randomUUID() },
      { sessionId: crypto.randomUUID() },
      { prUrl: repoUrl + "/pull/8" },
      { prUrl: repoUrl + ".GIT/pull/7" },
      { prUrl: "https://github.com/else/app/pull/7" },
    ])
      expect((await read(other)).statusCode).toBe(404);
    expect((await read({}, signedIn)).statusCode).toBe(404);
    const [original] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    for (const patch of [
      { ownerUserId: user.id },
      { createdBy: user.id },
      { workspaceId: ws.id },
      { taskType: "review" },
      { metadata: { retention: { prunedAt: new Date().toISOString() } } },
      { prNumber: 8 },
      { repoUrl: "https://github.com/other/app" },
      { localDir: "/unlisted" },
    ]) {
      await db.update(tasks).set(patch).where(eq(tasks.id, taskId));
      expect((await read()).statusCode).toBe(404);
      await db.update(tasks).set(original).where(eq(tasks.id, taskId));
    }
    for (const change of [
      { source: "attached" },
      { repoUrl: "https://github.com/other/app" },
      { url: repoUrl + "/pull/8", number: 8 },
    ]) {
      await db.update(taskPrs).set(change).where(eq(taskPrs.taskId, taskId));
      expect((await read()).statusCode).toBe(404);
      await db
        .update(taskPrs)
        .set({ source: "branch", repoUrl, url: prUrl, number: 7 })
        .where(eq(taskPrs.taskId, taskId));
    }
    await db.update(localHosts).set({ workspaceId: ws.id }).where(eq(localHosts.id, hostId));
    expect((await read()).statusCode).toBe(404);
    await db
      .update(localHosts)
      .set({
        workspaceId: null,
        dirs: [{ path: "/checkout", repoUrl: "https://github.com/other/app" }],
      })
      .where(eq(localHosts.id, hostId));
    expect((await read()).statusCode).toBe(404);
    await db
      .update(localHosts)
      .set({ dirs: [{ path: "/checkout", repoUrl }] })
      .where(eq(localHosts.id, hostId));
    await insertRepo({ repoUrl, workspaceId: ws.id });
    expect((await read()).statusCode).toBe(404);
    expect(send).not.toHaveBeenCalled();
  } finally {
    await Promise.all([app.close(), signedIn.close()]);
  }
});
