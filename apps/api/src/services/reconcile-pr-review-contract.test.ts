import { describe, expect, it } from "vitest";
import { RunStartError } from "@optio/container-runtime";
import { PrReviewState, PrReviewRunState, describeError, reconcilePrReview } from "@optio/shared";
import type { PrReviewRunSpec, PrReviewRunStatus, PrStatus, WorldSnapshot } from "@optio/shared";

function snapshotWithError(errorMessage: string): WorldSnapshot {
  const spec: PrReviewRunSpec = {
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
  const status: PrReviewRunStatus = {
    state: PrReviewState.FAILED,
    verdict: null,
    summary: null,
    fileComments: null,
    submittedAt: null,
    errorMessage,
    controlIntent: null,
    latestRunKind: "initial",
    latestRunState: PrReviewRunState.FAILED,
    recentAutoRereviewCount: 0,
    reconcileBackoffUntil: null,
    reconcileAttempts: 0,
    updatedAt: new Date(),
  };
  const pr: PrStatus = {
    url: spec.prUrl,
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
    now: new Date(),
    run: { kind: "pr-review", ref: { kind: "pr-review", id: "review-1" }, spec, status },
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
      reviewEnabled: false,
      reviewTrigger: null,
      offPeakOnly: false,
      offPeakActive: false,
      hasReviewSubtask: false,
      maxAutoResumes: 10,
      recentAutoResumeCount: 0,
    },
    readErrors: [],
  };
}

describe("failed auto review retry: RunStartError producer contract", () => {
  it("classifies the error the worker persists via describeError as transient", () => {
    const err = new RunStartError(
      "the run's start script ended without launching the agent:\ngit: not found",
      "git: not found",
    );
    const persisted = describeError(err);
    expect(persisted).toBe(
      "RunStartError: the run's start script ended without launching the agent:\ngit: not found",
    );
    expect(reconcilePrReview(snapshotWithError(persisted))).toMatchObject({
      kind: "launchReviewRun",
      runKind: "rereview",
      trigger: "auto_relaunch_transient_start_failure",
    });
  });

  it("does not treat the same message from a generic error as transient", () => {
    const persisted = describeError(
      new Error("the run's start script ended without launching the agent:\ngit: not found"),
    );
    expect(reconcilePrReview(snapshotWithError(persisted)).kind).toBe("noop");
  });
});
