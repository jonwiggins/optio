import { describe, it, expect } from "vitest";
import { reconcilePrReview } from "./reconcile-pr-review.js";
import type { PrReviewRunSpec, PrReviewRunStatus, PrStatus, Run, WorldSnapshot } from "./types.js";
import { PrReviewState, PrReviewRunState } from "../types/pr-review.js";

const NOW = new Date("2026-12-07T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const BASE_SPEC: PrReviewRunSpec = {
  prUrl: "https://github.com/acme/repo/pull/88",
  prNumber: 88,
  repoOwner: "acme",
  repoName: "repo",
  repoUrl: "https://github.com/acme/repo",
  workspaceId: null,
  origin: "auto",
  userEngaged: false,
  autoSubmitted: false,
  headSha: "abc",
  autoSubmitOnReady: false,
  maxAutoRereviews: 3,
};

function reviewRun(
  status: Partial<PrReviewRunStatus> = {},
  spec: Partial<PrReviewRunSpec> = {},
): Run {
  return {
    kind: "pr-review",
    ref: { kind: "pr-review", id: "review-1" },
    spec: { ...BASE_SPEC, ...spec },
    status: {
      state: PrReviewState.FAILED,
      verdict: null,
      summary: null,
      fileComments: null,
      submittedAt: null,
      errorMessage: "RunStartError: the run's start script ended without launching the agent",
      controlIntent: null,
      latestRunKind: "initial",
      latestRunState: PrReviewRunState.FAILED,
      recentAutoRereviewCount: 0,
      reconcileBackoffUntil: null,
      reconcileAttempts: 0,
      updatedAt: ago(1_000),
      ...status,
    },
  };
}

function world(run: Run, extras: Partial<WorldSnapshot> = {}): WorldSnapshot {
  const pr: PrStatus = {
    url: "https://github.com/acme/repo/pull/88",
    number: 88,
    state: "open",
    merged: false,
    mergeable: true,
    checksStatus: "passing",
    reviewStatus: "none",
    latestReviewComments: null,
    headSha: "abc",
  };
  return {
    now: NOW,
    run,
    pod: null,
    pr,
    dependencies: [],
    blockingSubtasks: [],
    capacity: { global: { running: 1, max: 5 } },
    heartbeat: { lastActivityAt: null, isStale: false, silentForMs: 0 },
    settings: {
      stallThresholdMs: 300_000,
      autoMerge: false,
      cautiousMode: false,
      autoResume: false,
      reviewEnabled: true,
      reviewTrigger: null,
      offPeakOnly: false,
      offPeakActive: false,
      hasReviewSubtask: false,
      maxAutoResumes: 10,
      recentAutoResumeCount: 0,
    },
    readErrors: [],
    ...extras,
  };
}

describe("reconcilePrReview — FAILED relaunch", () => {
  it("auto review that failed with a transient start error relaunches", () => {
    const action = reconcilePrReview(world(reviewRun()));
    expect(action.kind).toBe("launchReviewRun");
    if (action.kind === "launchReviewRun") {
      expect(action.runKind).toBe("rereview");
      expect(action.trigger).toBe("auto_relaunch_transient_start_failure");
    }
  });

  it("manual-origin failed review is not relaunched", () => {
    expect(reconcilePrReview(world(reviewRun({}, { origin: "manual" }))).kind).toBe("noop");
  });

  it("failed auto review is not relaunched when automatic reviews are disabled", () => {
    const base = world(reviewRun());
    const disabled = { ...base, settings: { ...base.settings, reviewEnabled: false } };
    expect(reconcilePrReview(disabled).kind).toBe("noop");
  });

  it("user-engaged failed review is not relaunched", () => {
    expect(reconcilePrReview(world(reviewRun({}, { userEngaged: true }))).kind).toBe("noop");
  });

  it("non-transient failure is not relaunched", () => {
    expect(
      reconcilePrReview(world(reviewRun({ errorMessage: "agent crashed with model error" }))).kind,
    ).toBe("noop");
  });

  it("failed review above the auto-rereview cap is not relaunched", () => {
    expect(reconcilePrReview(world(reviewRun({ recentAutoRereviewCount: 3 }))).kind).toBe("noop");
  });

  it("failed review below the cap still relaunches", () => {
    expect(reconcilePrReview(world(reviewRun({ recentAutoRereviewCount: 2 }))).kind).toBe(
      "launchReviewRun",
    );
  });

  it("a zero cap disables relaunching even with no retries used", () => {
    expect(
      reconcilePrReview(world(reviewRun({ recentAutoRereviewCount: 0 }, { maxAutoRereviews: 0 })))
        .kind,
    ).toBe("noop");
  });

  it("a failed review without an error message is not relaunched", () => {
    expect(reconcilePrReview(world(reviewRun({ errorMessage: null }))).kind).toBe("noop");
  });
});
