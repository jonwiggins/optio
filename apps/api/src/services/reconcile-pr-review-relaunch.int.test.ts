/**
 * The transient-start retry through production code: only the git host is
 * mocked. Review rows, events, snapshot building, decisions and the launch
 * itself use the real database and queue, so a retry that isn't counted or
 * an error that isn't visible in the snapshot fails here.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { PrReviewState, reconcilePrReview } from "@optio/shared";
import { db } from "../db/client.js";
import { prReviewEvents, prReviewRuns, prReviews } from "../db/schema.js";
import { insertRepo } from "../test-utils/integration/fixtures.js";
import { getRedisClient } from "./event-bus.js";
import { executeAction } from "./reconcile-executor.js";
import { reconcileQueue } from "./reconcile-queue.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { transitionPrReview } from "./pr-review-service.js";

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
  return run;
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

  it("leaves a permanent failure alone", async () => {
    await seedFailedReview("model error: repeated rate-limit failures", 10);

    const { snapshot, action } = await sweep();
    expect(snapshot.run.status.errorMessage).toBe("model error: repeated rate-limit failures");
    expect(action.kind).toBe("noop");
    expect(await reviewRuns()).toHaveLength(1);
  });
});
