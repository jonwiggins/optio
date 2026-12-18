import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("bullmq", () => ({
  Queue: class {
    upsertJobScheduler = vi.fn().mockResolvedValue({});
  },
  Worker: class {
    on = vi.fn();
    close = vi.fn().mockResolvedValue(undefined);
  },
}));
vi.mock("../services/redis-config.js", () => ({
  getBullMQOptions: () => ({ connection: {}, prefix: "bull" }),
}));
vi.mock("../services/repeat-jobs.js", () => ({
  scheduleRepeat: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../services/poller-lease.js", () => ({
  underPollerLease: vi.fn(async (_name: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock("../telemetry/instrument-worker.js", () => ({
  instrumentWorkerProcessor: vi.fn((_name: string, fn: unknown) => fn),
}));

const warn = vi.fn();
vi.mock("../logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: (...a: unknown[]) => warn(...a),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

const launchMock = vi.fn();
vi.mock("../services/pr-review-service.js", () => ({
  launchPrReview: (...a: unknown[]) => launchMock(...a),
  isOptioAuthoredPr: vi.fn().mockResolvedValue(false),
  preferredReview: (a: unknown, b: unknown) => b ?? a,
}));

const selectMock = vi.fn();
vi.mock("../db/client.js", () => ({
  db: { select: (...a: unknown[]) => selectMock(...a) },
}));

const listOpenPullRequestsMock = vi.fn();
const getGitPlatformForRepoMock = vi.fn();
vi.mock("../services/git-token-service.js", () => ({
  getGitPlatformForRepo: (...a: unknown[]) => getGitPlatformForRepoMock(...a),
}));

const REPO = {
  id: "repo-1",
  repoUrl: "https://github.com/acme/repo",
  workspaceId: "ws-1",
  externalReviewMode: "on_pr_post",
  reviewEnabled: true,
  externalReviewFilters: null,
  externalReviewWaitForCi: false,
};

const PR = {
  url: "https://github.com/acme/repo/pull/88",
  number: 88,
  headSha: "abc123",
  draft: false,
  author: "bob",
  labels: [],
};

const UPDATED = new Date("2026-12-07T11:00:00Z");

function failedAutoReview() {
  return {
    id: "review-1",
    prUrl: PR.url,
    prNumber: 88,
    repoOwner: "acme",
    repoName: "repo",
    repoUrl: REPO.repoUrl,
    headSha: "abc123",
    state: "failed",
    verdict: null,
    summary: null,
    fileComments: null,
    origin: "auto",
    userEngaged: false,
    autoSubmitted: false,
    submittedAt: null,
    errorMessage: "RunStartError: the run's start script ended without launching the agent",
    createdBy: null,
    controlIntent: null,
    reconcileBackoffUntil: null,
    reconcileAttempts: 0,
    createdAt: new Date("2026-12-07T10:00:00Z"),
    updatedAt: UPDATED,
  };
}

type Review = ReturnType<typeof failedAutoReview>;

function mockDb(reviews: Review[]) {
  selectMock
    .mockReset()
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([REPO]),
      }),
    })
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(reviews),
      }),
    });
  listOpenPullRequestsMock.mockReset().mockResolvedValue([PR]);
  getGitPlatformForRepoMock.mockReset().mockResolvedValue({
    platform: {
      listOpenPullRequests: (...a: unknown[]) => listOpenPullRequestsMock(...a),
      getCIChecks: vi.fn().mockResolvedValue([]),
    },
  });
}

describe("sweepExternalPrs — failed auto reviews are left to the reconciler", () => {
  beforeEach(() => {
    launchMock.mockReset().mockResolvedValue({ review: failedAutoReview(), raced: false });
    warn.mockReset();
  });

  it("does not relaunch a failed auto review with a transient start error", async () => {
    mockDb([failedAutoReview()]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("does not relaunch a failed auto review with a permanent error", async () => {
    mockDb([{ ...failedAutoReview(), errorMessage: "model error: repeated rate-limit failures" }]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("relaunches a failed auto review when the PR head advanced", async () => {
    mockDb([failedAutoReview()]);
    listOpenPullRequestsMock.mockResolvedValue([{ ...PR, headSha: "def456" }]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(launchMock).toHaveBeenCalledTimes(1);
    expect(launchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        prUrl: PR.url,
        origin: "auto",
        seenVersion: UPDATED,
      }),
    );
  });

  it("does not relaunch a failed manual review", async () => {
    mockDb([{ ...failedAutoReview(), origin: "manual" }]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("does not relaunch a failed user-engaged review", async () => {
    mockDb([{ ...failedAutoReview(), userEngaged: true }]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(launchMock).not.toHaveBeenCalled();
  });

  it("does not relaunch a queued review", async () => {
    mockDb([{ ...failedAutoReview(), state: "queued" }]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(launchMock).not.toHaveBeenCalled();
  });
});
