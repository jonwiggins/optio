/**
 * The level-triggered on_ci_pass catch-up must launch once per green CI
 * episode. Without a durable marker a completed review subtask left the
 * coverage gap open: every reconcile pass launched another review (823 runs
 * and hundreds of duplicate PR comments on helm-iot#1537).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { reconcileRepo, type CICheck, type PullRequest } from "@optio/shared";
import { db } from "../db/client.js";
import { tasks } from "../db/schema.js";
import { insertRepo, insertTask } from "../test-utils/integration/fixtures.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { executeAction } from "./reconcile-executor.js";
import { getRedisClient } from "./event-bus.js";

const launch = vi.hoisted(() => vi.fn());
vi.mock("./review-service.js", () => ({
  launchReview: (...args: unknown[]) => launch(...args),
}));

const git = vi.hoisted(() => ({
  getPullRequest: vi.fn(),
  getCIChecks: vi.fn(),
  getReviews: vi.fn(),
  mergePullRequest: vi.fn(),
}));
vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: async () => ({
    platform: { type: "github", ...git },
    ri: {
      platform: "github",
      host: "github.com",
      owner: "it-org",
      repo: "merge",
      apiBaseUrl: "https://api.github.com",
    },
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
  launch.mockResolvedValue("review-id");
});

afterAll(async () => {
  const { reconcileQueue } = await import("./reconcile-queue.js");
  await reconcileQueue.close();
  const { prWatcherQueue } = await import("../workers/pr-watcher-worker.js");
  await prWatcherQueue.close();
  await getRedisClient().quit();
});

async function candidate(metadata: Record<string, unknown> = {}) {
  const repo = await insertRepo({ reviewEnabled: true, reviewTrigger: "on_ci_pass" });
  return insertTask({
    repoUrl: repo.repoUrl,
    state: "pr_opened",
    taskType: "coding",
    prUrl: pr.url,
    prNumber: pr.number,
    prChecksStatus: "passing",
    metadata,
  });
}

async function pass(taskId: string) {
  const snapshot = await buildWorldSnapshot({ kind: "repo", id: taskId });
  if (!snapshot) throw new Error("missing task");
  return { snapshot, action: reconcileRepo(snapshot) };
}

async function marker(taskId: string) {
  const [row] = await db.select({ metadata: tasks.metadata }).from(tasks).where(eq(tasks.id, taskId));
  return (row.metadata as Record<string, unknown> | null)?.ciPassReviewed;
}

describe("on_ci_pass catch-up episode marker", () => {
  it("snapshot reads the marker from the parent's metadata", async () => {
    const task = await candidate();
    await db
      .update(tasks)
      .set({ metadata: { ciPassReviewed: true } })
      .where(eq(tasks.id, task.id));
    const { snapshot } = await pass(task.id);
    expect(snapshot.settings.reviewCatchupDone).toBe(true);
  });

  it("a catch-up launch marks the episode on the parent row", async () => {
    const task = await candidate();
    const { snapshot, action } = await pass(task.id);
    expect(action.kind).toBe("launchReview");
    await executeAction(action, snapshot);
    expect(launch).toHaveBeenCalledWith(task.id);
    expect(await marker(task.id)).toBe(true);
  });

  it("a completed review subtask never triggers a second launch in the same episode", async () => {
    const task = await candidate();
    const first = await pass(task.id);
    await executeAction(first.action, first.snapshot);
    await insertTask({
      parentTaskId: task.id,
      taskType: "review",
      state: "completed",
      title: "review",
      prompt: "review",
      repoUrl: task.repoUrl,
    });
    const second = await pass(task.id);
    expect(second.action.kind).not.toBe("launchReview");
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("a resume after review changes clears the marker for the next head", async () => {
    const task = await candidate({ ciPassReviewed: true });
    const { snapshot } = await pass(task.id);
    const outcome = await executeAction(
      {
        kind: "resumeAgent",
        resumeReason: "review",
        reason: "review_changes_requested_auto_resume",
      } as Parameters<typeof executeAction>[0],
      snapshot,
    );
    expect(outcome.status).toBe("applied");
    expect(await marker(task.id)).toBe(false);
  });

  it("a CI failure clears the marker so a later green episode can catch up", async () => {
    const task = await candidate({ ciPassReviewed: true });
    checks = [{ name: "test", status: "completed", conclusion: "failure" }];
    const { snapshot, action } = await pass(task.id);
    expect(action.kind).toBe("transition");
    await executeAction(action, snapshot);
    expect(await marker(task.id)).toBe(false);
  });
});
