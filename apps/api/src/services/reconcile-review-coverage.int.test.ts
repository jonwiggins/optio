import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseRepoUrl, reconcileRepo, type CICheck, type PullRequest } from "@optio/shared";
import { db } from "../db/client.js";
import { prReviews } from "../db/schema.js";
import { insertRepo, insertTask } from "../test-utils/integration/fixtures.js";
import {
  buildWorldSnapshot,
  loadActiveReviewSubtask,
  loadReviewCoversPr,
} from "./reconcile-snapshot.js";
import { getRedisClient } from "./event-bus.js";

const git = vi.hoisted(() => ({
  getPullRequest: vi.fn(),
  getCIChecks: vi.fn(),
  getReviews: vi.fn(),
  mergePullRequest: vi.fn(),
}));
vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: async (repoUrl: string) => ({
    platform: { type: "github", ...git },
    ri: parseRepoUrl(repoUrl),
  }),
}));

let pr: PullRequest;
let checks: CICheck[];

beforeEach(() => {
  vi.clearAllMocks();
  pr = {
    number: 42,
    title: "test",
    body: "",
    state: "open",
    merged: false,
    mergeable: true,
    draft: false,
    headSha: "head-a",
    baseBranch: "main",
    url: "https://github.com/it-org/merge/pull/42",
    author: "it",
    assignees: [],
    labels: [],
    createdAt: "",
    updatedAt: "",
  };
  checks = [{ name: "test", status: "completed", conclusion: "success" }];
  git.getPullRequest.mockImplementation(async () => ({ ...pr }));
  git.getCIChecks.mockImplementation(async () => checks);
  git.getReviews.mockResolvedValue([]);
  git.mergePullRequest.mockResolvedValue(undefined);
});

afterAll(async () => {
  const { reconcileQueue } = await import("./reconcile-queue.js");
  await reconcileQueue.close();
  const { prWatcherQueue } = await import("../workers/pr-watcher-worker.js");
  await prWatcherQueue.close();
  await getRedisClient().quit();
});

async function candidate() {
  const repo = await insertRepo({ reviewEnabled: true, reviewTrigger: "on_ci_pass" });
  pr.url = `${repo.repoUrl}/pull/42`;
  const task = await insertTask({
    repoUrl: repo.repoUrl,
    state: "pr_opened",
    taskType: "coding",
    prUrl: pr.url,
    prNumber: pr.number,
    prChecksStatus: "passing",
  });
  return { task, repo };
}

async function addReview(repoUrl: string, overrides: Record<string, unknown> = {}) {
  const [row] = await db
    .insert(prReviews)
    .values({
      prUrl: pr.url,
      prNumber: 42,
      repoOwner: "it-org",
      repoName: "merge",
      repoUrl,
      headSha: "head-a",
      state: "submitted",
      ...overrides,
    })
    .returning();
  return row;
}

describe("review coverage against pr_reviews", () => {
  it("a covering review for the current head covers the PR even with a newer stale row", async () => {
    const { repo } = await candidate();
    await db.insert(prReviews).values({
      prUrl: pr.url,
      prNumber: 42,
      repoOwner: "it-org",
      repoName: "merge",
      repoUrl: repo.repoUrl,
      headSha: "head-a",
      state: "submitted",
      updatedAt: new Date(Date.now() - 10_000),
    });
    await db.insert(prReviews).values({
      prUrl: pr.url,
      prNumber: 42,
      repoOwner: "it-org",
      repoName: "merge",
      repoUrl: repo.repoUrl,
      headSha: "head-a",
      state: "stale",
      updatedAt: new Date(),
    });
    expect(await loadReviewCoversPr(pr.url, "head-a")).toBe(true);
  });

  it("a submitted review for an old head does not cover the current head", async () => {
    const { repo } = await candidate();
    await addReview(repo.repoUrl, { headSha: "head-old", state: "submitted" });
    expect(await loadReviewCoversPr(pr.url, "head-a")).toBe(false);
  });

  it("a submitted review for the current head covers it", async () => {
    const { repo } = await candidate();
    await addReview(repo.repoUrl, { headSha: "head-a", state: "submitted" });
    expect(await loadReviewCoversPr(pr.url, "head-a")).toBe(true);
  });

  it("a live review for the current head covers it", async () => {
    const { repo } = await candidate();
    await addReview(repo.repoUrl, { headSha: "head-a", state: "reviewing" });
    expect(await loadReviewCoversPr(pr.url, "head-a")).toBe(true);
  });

  it.each(["stale", "failed", "cancelled"] as const)(
    "a %s review for the current head does not cover it",
    async (state) => {
      const { repo } = await candidate();
      await addReview(repo.repoUrl, { headSha: "head-a", state });
      expect(await loadReviewCoversPr(pr.url, "head-a")).toBe(false);
    },
  );

  it("the snapshot ties coverage to the PR head and suppresses catch-up for the reviewed head", async () => {
    const { task, repo } = await candidate();
    await addReview(repo.repoUrl, { headSha: "head-a", state: "submitted" });
    const covered = await buildWorldSnapshot({ kind: "repo", id: task.id });
    expect(covered?.settings.hasReviewForPr).toBe(true);
    expect(reconcileRepo(covered!).kind).not.toBe("launchReview");

    pr.headSha = "head-b";
    const newHead = await buildWorldSnapshot({ kind: "repo", id: task.id });
    expect(newHead?.settings.hasReviewForPr).toBe(false);
    expect(reconcileRepo(newHead!).kind).toBe("launchReview");
  });

  it("a missing head does not match a stored review head", async () => {
    const { repo } = await candidate();
    await addReview(repo.repoUrl, { headSha: "head-a", state: "submitted" });
    expect(await loadReviewCoversPr(pr.url, null)).toBe(false);
  });
});

describe("review coverage read failures are fail-closed", () => {
  const failing = {
    select: () => {
      throw new Error("db connection lost");
    },
  };

  it("loadReviewCoversPr treats a failed read as covered", async () => {
    expect(
      await loadReviewCoversPr(
        pr.url,
        "head-a",
        failing as unknown as Parameters<typeof loadReviewCoversPr>[2],
      ),
    ).toBe(true);
  });

  it("loadActiveReviewSubtask treats a failed read as active", async () => {
    expect(
      await loadActiveReviewSubtask(
        "task-1",
        failing as unknown as Parameters<typeof loadActiveReviewSubtask>[1],
      ),
    ).toBe(true);
  });
});
