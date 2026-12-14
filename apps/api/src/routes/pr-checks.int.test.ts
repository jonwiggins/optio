import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRepoUrl, workLinkFromUrl } from "@optio/shared";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import {
  insertRepo,
  insertWorkspace,
  insertSessionWithChatEvents,
} from "../test-utils/integration/fixtures.js";
import { db } from "../db/client.js";
import {
  interactiveSessions,
  localHosts,
  localTerminals,
  sessionPrs,
  workspaces,
} from "../db/schema.js";
import { eq } from "drizzle-orm";
import { getWorkLinkStatuses } from "../services/work-link-status-service.js";
import { getRedisClient } from "../services/event-bus.js";
import { prReviewRoutes } from "./pr-reviews.js";

const platformFor = vi.hoisted(() => vi.fn());
vi.mock("../services/git-token-service.js", async (orig) => ({
  ...(await orig<typeof import("../services/git-token-service.js")>()),
  getGitPlatformForRepo: platformFor,
}));

describe("GET /api/pull-requests/checks", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  const repoUrl = "https://github.com/acme/private";
  const prUrl = repoUrl + "/pull/7";
  const ref = repoUrl + "/issues/7";
  const path = "/api/pull-requests/checks";
  const noAuth = { workspaceId: null, userId: null };
  function forge() {
    const platform = {
      getIssue: vi.fn().mockResolvedValue({ isPullRequest: true }),
      getCheckDetails: vi.fn().mockRejectedValue(new Error("Detailed checks unavailable")),
      getPullRequest: vi.fn().mockResolvedValue({ state: "open", headSha: "current" }),
      getCIChecks: vi.fn().mockResolvedValue([
        { name: "Build", status: "completed", conclusion: "success", raw: "private data" },
        { name: "Tests", status: "in_progress", conclusion: null },
        { name: "Lint", status: "completed", conclusion: "failure" },
      ]),
      getReviews: vi.fn().mockResolvedValue([]),
    };
    platformFor.mockResolvedValue({ ri: parseRepoUrl(repoUrl), platform });
    return platform;
  }

  it("reuses an unregistered Local PR badge for a resolved #ref and refreshes an expired head", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    const [host] = await db
      .insert(localHosts)
      .values({ name: "local", hostname: "test", platform: "linux" })
      .returning();
    const [terminal] = await db
      .insert(localTerminals)
      .values({
        hostId: host.id,
        title: "terminal",
        dir: "/tmp",
        spec: {},
        links: [workLinkFromUrl(ref)!],
      })
      .returning();
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    const platform = forge();
    const read = () =>
      app.inject({ url: path, query: { prUrl, sessionId: terminal.id, headSha: "invented" } });
    try {
      const badge = [{ url: ref, state: "open", checks: "failing", review: "none" }];
      expect(await getWorkLinkStatuses([ref], noAuth)).toEqual(badge);
      const result = await read();
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({
        headSha: "current",
        partial: true,
        sessionSnapshot: true,
        checks: [
          { name: "Build", status: "success" },
          { name: "Tests", status: "in_progress" },
          { name: "Lint", status: "failure" },
        ],
      });
      expect(result.headers["cache-control"]).toContain("no-store");
      expect(await getWorkLinkStatuses([ref], noAuth)).toEqual(badge);
      // Expansion verifies the current head before reusing a cached badge.
      expect(platform.getPullRequest).toHaveBeenCalledTimes(2);
      expect(platform.getCheckDetails).toHaveBeenCalledWith(expect.anything(), "current");
      expect(platform.getCIChecks).toHaveBeenCalledTimes(1);
      expect(platform.getCIChecks).toHaveBeenCalledWith(expect.anything(), "current");
      expect((await app.inject({ url: path, query: { prUrl } })).statusCode).toBe(404);
      // The same cache entry must never follow the PR to another commit.
      platform.getPullRequest.mockResolvedValue({ state: "open", headSha: "next" });
      platform.getCIChecks.mockResolvedValue([
        { name: "Deploy", status: "queued", conclusion: null },
      ]);
      expect((await read()).json()).toMatchObject({
        headSha: "next",
        checks: [{ name: "Deploy", status: "queued" }],
      });
      expect(platform.getCIChecks).toHaveBeenCalledTimes(2);
      expect(platform.getCIChecks).toHaveBeenLastCalledWith(expect.anything(), "next");
      await getRedisClient().del("optio:work-link-status:global:org:github:acme/private#7");
      expect((await read()).json().headSha).toBe("next");
      expect(platform.getCIChecks).toHaveBeenCalledTimes(3);
      await db.update(localTerminals).set({ links: [] }).where(eq(localTerminals.id, terminal.id));
      expect((await read()).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("loads cold pod Work links and tracked PRs through the same badge reader", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    const url = repoUrl + "/pull/11";
    const session = await insertSessionWithChatEvents(0, { links: [workLinkFromUrl(url)!] });
    const tracked = repoUrl + "/pull/12";
    await db.insert(sessionPrs).values({ sessionId: session.id, prNumber: 12, prUrl: tracked });
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    const platform = forge();
    const read = (prUrl: string) =>
      app.inject({ url: path, query: { prUrl, sessionId: session.id } });
    try {
      expect((await read(url)).statusCode).toBe(200);
      expect((await read(tracked)).statusCode).toBe(200);
      expect(platform.getPullRequest).toHaveBeenCalledTimes(2);
      expect(platformFor).toHaveBeenCalledWith(repoUrl, { userId: undefined, workspaceId: null });
      expect((await getWorkLinkStatuses([url], noAuth))[0]).toEqual({
        url,
        state: "open",
        checks: "failing",
        review: "none",
      });
      expect(platform.getPullRequest).toHaveBeenCalledTimes(3);
      await db
        .update(interactiveSessions)
        .set({ workspaceId: crypto.randomUUID() })
        .where(eq(interactiveSessions.id, session.id));
      expect((await read(url)).statusCode).toBe(404);
      expect((await read(tracked)).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("never treats a caller-supplied session or URL as authority for a provider lookup", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    const url = repoUrl + "/pull/13";
    const custom = "https://gitlab.internal/org/app/-/merge_requests/4";
    const links = [workLinkFromUrl(url)!, workLinkFromUrl(custom)!];
    const mine = await insertSessionWithChatEvents(0, { links });
    const owned = await insertSessionWithChatEvents(0, { links, userId: crypto.randomUUID() });
    const foreign = await insertSessionWithChatEvents(0, {
      links,
      workspaceId: crypto.randomUUID(),
    });
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    const signedIn = await buildRouteTestApp(prReviewRoutes, {
      user: { id: crypto.randomUUID(), workspaceId: crypto.randomUUID(), workspaceRole: "viewer" },
    });
    const missing = await buildRouteTestApp(prReviewRoutes, {
      user: { id: crypto.randomUUID(), workspaceId: null, workspaceRole: "viewer" },
    });
    const read = (sessionId: string, prUrl = url, client = app) =>
      client.inject({ url: path, query: { prUrl, sessionId } });
    try {
      for (const id of [owned.id, foreign.id, crypto.randomUUID()])
        expect((await read(id)).statusCode).toBe(404);
      for (const invalid of [
        custom,
        prUrl,
        url + "tail",
        url.replace("github.com", "example.org@github.com"),
        url.replace("/acme/", "/else/"),
      ])
        expect((await read(mine.id, invalid)).statusCode).toBe(404);
      for (const client of [signedIn, missing])
        expect((await read(mine.id, url, client)).statusCode).toBe(404);
      vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
      expect((await read(mine.id)).statusCode).toBe(404);
      expect(platformFor).not.toHaveBeenCalled();
    } finally {
      await Promise.all([app.close(), signedIn.close(), missing.close()]);
    }
  });

  it("rejects clone suffixes in session PR links before any provider call", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    const foreign = await insertRepo({ workspaceId: (await insertWorkspace()).id });
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    try {
      for (const base of [foreign.repoUrl, repoUrl]) {
        const link = base + ".git/pull/18";
        const { id: sessionId } = await insertSessionWithChatEvents(0, {
          links: [workLinkFromUrl(link)!],
        });
        for (const suffix of [".git", ".GIT", ".Git", ""]) {
          const prUrl = base + suffix + "/pull/18";
          expect((await app.inject({ url: path, query: { prUrl, sessionId } })).statusCode).toBe(
            404,
          );
        }
      }
      expect(platformFor).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("expands merged pod PRs with bounded job details for the verified head and repository", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    const url = repoUrl + "/pull/36";
    const { id: sessionId } = await insertSessionWithChatEvents(0);
    await db.insert(sessionPrs).values({ sessionId, prNumber: 36, prUrl: url, prState: "merged" });
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    const platform = forge();
    const head = { number: 36, state: "closed", merged: true, headSha: "verified", url };
    platform.getPullRequest.mockResolvedValue(head);
    const jobUrl = repoUrl + "/actions/runs/123/job/456";
    const getCheckDetails = vi.fn().mockResolvedValue({
      partial: true,
      workflowsOnly: false,
      checks: [
        { name: "CI / Build", status: "success", url: jobUrl + "?secret=1#summary" },
        {
          name: "CI / Test",
          status: "failure",
          url: "https://github.com/acme/other/actions/runs/123",
        },
        { name: "External", status: "pending", url: "https://ci.example.com/job/6" },
      ],
    });
    const ri = parseRepoUrl(repoUrl);
    platformFor.mockResolvedValue({ ri, platform: { ...platform, getCheckDetails } });
    const read = () =>
      app.inject({ url: path, query: { prUrl: url, sessionId, headSha: "untrusted" } });
    try {
      const result = await read();
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({
        headSha: "verified",
        partial: true,
        workflowsOnly: false,
        checks: [
          { name: "CI / Build", status: "success", url: jobUrl },
          { name: "CI / Test", status: "failure" },
          { name: "External", status: "pending" },
        ],
      });
      expect(getCheckDetails).toHaveBeenCalledWith(ri, "verified");
      expect(platform.getCIChecks).not.toHaveBeenCalled();
      platform.getPullRequest.mockResolvedValueOnce({
        ...head,
        url: "https://github.com/acme/other/pull/36",
      });
      expect((await read()).statusCode).toBe(404);
      platform.getPullRequest.mockResolvedValueOnce({ ...head, number: 37 });
      expect((await read()).statusCode).toBe(404);
      expect(getCheckDetails).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("distinguishes provider failure from an empty session result without exposing errors", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    const url = repoUrl + "/pull/14";
    const session = await insertSessionWithChatEvents(0, { links: [workLinkFromUrl(url)!] });
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    const platform = forge();
    platform.getCIChecks.mockRejectedValue(new Error("private failure"));
    try {
      const res = await app.inject({ url: path, query: { prUrl: url, sessionId: session.id } });
      expect(res.statusCode).toBe(502);
      expect(res.body).not.toContain("private failure");
    } finally {
      await app.close();
    }
  });

  it("prefers a registered Default repository even for a session with mixed-case PR text", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.slug, "default"));
    const repo = await insertRepo({ workspaceId: workspace.id });
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    platformFor.mockResolvedValue({
      ri: parseRepoUrl(repo.repoUrl),
      platform: {
        getPullRequest: vi.fn().mockResolvedValue({ headSha: "fresh" }),
        getCheckDetails: vi.fn().mockResolvedValue({ partial: false, checks: [] }),
      },
    });
    try {
      const res = await app.inject({
        url: path,
        query: {
          prUrl: repo.repoUrl.toUpperCase() + "/pull/4?tab=checks",
          sessionId: crypto.randomUUID(),
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ headSha: "fresh", partial: false, checks: [] });
      expect(platformFor).toHaveBeenCalledWith(repo.repoUrl, { server: true, workspaceId: null });
    } finally {
      await app.close();
    }
  });

  it("does not borrow credentials from another workspace with sign-in disabled", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    const workspace = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: workspace.id });
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    platformFor.mockClear();
    try {
      const result = await app.inject({
        method: "GET",
        url: "/api/pull-requests/checks",
        query: { prUrl: `${repo.repoUrl}/pull/1` },
      });
      expect(result.statusCode).toBe(404);
      const prUrl = repo.repoUrl + "/pull/1";
      const { id: sessionId } = await insertSessionWithChatEvents(0, {
        links: [workLinkFromUrl(prUrl)!],
      });
      expect((await app.inject({ url: path, query: { prUrl, sessionId } })).statusCode).toBe(404);
      expect(platformFor).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("uses a registered repo and the provider's current head, even for a viewer", async () => {
    const workspace = await insertWorkspace();
    const other = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: workspace.id });
    const foreign = await insertRepo({ workspaceId: other.id });
    const app = await buildRouteTestApp(prReviewRoutes, {
      user: { id: "viewer", workspaceId: workspace.id, workspaceRole: "viewer" },
    });
    const read = (repoUrl: string) =>
      app.inject({
        method: "GET",
        url: "/api/pull-requests/checks",
        query: { prUrl: `${repoUrl}/pull/7`, headSha: "bogus" },
      });
    try {
      expect((await read(foreign.repoUrl)).statusCode).toBe(404);
      expect((await read("https://github.com/not/registered")).statusCode).toBe(404);
      expect((await read("bad url")).statusCode).toBe(400);
      expect(platformFor).not.toHaveBeenCalled();

      const job = `${repo.repoUrl}/actions/runs/100/job/200`;
      const ri = parseRepoUrl(repo.repoUrl);
      const getPullRequest = vi.fn().mockResolvedValue({ headSha: "abcdef" });
      const getCheckDetails = vi.fn().mockResolvedValue({
        partial: true,
        workflowsOnly: false,
        checks: [
          {
            name: "Build",
            status: "failure",
            url: `${job}?token=secret#summary`,
            privateData: "secret",
          },
          { name: "External", status: "success", url: "https://outside.example/secret" },
        ],
      });
      platformFor.mockResolvedValue({ ri, platform: { getPullRequest, getCheckDetails } });
      const res = await read(repo.repoUrl);
      expect(platformFor).toHaveBeenCalledWith(repo.repoUrl, {
        server: true,
        workspaceId: workspace.id,
      });
      expect(getPullRequest).toHaveBeenCalledWith(ri, 7);
      expect(getCheckDetails).toHaveBeenCalledWith(ri, "abcdef");
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toContain("no-store");
      expect(res.json()).toEqual({
        headSha: "abcdef",
        partial: true,
        workflowsOnly: false,
        checks: [
          { name: "Build", status: "failure", url: job },
          { name: "External", status: "success" },
        ],
      });
      getCheckDetails.mockRejectedValue(new Error("secret"));
      const error = await read(repo.repoUrl);
      expect(error.statusCode).toBe(502);
      expect(error.body).not.toContain("secret");
    } finally {
      await app.close();
    }
  });
});
