/**
 * The PR watcher and the reconciler together, in the order production runs
 * them: a watcher poll (`pollPrs`, the tick's body) refreshes the task row
 * and enqueues a reconcile job, and the real reconcile worker takes that job
 * off the queue, builds its snapshot from the row the watcher left, decides
 * and executes.
 *
 * The decision function is edge-triggered on the row's `prChecksStatus`
 * ("CI just started failing"), so what the watcher writes before the
 * reconciler reads decides whether the edge exists at all (#812): unit tests
 * of `reconcileRepo` hand it a snapshot whose previous value differs, which
 * is exactly what a watcher that wrote the new value first destroys.
 *
 * Only the git host is mocked. The database, Redis, both queues, the
 * watcher's poll and the reconcile worker are the real ones.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import type { Worker } from "bullmq";
import { isPrInherited, parseRepoUrl, TaskState } from "@optio/shared";
import type { CICheck, PullRequest } from "@optio/shared";
import { db } from "../db/client.js";
import { taskEvents, tasks } from "../db/schema.js";
import { insertRepo, insertTask } from "../test-utils/integration/fixtures.js";
import { getRedisClient } from "../services/event-bus.js";
import { reconcileQueue } from "../services/reconcile-queue.js";
import * as taskService from "../services/task-service.js";
import { attachTaskPr } from "../services/task-pr-service.js";
import { pollPrs, prWatcherQueue } from "./pr-watcher-worker.js";
import { startReconcileWorker } from "./reconcile-worker.js";
import { taskQueue } from "./task-worker.js";

const git = vi.hoisted(() => ({
  getPullRequest: vi.fn(),
  getCIChecks: vi.fn(),
  getReviews: vi.fn(),
  getInlineComments: vi.fn(),
  mergePullRequest: vi.fn(),
}));
vi.mock("../services/git-token-service.js", () => ({
  getGitPlatformForRepo: async (repoUrl: string) => ({
    platform: { type: "github", ...git },
    ri: parseRepoUrl(repoUrl),
  }),
}));

const PENDING: CICheck[] = [{ name: "test", status: "in_progress", conclusion: null }];
const FAILING: CICheck[] = [{ name: "test", status: "completed", conclusion: "failure" }];
const PASSING: CICheck[] = [{ name: "test", status: "completed", conclusion: "success" }];

let pr: PullRequest;
let checks: CICheck[];
let reconciler: Worker;

beforeAll(() => {
  reconciler = startReconcileWorker();
});

beforeEach(async () => {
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
    url: "https://github.com/it-org/watch/pull/42",
    author: "it",
    assignees: [],
    labels: [],
    createdAt: "",
    updatedAt: "",
  };
  checks = PENDING;
  git.getPullRequest.mockImplementation(async () => ({ ...pr }));
  git.getCIChecks.mockImplementation(async () => checks);
  git.getReviews.mockResolvedValue([]);
  git.getInlineComments.mockResolvedValue([]);
  git.mergePullRequest.mockResolvedValue(undefined);
  // Every test leaves its task out of the watcher's sight (the file shares
  // one database, and a poll walks every task with an open PR).
  await db.update(tasks).set({ state: "cancelled" });
  await reconcileQueue.drain(true);
  await settled();
});

afterAll(async () => {
  await reconciler.close();
  await reconcileQueue.close();
  await prWatcherQueue.close();
  await taskQueue.close();
  await getRedisClient().quit();
});

/** A task whose agent opened a PR, as the task worker leaves it. */
async function taskWithOpenPr(repoSettings: Parameters<typeof insertRepo>[0]) {
  const repo = await insertRepo({ autoMerge: false, reviewEnabled: false, ...repoSettings });
  pr.url = `${repo.repoUrl}/pull/42`;
  return insertTask({ repoUrl: repo.repoUrl, state: "pr_opened", prUrl: pr.url });
}

async function rowOf(taskId: string) {
  const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  return row;
}

/**
 * Every reconcile job the producers enqueued has been worked off. A pass that
 * ends in an error schedules its own retry seconds later, for as long as the
 * error lasts: `retries: "pending"` waits for the due jobs only.
 */
async function settled(opts: { retries?: "pending" } = {}) {
  const states: ("waiting" | "active" | "paused" | "delayed")[] = ["waiting", "active", "paused"];
  if (!opts.retries) states.push("delayed");
  await vi.waitFor(
    async () => {
      const counts = await reconcileQueue.getJobCounts(...states);
      expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(0);
    },
    { timeout: 20_000, interval: 50 },
  );
}

/** One watcher tick, then the reconciler works through what it enqueued. */
async function watcherTick(opts: { retries?: "pending" } = {}) {
  await pollPrs();
  await settled(opts);
}

async function triggersOf(taskId: string) {
  const events = await db
    .select({ trigger: taskEvents.trigger })
    .from(taskEvents)
    .where(eq(taskEvents.taskId, taskId))
    .orderBy(asc(taskEvents.createdAt));
  return events.map((e) => e.trigger);
}

/**
 * The resume jobs on the task queue: the ones carrying a resume prompt. (A
 * queued task also gets the reconciler's plain `process-task` job, as any
 * queued task does; the task worker runs whichever it claims first.)
 */
/**
 * What the task worker does with a resume job before the agent has done
 * anything: claims the task and starts the agent. The kept PR is marked
 * inherited, so the reconciler leaves the task running.
 */
async function workerStartsAgent(taskId: string) {
  await taskService.transitionTask(taskId, TaskState.PROVISIONING, "worker_pickup");
  await taskService.transitionTask(taskId, TaskState.RUNNING, "agent_started");
  await settled();
}

/** What the task worker does when the agent ends a run that has its PR. */
async function workerFinishesWithPr(taskId: string) {
  await taskService.transitionTask(taskId, TaskState.PR_OPENED, "pr_detected");
  await settled();
}

async function reviewSubtasksOf(taskId: string) {
  return db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.parentTaskId, taskId), eq(tasks.taskType, "review")));
}

async function resumeJobsFor(taskId: string) {
  const jobs = await taskQueue.getJobs(["waiting", "delayed", "prioritized"]);
  return jobs.filter((j) => j.data.taskId === taskId && j.data.resumePrompt);
}

describe("a PR whose CI fails, seen by the watcher first", () => {
  it("resumes the agent when the repo auto-resumes", async () => {
    const task = await taskWithOpenPr({ autoResume: true });

    // CI is running: nothing to do but show it.
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({ state: "pr_opened", prChecksStatus: "pending" });

    // CI fails. The watcher's poll is what notices (no other producer wakes
    // the reconciler for a PR that just sits there), then the reconciler runs.
    checks = FAILING;
    await watcherTick();

    expect((await rowOf(task.id)).state).toBe("queued");
    expect(await triggersOf(task.id)).toEqual(["ci_failing", "auto_resume_ci-fix"]);
    const jobs = await resumeJobsFor(task.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data.resumePrompt).toContain("CI checks are failing");
    expect(jobs[0].data.restartFromBranch).toBe(true);
  });

  it("resumes once when the watcher polled several times before the reconciler ran", async () => {
    const task = await taskWithOpenPr({ autoResume: true });
    await watcherTick();

    // A busy reconciler: two watcher ticks go by before it gets to the task.
    await reconciler.pause();
    checks = FAILING;
    await pollPrs();
    await pollPrs();
    reconciler.resume();
    await settled();

    expect((await rowOf(task.id)).state).toBe("queued");
    expect(await triggersOf(task.id)).toEqual(["ci_failing", "auto_resume_ci-fix"]);
    expect(await resumeJobsFor(task.id)).toHaveLength(1);
  });

  it("resumes once per failing head, and again for the next head that fails", async () => {
    const task = await taskWithOpenPr({ autoResume: true });
    await watcherTick();
    checks = FAILING;
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({ state: "queued", prChecksStatus: "failing" });

    // The resumed agent starts. It has pushed nothing yet, so the PR's head
    // is the one that failed, and the watcher keeps ticking while it works.
    await workerStartsAgent(task.id);
    await watcherTick();
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({ state: "running", prChecksStatus: "failing" });
    expect(await triggersOf(task.id)).toEqual([
      "ci_failing",
      "auto_resume_ci-fix",
      "worker_pickup",
      "agent_started",
    ]);
    expect(await resumeJobsFor(task.id)).toHaveLength(1);

    // The agent pushes and finishes its run: the worker moves the task to
    // pr_opened. The new head's CI runs and fails too.
    pr.headSha = "head-b";
    checks = PENDING;
    await workerFinishesWithPr(task.id);
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({ state: "pr_opened", prChecksStatus: "pending" });
    checks = FAILING;
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({ state: "queued", prChecksStatus: "failing" });
    expect((await triggersOf(task.id)).filter((t) => t === "auto_resume_ci-fix")).toHaveLength(2);
    expect(await resumeJobsFor(task.id)).toHaveLength(2);
  });

  it("spends one resume of the allowance on one failure", async () => {
    const task = await taskWithOpenPr({ autoResume: true, maxAutoResumes: 4 });
    await watcherTick();
    checks = FAILING;
    await watcherTick();
    for (let i = 0; i < 4; i++) {
      if ((await rowOf(task.id)).state === "queued") {
        await workerStartsAgent(task.id);
        await workerFinishesWithPr(task.id);
      }
      await watcherTick();
    }
    expect((await rowOf(task.id)).state).toBe("pr_opened");
    expect((await triggersOf(task.id)).filter((t) => t === "auto_resume_ci-fix")).toHaveLength(1);
    expect(await resumeJobsFor(task.id)).toHaveLength(1);
  });

  it("resumes for a failure that was already there at the first poll", async () => {
    const task = await taskWithOpenPr({ autoResume: true });
    checks = FAILING;
    await watcherTick();
    expect((await rowOf(task.id)).state).toBe("queued");
    expect(await resumeJobsFor(task.id)).toHaveLength(1);
  });

  it("asks for a person, once, when the repo does not auto-resume", async () => {
    const task = await taskWithOpenPr({ autoResume: false });
    await watcherTick();
    checks = FAILING;
    await watcherTick();

    expect(await rowOf(task.id)).toMatchObject({
      state: "needs_attention",
      prChecksStatus: "failing",
    });
    expect(await triggersOf(task.id)).toEqual(["ci_failing"]);
    expect(await resumeJobsFor(task.id)).toHaveLength(0);
  });

  it("leaves a task that already failed as it is, and shows the failing CI", async () => {
    const repo = await insertRepo({ autoResume: true, autoMerge: false, reviewEnabled: false });
    pr.url = `${repo.repoUrl}/pull/42`;
    const task = await insertTask({
      repoUrl: repo.repoUrl,
      state: "failed",
      prUrl: pr.url,
      prState: "open",
      prChecksStatus: "pending",
    });
    checks = FAILING;
    await watcherTick();
    await watcherTick();

    expect(await rowOf(task.id)).toMatchObject({ state: "failed", prChecksStatus: "failing" });
    expect(await triggersOf(task.id)).toEqual([]);
    expect(await resumeJobsFor(task.id)).toHaveLength(0);
  });
});

describe("a manually attached PR before the agent starts", () => {
  it("stays inherited through agent startup and is not promoted by the reconciler", async () => {
    const repo = await insertRepo({ autoMerge: false, reviewEnabled: false });
    pr.url = `${repo.repoUrl}/pull/42`;
    const task = await insertTask({ repoUrl: repo.repoUrl, state: "failed" });

    await taskService.transitionTask(task.id, TaskState.QUEUED, "user_retry");
    await settled();
    await attachTaskPr(task, pr.url);

    expect(isPrInherited((await rowOf(task.id)).metadata)).toBe(true);

    await workerStartsAgent(task.id);

    expect(await rowOf(task.id)).toMatchObject({
      state: TaskState.RUNNING,
      prUrl: pr.url,
    });
    expect(await triggersOf(task.id)).toEqual(["user_retry", "worker_pickup", "agent_started"]);
  });
});

describe("what the row shows after a watcher tick", () => {
  it("follows the PR's checks while nothing needs doing", async () => {
    const task = await taskWithOpenPr({ autoResume: true });
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({
      prNumber: 42,
      prState: "open",
      prChecksStatus: "pending",
      prReviewStatus: "none",
    });

    checks = PASSING;
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({ state: "pr_opened", prChecksStatus: "passing" });

    checks = [];
    pr.headSha = "head-b";
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({ state: "pr_opened", prChecksStatus: "none" });
  });

  it("shows green checks while the host refuses the auto-merge", async () => {
    const task = await taskWithOpenPr({ autoMerge: true });
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({ state: "pr_opened", prChecksStatus: "pending" });

    checks = PASSING;
    git.mergePullRequest.mockRejectedValue(
      Object.assign(new Error("At least 1 approving review is required"), { status: 405 }),
    );
    await watcherTick({ retries: "pending" });
    expect(git.mergePullRequest).toHaveBeenCalled();
    expect(await rowOf(task.id)).toMatchObject({ state: "pr_opened", prChecksStatus: "passing" });
    await watcherTick({ retries: "pending" });
    expect(await rowOf(task.id)).toMatchObject({ state: "pr_opened", prChecksStatus: "passing" });

    // And the row keeps following the PR from there.
    checks = PENDING;
    pr.headSha = "head-b";
    await watcherTick({ retries: "pending" });
    expect(await rowOf(task.id)).toMatchObject({ state: "pr_opened", prChecksStatus: "pending" });
  });

  it("shows green checks as soon as they start the review", async () => {
    const task = await taskWithOpenPr({ reviewEnabled: true, reviewTrigger: "on_ci_pass" });
    await watcherTick();
    expect(await reviewSubtasksOf(task.id)).toHaveLength(0);

    checks = PASSING;
    await watcherTick();
    expect(await reviewSubtasksOf(task.id)).toHaveLength(1);
    expect(await rowOf(task.id)).toMatchObject({ state: "pr_opened", prChecksStatus: "passing" });
    await watcherTick();
    expect(await reviewSubtasksOf(task.id)).toHaveLength(1);
  });

  it("keeps the checks an auto-merge went through on", async () => {
    const task = await taskWithOpenPr({ autoMerge: true });
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({ state: "pr_opened", prChecksStatus: "pending" });

    checks = PASSING;
    await watcherTick();
    expect(git.mergePullRequest).toHaveBeenCalledOnce();
    expect(await rowOf(task.id)).toMatchObject({
      state: "completed",
      prState: "merged",
      prChecksStatus: "passing",
    });
  });
  it("does not touch or re-stamp the row on a steady poll", async () => {
    const task = await taskWithOpenPr({ autoResume: true });
    await watcherTick();
    const first = await rowOf(task.id);
    expect(first).toMatchObject({
      prNumber: 42,
      prState: "open",
      prChecksStatus: "pending",
      prReviewStatus: "none",
    });

    await watcherTick();
    const second = await rowOf(task.id);
    expect(second.updatedAt.getTime()).toBe(first.updatedAt.getTime());
  });

  it("updates and clears review comments through the reconciler", async () => {
    const task = await taskWithOpenPr({ autoResume: true });
    git.getReviews.mockResolvedValue([
      { author: "alice", state: "CHANGES_REQUESTED", body: "First pass", id: "101" },
    ]);
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({
      state: "queued",
      prReviewStatus: "changes_requested",
      prReviewSeenId: "101",
      prReviewComments: "First pass",
    });

    await workerStartsAgent(task.id);
    git.getReviews.mockResolvedValue([
      { author: "alice", state: "CHANGES_REQUESTED", body: "", id: "102" },
    ]);
    await watcherTick();
    expect(await rowOf(task.id)).toMatchObject({
      state: "queued",
      prReviewStatus: "changes_requested",
      prReviewSeenId: "102",
      prReviewComments: null,
    });
  });
});

describe("a review on a new commit, seen by the watcher first", () => {
  async function taskWithReviewState(prReviewSeenId: string | null) {
    const repo = await insertRepo({ autoResume: true, autoMerge: false, reviewEnabled: false });
    pr.url = `${repo.repoUrl}/pull/42`;
    pr.headSha = "head-2";
    return insertTask({
      repoUrl: repo.repoUrl,
      state: "pr_opened",
      prUrl: pr.url,
      prChecksStatus: "pending",
      prReviewStatus: "changes_requested",
      prReviewSeenId,
    });
  }

  it("leaves the stored review id to the reconciler, which resumes on a newer review", async () => {
    const task = await taskWithReviewState("100");
    git.getReviews.mockResolvedValue([
      {
        author: "alice",
        state: "CHANGES_REQUESTED",
        body: "Fix again",
        id: "101",
        commitId: "review-commit-2",
      },
    ]);

    await reconciler.pause();
    await pollPrs();
    expect(await rowOf(task.id)).toMatchObject({
      prReviewStatus: "changes_requested",
      prReviewSeenId: "100",
    });
    reconciler.resume();
    await settled();

    expect(await rowOf(task.id)).toMatchObject({
      state: "queued",
      prReviewSeenId: "101",
      prReviewComments: "Fix again",
    });
    expect(await triggersOf(task.id)).toEqual(["review_changes_requested", "auto_resume_review"]);
    const jobs = await resumeJobsFor(task.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data.resumePrompt).toContain("Fix again");
  });

  it("does not resume when only the PR head moved and the review id is unchanged", async () => {
    const task = await taskWithReviewState("100");
    git.getReviews.mockResolvedValue([
      {
        author: "alice",
        state: "CHANGES_REQUESTED",
        body: "Fix",
        id: "100",
        commitId: "review-commit-1",
      },
    ]);
    await watcherTick();

    expect(await rowOf(task.id)).toMatchObject({
      state: "pr_opened",
      prReviewSeenId: "100",
    });
    expect(await triggersOf(task.id)).toEqual([]);
    expect(await resumeJobsFor(task.id)).toHaveLength(0);
  });

  it("resumes once for a legacy NULL stored review id, then records it", async () => {
    const task = await taskWithReviewState(null);
    git.getReviews.mockResolvedValue([
      { author: "alice", state: "CHANGES_REQUESTED", body: "Fix", id: "101" },
    ]);
    await watcherTick();

    expect(await rowOf(task.id)).toMatchObject({
      state: "queued",
      prReviewStatus: "changes_requested",
      prReviewSeenId: "101",
    });
    expect(await triggersOf(task.id)).toEqual(["review_changes_requested", "auto_resume_review"]);
    expect(await resumeJobsFor(task.id)).toHaveLength(1);

    await workerStartsAgent(task.id);
    await watcherTick();
    await watcherTick();

    expect(await rowOf(task.id)).toMatchObject({
      state: "pr_opened",
      prReviewStatus: "changes_requested",
      prReviewSeenId: "101",
    });
    expect((await triggersOf(task.id)).filter((t) => t === "auto_resume_review")).toHaveLength(1);
    expect(await resumeJobsFor(task.id)).toHaveLength(1);
  });
});

describe("a review that requests changes, seen by the watcher first", () => {
  const CHANGE_REQUEST = [
    {
      author: "reviewer",
      state: "CHANGES_REQUESTED",
      body: "Fix the tests",
      id: "101",
      commitId: "review-commit-1",
    },
  ];

  it("resumes once for the same change request across repeated watcher polls", async () => {
    const task = await taskWithOpenPr({ autoResume: true });
    git.getReviews.mockResolvedValue(CHANGE_REQUEST);

    await reconciler.pause();
    await pollPrs();
    await pollPrs();
    // The watcher leaves the review status to the reconciler's edge trigger.
    expect(await rowOf(task.id)).toMatchObject({
      prReviewStatus: null,
      prReviewSeenId: null,
    });
    reconciler.resume();
    await settled();

    expect(await rowOf(task.id)).toMatchObject({
      state: "queued",
      prReviewStatus: "changes_requested",
      prReviewSeenId: "101",
    });
    expect(await triggersOf(task.id)).toEqual(["review_changes_requested", "auto_resume_review"]);
    const jobs = await resumeJobsFor(task.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data.resumePrompt).toContain("Fix the tests");

    await workerStartsAgent(task.id);
    await watcherTick();
    await watcherTick();

    expect(await rowOf(task.id)).toMatchObject({
      state: "pr_opened",
      prReviewStatus: "changes_requested",
      prReviewSeenId: "101",
    });
    expect((await triggersOf(task.id)).filter((t) => t === "auto_resume_review")).toHaveLength(1);
    expect(await resumeJobsFor(task.id)).toHaveLength(1);
  });

  it("rolls back the review resume when the prompt was pruned before queueing", async () => {
    const task = await taskWithOpenPr({ autoResume: true });
    await db
      .update(tasks)
      .set({ metadata: { retention: { prunedAt: new Date().toISOString() } } })
      .where(eq(tasks.id, task.id));
    git.getReviews.mockResolvedValue(CHANGE_REQUEST);

    await watcherTick({ retries: "pending" });

    expect(await rowOf(task.id)).toMatchObject({
      state: "pr_opened",
      prReviewStatus: null,
      prReviewSeenId: null,
      prReviewComments: null,
    });
    expect(await triggersOf(task.id)).toEqual([]);
    expect(await resumeJobsFor(task.id)).toHaveLength(0);
  });

  it("includes recent inline comments in the stored comments and resume prompt", async () => {
    const task = await taskWithOpenPr({ autoResume: true });
    git.getReviews.mockResolvedValue(CHANGE_REQUEST);
    git.getInlineComments.mockResolvedValue([
      { author: "reviewer", path: "old.ts", line: 1, body: "too old", createdAt: "" },
      { author: "reviewer", path: "a.ts", line: 10, body: "Rename this", createdAt: "" },
      { author: "reviewer", path: "b.ts", line: null, body: "Drop this", createdAt: "" },
      { author: "reviewer", path: "c.ts", line: 3, body: "Explain", createdAt: "" },
      { author: "reviewer", path: "d.ts", line: 4, body: "Guard null", createdAt: "" },
      { author: "reviewer", path: "e.ts", line: 5, body: "Add test", createdAt: "" },
    ]);

    await watcherTick();

    const expected =
      "Fix the tests\n\nInline comments:\n" +
      "a.ts:10 — Rename this\n" +
      "b.ts: — Drop this\n" +
      "c.ts:3 — Explain\n" +
      "d.ts:4 — Guard null\n" +
      "e.ts:5 — Add test";
    expect(await rowOf(task.id)).toMatchObject({
      state: "queued",
      prReviewStatus: "changes_requested",
      prReviewSeenId: "101",
      prReviewComments: expected,
    });
    const jobs = await resumeJobsFor(task.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data.resumePrompt).toContain(expected);
    expect(jobs[0].data.resumePrompt).not.toContain("too old");
  });

  it("asks for a person once when the repo does not auto-resume", async () => {
    const task = await taskWithOpenPr({ autoResume: false });
    git.getReviews.mockResolvedValue(CHANGE_REQUEST);
    await watcherTick();
    await watcherTick();

    expect(await rowOf(task.id)).toMatchObject({
      state: "needs_attention",
      prReviewStatus: "changes_requested",
      prReviewSeenId: "101",
    });
    expect(await triggersOf(task.id)).toEqual(["review_changes_requested"]);
    expect(await resumeJobsFor(task.id)).toHaveLength(0);
  });
});
