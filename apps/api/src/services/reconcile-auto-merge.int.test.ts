import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { parseRepoUrl, reconcileRepo, type CICheck, type PullRequest } from "@optio/shared";
import { db } from "../db/client.js";
import { repos, tasks } from "../db/schema.js";
import { logger } from "../logger.js";
import { GitHubApiError, GitHubPlatform } from "./git-platform/github.js";
import { onSubtaskComplete } from "./subtask-service.js";
import { listLogs } from "./run-log-service.js";
import { insertRepo, insertTask } from "../test-utils/integration/fixtures.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { executeAction } from "./reconcile-executor.js";
import { getRedisClient } from "./event-bus.js";
import { reconcileQueue } from "./reconcile-queue.js";

// Only the external git host is mocked. Snapshots, decisions, execution,
// state transitions, retry jobs and the shared grace period use real DB/Redis.
const git = vi.hoisted(() => ({
  getPullRequest: vi.fn(),
  getCIChecks: vi.fn(),
  getReviews: vi.fn(),
  canApprove: vi.fn(),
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
  vi.resetAllMocks();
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
  checks = [];
  git.getPullRequest.mockImplementation(async () => ({ ...pr }));
  git.getCIChecks.mockImplementation(async () => checks);
  git.getReviews.mockResolvedValue([]);
  git.canApprove.mockResolvedValue(true);
  git.mergePullRequest.mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await reconcileQueue.close();
  const { prWatcherQueue } = await import("../workers/pr-watcher-worker.js");
  await prWatcherQueue.close();
  await getRedisClient().quit();
});

async function candidate() {
  const repo = await insertRepo({ autoMerge: true, reviewEnabled: false });
  pr.url = `${repo.repoUrl}/pull/42`;
  return insertTask({
    repoUrl: repo.repoUrl,
    state: "pr_opened",
    prUrl: pr.url,
    prChecksStatus: "none",
  });
}

async function pass(taskId: string) {
  const snapshot = await buildWorldSnapshot({ kind: "repo", id: taskId });
  if (!snapshot) throw new Error("missing task");
  const action = reconcileRepo(snapshot);
  const outcome = await executeAction(action, snapshot);
  return { snapshot, action, outcome };
}

describe("automatic merge safety without changing no-CI policy", () => {
  it("waits on empty checks, then merges the same head without requiring new settings", async () => {
    const task = await candidate();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    expect((await pass(task.id)).outcome.reason).toBe("auto_merge_waiting_for_checks");
    expect(git.mergePullRequest).not.toHaveBeenCalled();
    const retry = (await reconcileQueue.getJobs(["delayed"])).find(
      (j) => j.data.ref.id === task.id,
    );
    expect(retry?.data.reason).toBe("auto_merge_waiting_for_checks");

    // A fresh snapshot/execution reads the same Redis observation, as a
    // different API replica or a restarted process would.
    now += 59_999;
    expect((await pass(task.id)).outcome.reason).toBe("auto_merge_waiting_for_checks");
    now += 1;
    expect((await pass(task.id)).outcome.reason).toBe("auto_merged");
    expect(git.mergePullRequest).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      42,
      "squash",
      "head-a",
    );
    const [row] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(row.state).toBe("completed");
    expect(row.prState).toBe("merged");
  });

  it("waits for checks registered during the grace period and merges once they pass", async () => {
    const task = await candidate();
    expect((await pass(task.id)).outcome.reason).toBe("auto_merge_waiting_for_checks");
    checks = [{ name: "test", status: "queued", conclusion: null }];
    expect((await pass(task.id)).action.kind).not.toBe("autoMergePr");
    expect(git.mergePullRequest).not.toHaveBeenCalled();
    checks = [{ name: "test", status: "completed", conclusion: "success" }];
    expect((await pass(task.id)).outcome.reason).toBe("auto_merged");
  });

  it("a new head gets its own grace period even after the old one expires", async () => {
    const task = await candidate();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await pass(task.id);
    now += 60_000;
    pr.headSha = "head-b";
    expect((await pass(task.id)).outcome.reason).toBe("auto_merge_waiting_for_checks");
    expect(git.mergePullRequest).not.toHaveBeenCalled();
    now += 60_000;
    expect((await pass(task.id)).outcome.reason).toBe("auto_merged");
    expect(git.mergePullRequest).toHaveBeenCalledWith(expect.anything(), 42, "squash", "head-b");
  });

  it("records a failed CI read and defers instead of treating it as no CI", async () => {
    const task = await candidate();
    git.getCIChecks.mockRejectedValue(new Error("CI API unavailable"));
    const { snapshot, action } = await pass(task.id);
    expect(snapshot.readErrors).toContainEqual({
      source: "pr",
      message: "Error: CI API unavailable",
    });
    expect(action.kind).toBe("deferWithBackoff");
    expect(git.mergePullRequest).not.toHaveBeenCalled();
    const [row] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(row.state).toBe("pr_opened");
    expect(row.reconcileBackoffUntil).not.toBeNull();
  });

  it("reports a refused Actions fallback once per deferral without exposing the response", async () => {
    const task = await candidate();
    const github = new GitHubPlatform("dummy");
    git.getCIChecks.mockImplementation(github.getCIChecks.bind(github));
    // Use the real Checks → Actions fallback and the platform's actual HTTP error.
    const http = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json(
          { message: "Resource not accessible by personal access token. private-response" },
          { status: 403 },
        ),
      );
    const warn = vi.spyOn(logger, "warn");
    const { snapshot, action } = await pass(task.id);
    expect(http.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      `/repos${new URL(task.repoUrl).pathname}/commits/head-a/check-runs`,
      `/repos${new URL(task.repoUrl).pathname}/actions/runs`,
    ]);
    if (action.kind !== "deferWithBackoff") throw new Error("expected PR read deferral");

    // A stale worker and a new poll within the cooldown must not add more lines.
    expect((await executeAction(action, snapshot)).status).toBe("stale");
    expect((await pass(task.id)).action.reason).toBe("reconcile_backoff_active");
    const lines = await listLogs({ taskId: task.id });
    expect(lines).toHaveLength(1);
    expect(lines[0].content).toContain("GitHub");
    expect(lines[0].content).toContain("403");
    expect(lines[0].content).toContain("Actions");
    expect(lines[0].content).toContain(new Date(action.untilMs).toISOString());
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ runId: task.id, message: expect.stringContaining("403") }),
      "reconcile.pr_read_failed",
    );
    expect(
      warn.mock.calls.filter(([, label]) => label === "reconcile.pr_read_failed"),
    ).toHaveLength(1);
    expect(JSON.stringify([lines, warn.mock.calls])).not.toContain("private-response");
    expect(git.mergePullRequest).not.toHaveBeenCalled();

    // Another denial after backoff generates a new warning with the new retry time.
    await db
      .update(tasks)
      .set({ reconcileBackoffUntil: new Date(0) })
      .where(eq(tasks.id, task.id));
    const second = await pass(task.id);
    if (second.action.kind !== "deferWithBackoff") throw new Error("expected a second deferral");
    const repeated = await listLogs({ taskId: task.id });
    expect(repeated).toHaveLength(2);
    expect(repeated[1].content).toContain(new Date(second.action.untilMs).toISOString());

    // Once access is restored, normal polling resumes without leaving a task error.
    await db
      .update(tasks)
      .set({ reconcileBackoffUntil: new Date(0) })
      .where(eq(tasks.id, task.id));
    git.getCIChecks.mockResolvedValue([{ name: "build", status: "in_progress", conclusion: null }]);
    await pass(task.id);
    const [row] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(row).toMatchObject({
      state: "pr_opened",
      errorMessage: null,
      prChecksStatus: "pending",
    });
    expect(await listLogs({ taskId: task.id })).toHaveLength(2);
  });

  it("distinguishes a rate-limited 403 from a permission problem", async () => {
    const task = await candidate();
    git.getCIChecks.mockRejectedValue(
      new GitHubApiError(403, "private-response", { rateLimitRemaining: 0 }),
    );
    await pass(task.id);
    const [line] = await listLogs({ taskId: task.id });
    expect(line.content).toContain("rate limit");
    expect(line.content).not.toMatch(/Actions|private-response/);
  });

  it("still completes an already merged PR when CI is unavailable", async () => {
    const task = await candidate();
    pr.merged = true;
    pr.state = "closed";
    git.getCIChecks.mockRejectedValue(new Error("CI API unavailable"));
    const { action } = await pass(task.id);
    expect(action).toMatchObject({ kind: "transition", to: "completed" });
    expect(git.getCIChecks).toHaveBeenCalledOnce();
    expect(git.mergePullRequest).not.toHaveBeenCalled();
  });
});

describe("automatic merge with review requirements", () => {
  const approval = {
    author: "alice",
    authorId: "1",
    state: "APPROVED",
    body: "OK",
    commitId: "head-a",
  };
  async function reviewCandidate(reviewEnabled = true) {
    checks = [{ name: "test", status: "completed", conclusion: "success" }];
    const repo = await insertRepo({ autoMerge: true, reviewEnabled, reviewTrigger: "manual" });
    pr.url = `${repo.repoUrl}/pull/42`;
    const task = await insertTask({
      repoUrl: repo.repoUrl,
      state: "pr_opened",
      prUrl: pr.url,
      prChecksStatus: "passing",
    });
    return { task, repo };
  }

  it("a completed blocking review only wakes the reconciler, even on a repo that auto-merges", async () => {
    const { task } = await reviewCandidate(false);
    const child = await insertTask({
      repoUrl: task.repoUrl,
      parentTaskId: task.id,
      taskType: "review",
      blocksParent: true,
      state: "completed",
    });
    checks = [{ name: "test", status: "completed", conclusion: "failure" }];
    await onSubtaskComplete(child.id);
    expect(git.mergePullRequest).not.toHaveBeenCalled();
    const [row] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(row.state).toBe("pr_opened");
    checks = [{ name: "test", status: "completed", conclusion: "success" }];
    await pass(task.id);
    expect(git.mergePullRequest).not.toHaveBeenCalled();
  });

  it.each(
    [
      [],
      [{ ...approval, state: "COMMENTED" }],
      [{ ...approval, commitId: "old" }],
      [{ ...approval, commitId: undefined }],
      [approval, { ...approval, state: "DISMISSED" }],
      [approval, { ...approval, author: "bob", authorId: "2", state: "CHANGES_REQUESTED" }],
    ].map((reviews) => ({ reviews })),
  )("requires explicit current approval for $reviews", async ({ reviews }) => {
    const { task } = await reviewCandidate();
    git.getReviews.mockResolvedValue(reviews);
    await pass(task.id);
    expect(git.mergePullRequest).not.toHaveBeenCalled();
  });

  it("honours per-work review requirements, then merges exactly the approved SHA", async () => {
    const { task } = await reviewCandidate(false);
    await db
      .update(tasks)
      .set({ settings: { review: { enabled: true } } })
      .where(eq(tasks.id, task.id));
    await pass(task.id);
    expect(git.mergePullRequest).not.toHaveBeenCalled();
    expect(await db.select().from(tasks).where(eq(tasks.parentTaskId, task.id))).toHaveLength(0);
    git.getReviews.mockResolvedValue([approval]);
    await pass(task.id);
    expect(git.mergePullRequest).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      42,
      "squash",
      "head-a",
    );
    expect(await db.select().from(tasks).where(eq(tasks.parentTaskId, task.id))).toHaveLength(0);
  });

  it("applies the registered review policy to a .git URL with task auto-merge enabled", async () => {
    const { task, repo } = await reviewCandidate();
    await db
      .update(tasks)
      .set({ repoUrl: repo.repoUrl + ".git", autoMerge: true })
      .where(eq(tasks.id, task.id));
    const { snapshot } = await pass(task.id);
    expect(snapshot.settings.reviewEnabled).toBe(true);
    expect(git.mergePullRequest).not.toHaveBeenCalled();
  });

  it("rechecks the approval after the decision", async () => {
    const { task } = await reviewCandidate();
    git.getReviews
      .mockResolvedValueOnce([approval])
      .mockResolvedValue([{ ...approval, state: "COMMENTED" }]);
    const { action } = await pass(task.id);
    expect(action.kind).toBe("autoMergePr");
    expect(git.mergePullRequest).not.toHaveBeenCalled();
  });

  it("respects a stricter repo policy introduced between decision and write", async () => {
    const { task, repo } = await reviewCandidate(false);
    const snapshot = (await buildWorldSnapshot({ kind: "repo", id: task.id }))!;
    const action = reconcileRepo(snapshot);
    expect(action.kind).toBe("autoMergePr");
    await db.update(repos).set({ reviewEnabled: true }).where(eq(repos.id, repo.id));
    await executeAction(action, snapshot);
    expect(git.mergePullRequest).not.toHaveBeenCalled();
  });
});
