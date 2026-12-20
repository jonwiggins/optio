/**
 * The level-triggered on_ci_pass catch-up must launch once per green CI
 * episode. Without a durable marker a completed review subtask left the
 * coverage gap open: every reconcile pass launched another review (823 runs
 * and hundreds of duplicate PR comments on helm-iot#1537).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { parseRepoUrl, reconcileRepo, type CICheck, type PullRequest } from "@optio/shared";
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
  launch.mockResolvedValue("review-id");
});

afterAll(async () => {
  const { reconcileQueue } = await import("./reconcile-queue.js");
  await reconcileQueue.close();
  const { prWatcherQueue } = await import("../workers/pr-watcher-worker.js");
  await prWatcherQueue.close();
  await getRedisClient().quit();
});

async function candidate(
  metadata: Record<string, unknown> | null = {},
  overrides: {
    autoResume?: boolean;
    reviewEnabled?: boolean;
    reviewTrigger?: string;
    state?: "pr_opened" | "needs_attention" | "failed" | "cancelled";
    controlIntent?: "resume" | "restart" | null;
    prChecksStatus?: "passing" | "pending" | "failing" | null;
    settings?: { review?: { enabled: boolean; trigger?: "on_pr" | "on_ci_pass" } };
  } = {},
) {
  const repo = await insertRepo({
    reviewEnabled: overrides.reviewEnabled ?? true,
    reviewTrigger: overrides.reviewTrigger ?? "on_ci_pass",
    autoResume: overrides.autoResume ?? false,
  });
  pr.url = `${repo.repoUrl}/pull/42`;
  return insertTask({
    repoUrl: repo.repoUrl,
    state: overrides.state ?? "pr_opened",
    taskType: "coding",
    prUrl: pr.url,
    prNumber: pr.number,
    prChecksStatus: overrides.prChecksStatus !== undefined ? overrides.prChecksStatus : "passing",
    controlIntent: overrides.controlIntent ?? null,
    settings: overrides.settings,
    metadata,
  });
}

async function metadataOf(taskId: string) {
  const [row] = await db
    .select({ metadata: tasks.metadata })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  return row.metadata ?? {};
}

async function pass(taskId: string) {
  const snapshot = await buildWorldSnapshot({ kind: "repo", id: taskId });
  if (!snapshot) throw new Error("missing task");
  return { snapshot, action: reconcileRepo(snapshot) };
}

async function marker(taskId: string) {
  const [row] = await db
    .select({ metadata: tasks.metadata })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  return row.metadata?.ciPassReviewed;
}

async function markerHead(taskId: string) {
  const [row] = await db
    .select({ metadata: tasks.metadata })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  return row.metadata?.ciPassReviewedHead;
}

describe("on_ci_pass catch-up episode marker", () => {
  it("snapshot reads the marker from the parent's metadata", async () => {
    const task = await candidate({ ciPassReviewed: true });
    const { snapshot } = await pass(task.id);
    expect(snapshot.settings.reviewCatchupDone).toBe(true);
  });

  it("per-work review enabled does not turn a manual repo trigger into catch-up", async () => {
    const task = await candidate(
      {},
      { reviewTrigger: "manual", reviewEnabled: false, settings: { review: { enabled: true } } },
    );
    const { snapshot, action } = await pass(task.id);
    expect(snapshot.settings.reviewEnabled).toBe(true);
    expect(snapshot.settings.reviewTrigger).toBeNull();
    expect(action.kind).not.toBe("launchReview");
    expect(launch).not.toHaveBeenCalled();
  });

  it("a catch-up launch marks the episode on the parent row", async () => {
    const task = await candidate();
    const { snapshot, action } = await pass(task.id);
    expect(action.kind).toBe("launchReview");
    const outcome = await executeAction(action, snapshot);
    expect(outcome.status).toBe("applied");
    expect(launch).toHaveBeenCalledWith(task.id);
    expect(await marker(task.id)).toBe(true);
    expect(await markerHead(task.id)).toBe("head-a");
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
    const task = await candidate(
      { ciPassReviewed: true, ciPassReviewedHead: "head-a" },
      { autoResume: true },
    );
    git.getReviews.mockResolvedValue([
      { author: "alice", state: "CHANGES_REQUESTED", body: "Please fix" },
    ]);
    const { snapshot, action } = await pass(task.id);
    expect(action).toMatchObject({
      kind: "resumeAgent",
      resumeReason: "review",
      reason: "review_changes_auto_resume",
    });
    const outcome = await executeAction(action, snapshot);
    expect(outcome.status).toBe("applied");
    expect(await marker(task.id)).toBe(false);
  });

  it("a CI failure clears the marker so a later green episode can catch up", async () => {
    const task = await candidate({ ciPassReviewed: true, ciPassReviewedHead: "head-a" });
    checks = [{ name: "test", status: "completed", conclusion: "failure" }];
    const { snapshot, action } = await pass(task.id);
    expect(action.kind).toBe("transition");
    await executeAction(action, snapshot);
    expect(await marker(task.id)).toBe(false);
  });

  it("a new head gets a fresh catch-up even while checks stay passing", async () => {
    const task = await candidate({ ciPassReviewed: true, ciPassReviewedHead: "head-a" });
    pr.headSha = "head-b";
    const { snapshot, action } = await pass(task.id);
    expect(action).toMatchObject({ kind: "launchReview", reason: "ci_passing_no_review_catchup" });
    const outcome = await executeAction(action, snapshot);
    expect(outcome.status).toBe("applied");
    expect(await marker(task.id)).toBe(true);
    expect(await markerHead(task.id)).toBe("head-b");
    expect(launch).toHaveBeenCalledWith(task.id);
  });

  it("an on_ci_pass edge launch also writes the head-bound marker", async () => {
    const task = await candidate({}, { prChecksStatus: "pending" });
    const { snapshot, action } = await pass(task.id);
    expect(action).toMatchObject({ kind: "launchReview", reason: "ci_passing_launch_review" });
    await executeAction(action, snapshot);
    expect(await marker(task.id)).toBe(true);
    expect(await markerHead(task.id)).toBe("head-a");
  });

  it("an on_pr launch also writes the head-bound marker", async () => {
    const task = await candidate({}, { reviewTrigger: "on_pr", prChecksStatus: null });
    const { snapshot, action } = await pass(task.id);
    expect(action).toMatchObject({ kind: "launchReview", reason: "on_pr_launch_review" });
    await executeAction(action, snapshot);
    expect(await marker(task.id)).toBe(true);
    expect(await markerHead(task.id)).toBe("head-a");
  });

  it("launch merges the marker into existing metadata, including null metadata", async () => {
    const task = await candidate({ note: "keep", count: 2, nested: { a: true } });
    const first = await pass(task.id);
    await executeAction(first.action, first.snapshot);
    expect(await metadataOf(task.id)).toMatchObject({
      note: "keep",
      count: 2,
      nested: { a: true },
      ciPassReviewed: true,
      ciPassReviewedHead: "head-a",
    });

    const empty = await candidate(null);
    const second = await pass(empty.id);
    await executeAction(second.action, second.snapshot);
    expect(await metadataOf(empty.id)).toMatchObject({
      ciPassReviewed: true,
      ciPassReviewedHead: "head-a",
    });
  });

  it("CI failure reset keeps other metadata keys", async () => {
    const task = await candidate({
      note: "keep",
      ciPassReviewed: true,
      ciPassReviewedHead: "head-a",
    });
    checks = [{ name: "test", status: "completed", conclusion: "failure" }];
    const { snapshot, action } = await pass(task.id);
    expect(action.kind).toBe("transition");
    await executeAction(action, snapshot);
    expect(await metadataOf(task.id)).toMatchObject({
      note: "keep",
      ciPassReviewed: false,
    });
  });

  it("controlIntent resume clears the marker and keeps other metadata keys", async () => {
    const task = await candidate(
      { note: "keep", ciPassReviewed: true, ciPassReviewedHead: "head-a" },
      { state: "needs_attention", controlIntent: "resume" },
    );
    const { snapshot, action } = await pass(task.id);
    expect(action).toMatchObject({ kind: "transition", trigger: "user_resume" });
    const outcome = await executeAction(action, snapshot);
    expect(outcome.status).toBe("applied");
    expect(await metadataOf(task.id)).toMatchObject({ note: "keep", ciPassReviewed: false });
  });

  it("controlIntent restart clears the marker", async () => {
    const task = await candidate(
      { ciPassReviewed: true, ciPassReviewedHead: "head-a" },
      { state: "failed", controlIntent: "restart" },
    );
    const { snapshot, action } = await pass(task.id);
    expect(action).toMatchObject({ kind: "transition", trigger: "force_restart" });
    const outcome = await executeAction(action, snapshot);
    expect(outcome.status).toBe("applied");
    expect(await marker(task.id)).toBe(false);
  });

  it("a merge-conflict transition does not clear the marker", async () => {
    const task = await candidate({ ciPassReviewed: true, ciPassReviewedHead: "head-a" });
    pr.mergeable = false;
    const { snapshot, action } = await pass(task.id);
    expect(action).toMatchObject({
      kind: "transition",
      trigger: "merge_conflicts",
      statusPatch: { prChecksStatus: "failing" },
    });
    const outcome = await executeAction(action, snapshot);
    expect(outcome.status).toBe("applied");
    expect(await marker(task.id)).toBe(true);
    expect(await markerHead(task.id)).toBe("head-a");
  });

  it("a stale resume does not clear the marker", async () => {
    const task = await candidate(
      { ciPassReviewed: true, ciPassReviewedHead: "head-a" },
      { autoResume: true },
    );
    git.getReviews.mockResolvedValue([
      { author: "alice", state: "CHANGES_REQUESTED", body: "Please fix" },
    ]);
    const { snapshot, action } = await pass(task.id);
    expect(action.kind).toBe("resumeAgent");
    await db
      .update(tasks)
      .set({ updatedAt: new Date(Date.now() + 10_000) })
      .where(eq(tasks.id, task.id));
    const outcome = await executeAction(action, snapshot);
    expect(outcome.status).toBe("stale");
    expect(await marker(task.id)).toBe(true);
    expect(await markerHead(task.id)).toBe("head-a");
  });

  it("a failed resume transition does not clear the marker", async () => {
    const task = await candidate(
      { ciPassReviewed: true, ciPassReviewedHead: "head-a" },
      { state: "cancelled" },
    );
    const snapshot = await buildWorldSnapshot({ kind: "repo", id: task.id });
    if (!snapshot) throw new Error("missing task");
    const outcome = await executeAction(
      {
        kind: "resumeAgent",
        resumeReason: "review",
        reason: "review_changes_auto_resume",
      },
      snapshot,
    );
    expect(outcome.status).toBe("stale");
    expect(await marker(task.id)).toBe(true);
    expect(await markerHead(task.id)).toBe("head-a");
  });

  it("a legacy completed review subtask without a marker does not duplicate the review", async () => {
    const task = await candidate({});
    await insertTask({
      parentTaskId: task.id,
      taskType: "review",
      blocksParent: true,
      state: "completed",
      title: "review",
      prompt: "review",
      repoUrl: task.repoUrl,
    });
    const { snapshot, action } = await pass(task.id);
    expect(snapshot.settings.reviewCatchupDone).toBe(true);
    expect(action.kind).not.toBe("launchReview");
    expect(launch).not.toHaveBeenCalled();
  });

  it.each(["needs_attention", "failed", "cancelled"] as const)(
    "a %s review subtask does not suppress the catch-up",
    async (state) => {
      const task = await candidate({});
      await insertTask({
        parentTaskId: task.id,
        taskType: "review",
        blocksParent: true,
        state,
        title: "review",
        prompt: "review",
        repoUrl: task.repoUrl,
      });
      const { action } = await pass(task.id);
      expect(action.kind).toBe("launchReview");
    },
  );

  it.each(["pending", "queued", "provisioning", "running"] as const)(
    "an active %s review subtask suppresses the catch-up",
    async (state) => {
      const task = await candidate({});
      await insertTask({
        parentTaskId: task.id,
        taskType: "review",
        blocksParent: true,
        state,
        title: "review",
        prompt: "review",
        repoUrl: task.repoUrl,
      });
      const { snapshot, action } = await pass(task.id);
      expect(snapshot.settings.hasActiveReviewSubtask).toBe(true);
      expect(action.kind).not.toBe("launchReview");
    },
  );

  it("an active non-review child does not count as an active review subtask", async () => {
    const task = await candidate({});
    await insertTask({
      parentTaskId: task.id,
      taskType: "child",
      blocksParent: true,
      state: "running",
      title: "child",
      prompt: "child",
      repoUrl: task.repoUrl,
    });
    const { snapshot, action } = await pass(task.id);
    expect(snapshot.settings.hasActiveReviewSubtask).toBe(false);
    expect(action.kind).toBe("launchReview");
  });

  it("the marker is claimed before launchReview runs", async () => {
    const task = await candidate({});
    const { snapshot, action } = await pass(task.id);
    let metadataDuringLaunch: Record<string, unknown> = {};
    launch.mockImplementation(async () => {
      metadataDuringLaunch = await metadataOf(task.id);
      return "review-id";
    });
    const outcome = await executeAction(action, snapshot);
    expect(outcome.status).toBe("applied");
    expect(metadataDuringLaunch).toMatchObject({
      ciPassReviewed: true,
      ciPassReviewedHead: "head-a",
    });
    expect(metadataDuringLaunch?.ciPassReviewClaimId).toEqual(expect.any(String));
    expect(metadataDuringLaunch?.ciPassReviewLeaseUntil).toEqual(expect.any(String));
    const finished = await metadataOf(task.id);
    expect(finished).toMatchObject({ ciPassReviewed: true, ciPassReviewedHead: "head-a" });
    expect(finished?.ciPassReviewClaimId).toBeUndefined();
    expect(finished?.ciPassReviewLeaseUntil).toBeUndefined();
  });

  it("a claim whose launch never completed is recovered after the lease expires", async () => {
    const task = await candidate({});
    const first = await pass(task.id);
    let releaseLaunch = () => {};
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve;
    });
    let launchEntered = () => {};
    const entered = new Promise<void>((resolve) => {
      launchEntered = resolve;
    });
    launch.mockImplementation(async () => {
      launchEntered();
      await launchGate;
      return "review-id";
    });
    const stalledRun = executeAction(first.action, first.snapshot);
    await entered;

    const claimed = await metadataOf(task.id);
    expect(claimed).toMatchObject({ ciPassReviewed: true, ciPassReviewedHead: "head-a" });
    expect(claimed?.ciPassReviewClaimId).toEqual(expect.any(String));
    expect(claimed?.ciPassReviewLeaseUntil).toEqual(expect.any(String));

    const whileActive = await pass(task.id);
    expect(whileActive.snapshot.settings.reviewCatchupDone).toBe(true);
    expect(whileActive.action.kind).not.toBe("launchReview");

    const expiredLease = new Date(Date.now() - 1_000).toISOString();
    await db
      .update(tasks)
      .set({
        metadata: sql`jsonb_set(COALESCE(${tasks.metadata}, '{}'::jsonb), '{ciPassReviewLeaseUntil}', to_jsonb(${expiredLease}::text))`,
      })
      .where(eq(tasks.id, task.id));

    const recovered = await pass(task.id);
    expect(recovered.snapshot.settings.reviewCatchupDone).toBe(false);
    expect(recovered.action).toMatchObject({
      kind: "launchReview",
      reason: "ci_passing_no_review_catchup",
    });
    launch.mockImplementation(async () => "review-id");
    const outcome = await executeAction(recovered.action, recovered.snapshot);
    expect(outcome.status).toBe("applied");
    expect(launch).toHaveBeenCalledTimes(2);

    const finished = await metadataOf(task.id);
    expect(finished).toMatchObject({ ciPassReviewed: true, ciPassReviewedHead: "head-a" });
    expect(finished?.ciPassReviewClaimId).toBeUndefined();
    expect(finished?.ciPassReviewLeaseUntil).toBeUndefined();

    releaseLaunch();
    const stalledOutcome = await stalledRun;
    expect(stalledOutcome.status).toBe("applied");
    expect(launch).toHaveBeenCalledTimes(2);
    const afterStaleCompletion = await metadataOf(task.id);
    expect(afterStaleCompletion).toMatchObject({
      ciPassReviewed: true,
      ciPassReviewedHead: "head-a",
    });
    expect(afterStaleCompletion?.ciPassReviewClaimId).toBeUndefined();
    expect(afterStaleCompletion?.ciPassReviewLeaseUntil).toBeUndefined();
  });

  it("an expired claim with a completed review subtask does not duplicate the review", async () => {
    const task = await candidate({
      ciPassReviewed: true,
      ciPassReviewedHead: "head-a",
      ciPassReviewLeaseUntil: new Date(Date.now() - 60_000).toISOString(),
      ciPassReviewClaimId: "stale-claim",
    });
    await insertTask({
      parentTaskId: task.id,
      taskType: "review",
      blocksParent: true,
      state: "completed",
      title: "review",
      prompt: "review",
      repoUrl: task.repoUrl,
    });
    const { snapshot, action } = await pass(task.id);
    expect(snapshot.settings.reviewCatchupDone).toBe(true);
    expect(action.kind).not.toBe("launchReview");
    expect(launch).not.toHaveBeenCalled();
  });

  it("two concurrent passes launch one review", async () => {
    const task = await candidate({});
    const first = await pass(task.id);
    const second = await pass(task.id);
    let metadataDuringLaunch: Record<string, unknown> = {};
    launch.mockImplementation(async () => {
      metadataDuringLaunch = await metadataOf(task.id);
      await new Promise((resolve) => setTimeout(resolve, 100));
      return "review-id";
    });
    const outcomes = await Promise.all([
      executeAction(first.action, first.snapshot),
      executeAction(second.action, second.snapshot),
    ]);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(outcomes.map((o) => o.status).sort()).toEqual(["applied", "skipped"]);
    expect(metadataDuringLaunch?.ciPassReviewClaimId).toEqual(expect.any(String));
    expect(metadataDuringLaunch?.ciPassReviewLeaseUntil).toEqual(expect.any(String));
    expect(await marker(task.id)).toBe(true);
    expect(await markerHead(task.id)).toBe("head-a");
    const finished = await metadataOf(task.id);
    expect(finished?.ciPassReviewClaimId).toBeUndefined();
    expect(finished?.ciPassReviewLeaseUntil).toBeUndefined();
  });

  it("a failed launch rolls the marker back so a later pass retries", async () => {
    const task = await candidate({});
    launch.mockRejectedValueOnce(new Error("review service down"));
    const first = await pass(task.id);
    const failed = await executeAction(first.action, first.snapshot);
    expect(failed.status).toBe("error");
    expect(await marker(task.id)).toBe(false);
    const retry = await pass(task.id);
    expect(retry.action.kind).toBe("launchReview");
    const outcome = await executeAction(retry.action, retry.snapshot);
    expect(outcome.status).toBe("applied");
    expect(await marker(task.id)).toBe(true);
  });
});
