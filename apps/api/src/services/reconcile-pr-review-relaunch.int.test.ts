/**
 * The transient-start retry through production code: only the git host is
 * mocked. Review rows, events, snapshot building, decisions and the launch
 * itself use the real database and queue, so a retry that isn't counted or
 * an error that isn't visible in the snapshot fails here.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { PrReviewState, reconcilePrReview } from "@optio/shared";
import { db } from "../db/client.js";
import { prReviewEvents, prReviewRuns, prReviews, repos } from "../db/schema.js";
import { insertRepo } from "../test-utils/integration/fixtures.js";
import { getRedisClient } from "./event-bus.js";
import { executeAction } from "./reconcile-executor.js";
import { reconcileQueue } from "./reconcile-queue.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { launchPrReview, transitionPrReview } from "./pr-review-service.js";
import { prReviewRunQueue } from "../workers/pr-review-worker.js";

const git = vi.hoisted(() => ({
  getPullRequest: vi.fn(),
  getCIChecks: vi.fn(),
  getReviews: vi.fn(),
  getPullRequestComments: vi.fn(),
  getInlineComments: vi.fn(),
}));
vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: async () => ({
    platform: { type: "github", ...git },
    ri: {
      platform: "github",
      host: "github.com",
      owner: "it-org",
      repo: "review",
      apiBaseUrl: "https://api.github.com",
    },
  }),
}));

const HEAD = "head-a";
const TRANSIENT = "RunStartError: the run's start script ended without launching the agent";

let reviewId: string;

beforeEach(() => {
  vi.clearAllMocks();
  git.getPullRequest.mockImplementation(async () => ({
    number: 7,
    title: "review me",
    body: "",
    state: "open",
    merged: false,
    mergeable: true,
    draft: false,
    headSha: HEAD,
    baseBranch: "main",
    url: "",
    author: "it",
    assignees: [],
    labels: [],
    createdAt: "",
    updatedAt: "",
  }));
  git.getCIChecks.mockResolvedValue([]);
  git.getReviews.mockResolvedValue([]);
  git.getPullRequestComments.mockResolvedValue([]);
  git.getInlineComments.mockResolvedValue([]);
});

afterAll(async () => {
  await reconcileQueue.close();
  await prReviewRunQueue.close();
  await getRedisClient().quit();
});

async function seedFailedReview(errorMessage = TRANSIENT, maxAutoResumes = 1) {
  const repo = await insertRepo({
    reviewEnabled: true,
    externalReviewMode: "on_pr_post",
    maxAutoResumes,
  });
  const [review] = await db
    .insert(prReviews)
    .values({
      prUrl: `${repo.repoUrl}/pull/7`,
      prNumber: 7,
      repoOwner: "it-org",
      repoName: "review",
      repoUrl: repo.repoUrl,
      headSha: HEAD,
      state: "failed",
      origin: "auto",
    })
    .returning();
  reviewId = review.id;
  const [run] = await db
    .insert(prReviewRuns)
    .values({ prReviewId: reviewId, kind: "initial", state: "failed", errorMessage })
    .returning();
  // The worker writes the start error to the run and event, but not the
  // parent review row — the production shape this retry has to handle.
  await db.insert(prReviewEvents).values({
    prReviewId: reviewId,
    runId: run.id,
    fromState: "reviewing",
    toState: "failed",
    trigger: "worker_exception",
    message: errorMessage,
  });
  return { run, repo };
}

async function sweep() {
  const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: reviewId });
  if (!snapshot) throw new Error("missing review snapshot");
  const action = reconcilePrReview(snapshot);
  if (action.kind === "launchReviewRun") {
    const outcome = await executeAction(action, snapshot);
    expect(outcome.status).toBe("applied");
  }
  return { snapshot, action };
}

async function reviewRuns() {
  return db.select().from(prReviewRuns).where(eq(prReviewRuns.prReviewId, reviewId));
}

describe("failed auto review retries through the real snapshot", () => {
  it("launches one transient retry and stops once the persisted cap is reached", async () => {
    await seedFailedReview();

    const first = await sweep();
    expect(first.snapshot.run.status.errorMessage).toBe(TRANSIENT);
    expect(first.action).toMatchObject({
      kind: "launchReviewRun",
      trigger: "auto_relaunch_transient_start_failure",
    });
    const afterRetry = await reviewRuns();
    expect(afterRetry).toHaveLength(2);
    const events = await db
      .select()
      .from(prReviewEvents)
      .where(eq(prReviewEvents.prReviewId, reviewId));
    expect(events.map((e) => e.trigger)).toContain("auto_relaunch_transient_start_failure");

    // The retry failed the same way the first run did.
    const retried = afterRetry.find((run) => run.state === "queued");
    if (!retried) throw new Error("retry did not enqueue a run");
    await db
      .update(prReviewRuns)
      .set({ state: "failed", errorMessage: TRANSIENT, completedAt: new Date() })
      .where(eq(prReviewRuns.id, retried.id));
    await transitionPrReview(reviewId, PrReviewState.FAILED, "worker_exception", {
      message: TRANSIENT,
      runId: retried.id,
    });

    const second = await sweep();
    if (second.snapshot.run.kind !== "pr-review") throw new Error("wrong run kind");
    expect(second.snapshot.run.status.recentAutoRereviewCount).toBe(1);
    expect(second.action.kind).toBe("noop");
    expect(await reviewRuns()).toHaveLength(2);
  });

  it.each(["off", "on_request"] as const)(
    "does not retry a failed auto review after the repo mode switches to %s",
    async (mode) => {
      const { repo } = await seedFailedReview(TRANSIENT, 1);
      await db.update(repos).set({ externalReviewMode: mode }).where(eq(repos.id, repo.id));

      const { snapshot, action } = await sweep();
      if (snapshot.run.kind !== "pr-review") throw new Error("wrong run kind");
      expect(snapshot.settings.reviewEnabled).toBe(false);
      expect(action.kind).toBe("noop");
      expect(await reviewRuns()).toHaveLength(1);
      const events = await db
        .select()
        .from(prReviewEvents)
        .where(eq(prReviewEvents.prReviewId, reviewId));
      expect(
        events.filter((event) => event.trigger === "auto_relaunch_transient_start_failure"),
      ).toHaveLength(0);
    },
  );

  it("queues one retry and records one event when a resync races a paused launch", async () => {
    await seedFailedReview(TRANSIENT, 1);
    const first = await buildWorldSnapshot({ kind: "pr-review", id: reviewId });
    if (!first || first.run.kind !== "pr-review") throw new Error("missing snapshot");
    const action = reconcilePrReview(first);
    expect(action.kind).toBe("launchReviewRun");

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let hold = true;
    git.getPullRequest.mockImplementation(async () => {
      if (hold) {
        hold = false;
        entered();
        await gate;
      }
      return {
        number: 7,
        title: "review me",
        body: "",
        state: "open",
        merged: false,
        mergeable: true,
        draft: false,
        headSha: HEAD,
        baseBranch: "main",
        url: "",
        author: "it",
        assignees: [],
        labels: [],
        createdAt: "",
        updatedAt: "",
      };
    });

    const pending = executeAction(action, first);
    await paused;

    const second = await buildWorldSnapshot({ kind: "pr-review", id: reviewId });
    if (!second || second.run.kind !== "pr-review") throw new Error("missing snapshot");
    const secondAction = reconcilePrReview(second);
    expect(secondAction.kind).toBe("launchReviewRun");
    const raced = await executeAction(secondAction, second);
    release();
    const pausedOutcome = await pending;

    expect([pausedOutcome.status, raced.status].sort()).toEqual(["applied", "stale"]);
    const runs = await reviewRuns();
    expect(runs).toHaveLength(2);
    const runIds = new Set(runs.map((run) => run.id));
    const jobs = await prReviewRunQueue.getJobs(["waiting", "prioritized", "delayed"]);
    const queued = jobs.filter((job) => runIds.has((job.data as { runId?: string }).runId ?? ""));
    expect(queued).toHaveLength(1);
    const events = await db
      .select()
      .from(prReviewEvents)
      .where(eq(prReviewEvents.prReviewId, reviewId));
    expect(
      events.filter((event) => event.trigger === "auto_relaunch_transient_start_failure"),
    ).toHaveLength(1);
  });

  it("leaves a permanent failure alone", async () => {
    await seedFailedReview("model error: repeated rate-limit failures", 10);

    const { snapshot, action } = await sweep();
    expect(snapshot.run.status.errorMessage).toBe("model error: repeated rate-limit failures");
    expect(action.kind).toBe("noop");
    expect(await reviewRuns()).toHaveLength(1);
  });

  it("applies only one retry when two decisions come from the same failed version", async () => {
    await seedFailedReview(TRANSIENT, 1);
    const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: reviewId });
    if (!snapshot || snapshot.run.kind !== "pr-review") throw new Error("missing snapshot");
    const action = reconcilePrReview(snapshot);
    expect(action.kind).toBe("launchReviewRun");

    const first = await executeAction(action, snapshot);
    const second = await executeAction(action, snapshot);

    expect(first.status).toBe("applied");
    expect(second.status).toBe("stale");
    const runs = await reviewRuns();
    expect(runs).toHaveLength(2);
    const runIds = new Set(runs.map((run) => run.id));
    const jobs = await prReviewRunQueue.getJobs(["waiting", "prioritized", "delayed"]);
    const queued = jobs.filter((job) => runIds.has((job.data as { runId?: string }).runId ?? ""));
    expect(queued).toHaveLength(1);
  });

  it("defers instead of relaunching when the retry count cannot be read", async () => {
    await seedFailedReview(TRANSIENT, 1);
    await db.insert(prReviewEvents).values({
      prReviewId: reviewId,
      toState: PrReviewState.FAILED,
      trigger: "auto_relaunch_transient_start_failure",
    });

    await db.execute(sql`ALTER TABLE pr_review_events RENAME TO pr_review_events_unavailable`);
    try {
      const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: reviewId });
      if (!snapshot || snapshot.run.kind !== "pr-review") throw new Error("missing snapshot");
      expect(snapshot.readErrors.length).toBeGreaterThan(0);
      const action = reconcilePrReview(snapshot);
      expect(action.kind).toBe("deferWithBackoff");
      const outcome = await executeAction(action, snapshot);
      expect(outcome.status).toBe("applied");
      expect(await reviewRuns()).toHaveLength(1);
    } finally {
      await db.execute(sql`ALTER TABLE pr_review_events_unavailable RENAME TO pr_review_events`);
    }
  });

  it("stops when the retry fails with a permanent error, even below the cap", async () => {
    await seedFailedReview(TRANSIENT, 3);
    const first = await sweep();
    expect(first.action.kind).toBe("launchReviewRun");
    const retried = (await reviewRuns()).find((run) => run.state === "queued");
    if (!retried) throw new Error("retry did not enqueue a run");

    const permanent = "agent crashed: model error";
    await db
      .update(prReviewRuns)
      .set({ state: "failed", errorMessage: permanent, completedAt: new Date() })
      .where(eq(prReviewRuns.id, retried.id));
    await transitionPrReview(reviewId, PrReviewState.FAILED, "worker_exception", {
      message: permanent,
      runId: retried.id,
    });

    const second = await sweep();
    if (second.snapshot.run.kind !== "pr-review") throw new Error("wrong run kind");
    expect(second.snapshot.run.status.errorMessage).toBe(permanent);
    expect(second.action.kind).toBe("noop");
    expect(await reviewRuns()).toHaveLength(2);
  });

  it("counts an auto_relaunch event against the retry cap", async () => {
    await seedFailedReview(TRANSIENT, 1);
    await db.insert(prReviewEvents).values({
      prReviewId: reviewId,
      toState: PrReviewState.FAILED,
      trigger: "auto_relaunch",
    });

    const { snapshot, action } = await sweep();
    if (snapshot.run.kind !== "pr-review") throw new Error("wrong run kind");
    expect(snapshot.run.status.recentAutoRereviewCount).toBe(1);
    expect(action.kind).toBe("noop");
    expect(await reviewRuns()).toHaveLength(1);
  });

  it("resets the retry budget after a user action", async () => {
    await seedFailedReview(TRANSIENT, 1);
    const now = Date.now();
    await db.insert(prReviewEvents).values([
      {
        prReviewId: reviewId,
        toState: PrReviewState.FAILED,
        trigger: "auto_relaunch_transient_start_failure",
        createdAt: new Date(now - 20_000),
      },
      {
        prReviewId: reviewId,
        toState: PrReviewState.REVIEWING,
        trigger: "user_rereview",
        createdAt: new Date(now - 10_000),
      },
    ]);

    const { snapshot, action } = await sweep();
    if (snapshot.run.kind !== "pr-review") throw new Error("wrong run kind");
    expect(snapshot.run.status.recentAutoRereviewCount).toBe(0);
    expect(action.kind).toBe("launchReviewRun");
    expect(await reviewRuns()).toHaveLength(2);
  });

  it("claims the version for a queued initial launch too", async () => {
    const repo = await insertRepo({
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
      maxAutoResumes: 1,
    });
    const [review] = await db
      .insert(prReviews)
      .values({
        prUrl: `${repo.repoUrl}/pull/7`,
        prNumber: 7,
        repoOwner: "it-org",
        repoName: "review",
        repoUrl: repo.repoUrl,
        headSha: HEAD,
        state: "queued",
        origin: "auto",
      })
      .returning();
    reviewId = review.id;
    const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: reviewId });
    if (!snapshot || snapshot.run.kind !== "pr-review") throw new Error("missing snapshot");
    const action = reconcilePrReview(snapshot);
    expect(action).toMatchObject({ kind: "launchReviewRun", runKind: "initial" });

    const first = await executeAction(action, snapshot);
    const second = await executeAction(action, snapshot);

    expect(first.status).toBe("applied");
    expect(second.status).toBe("stale");
    const runs = await reviewRuns();
    expect(runs).toHaveLength(1);
    const runIds = new Set(runs.map((run) => run.id));
    const jobs = await prReviewRunQueue.getJobs(["waiting", "prioritized", "delayed"]);
    const queued = jobs.filter((job) => runIds.has((job.data as { runId?: string }).runId ?? ""));
    expect(queued).toHaveLength(1);
  });

  it("lets a poller relaunch on a new head win over a stale reconciler retry", async () => {
    await seedFailedReview(TRANSIENT, 1);
    const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: reviewId });
    if (!snapshot || snapshot.run.kind !== "pr-review") throw new Error("missing snapshot");
    const action = reconcilePrReview(snapshot);
    expect(action.kind).toBe("launchReviewRun");

    // The poller saw the same failed version and the PR's new head.
    git.getPullRequest.mockImplementation(async () => ({
      number: 7,
      title: "review me",
      body: "",
      state: "open",
      merged: false,
      mergeable: true,
      draft: false,
      headSha: "head-b",
      baseBranch: "main",
      url: "",
      author: "it",
      assignees: [],
      labels: [],
      createdAt: "",
      updatedAt: "",
    }));
    const launched = await launchPrReview({
      prUrl: snapshot.run.spec.prUrl,
      workspaceId: snapshot.run.spec.workspaceId ?? undefined,
      origin: "auto",
      seenVersion: snapshot.run.status.updatedAt,
    });
    expect("raced" in launched && launched.raced).toBeFalsy();

    const outcome = await executeAction(action, snapshot);
    expect(outcome.status).toBe("stale");
    expect(await reviewRuns()).toHaveLength(2);
  });
});
