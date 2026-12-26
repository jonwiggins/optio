import { describe, it, expect } from "vitest";
import { reconcileRepo } from "./reconcile-repo.js";
import type {
  WorldSnapshot,
  RepoRunSpec,
  RepoRunStatus,
  Run,
  PrStatus,
  DependencyObservation,
} from "./types.js";
import { TaskState } from "../types/task.js";

// ── Test fixtures ───────────────────────────────────────────────────────────

const NOW = new Date("2026-04-17T12:00:00Z");

function makeSpec(overrides: Partial<RepoRunSpec> = {}): RepoRunSpec {
  return {
    repoUrl: "https://github.com/acme/repo",
    repoBranch: "main",
    agentType: "claude-code",
    prompt: "fix the bug",
    title: "Fix bug",
    taskType: "coding",
    maxRetries: 3,
    priority: 100,
    ignoreOffPeak: false,
    parentTaskId: null,
    blocksParent: false,
    workspaceId: "ws-1",
    runTarget: "cluster",
    ...overrides,
  };
}

function makeStatus(overrides: Partial<RepoRunStatus> = {}): RepoRunStatus {
  return {
    state: TaskState.QUEUED,
    prUrl: null,
    prNumber: null,
    prState: null,
    prChecksStatus: null,
    prReviewStatus: null,
    prReviewComments: null,
    prReviewSeenId: null,
    containerId: null,
    sessionId: null,
    worktreeState: null,
    lastPodId: null,
    lastActivityAt: null,
    retryCount: 0,
    errorMessage: null,
    costUsd: null,
    startedAt: null,
    completedAt: null,
    controlIntent: null,
    reconcileBackoffUntil: null,
    reconcileAttempts: 0,
    updatedAt: new Date(NOW.getTime() - 1000),
    ...overrides,
  };
}

function makePr(overrides: Partial<PrStatus> = {}): PrStatus {
  return {
    url: "https://github.com/acme/repo/pull/1",
    number: 1,
    state: "open",
    merged: false,
    mergeable: true,
    checksStatus: "none",
    reviewStatus: "none",
    latestReviewComments: null,
    headSha: null,
    ...overrides,
  };
}

function snapshot(
  spec: Partial<RepoRunSpec>,
  status: Partial<RepoRunStatus>,
  extras: Partial<WorldSnapshot> = {},
): WorldSnapshot {
  const run: Run = {
    kind: "repo",
    ref: { kind: "repo", id: "task-1" },
    spec: makeSpec(spec),
    status: makeStatus(status),
  };
  return {
    now: NOW,
    run,
    pod: null,
    pr: null,
    dependencies: [],
    blockingSubtasks: [],
    capacity: {
      global: { running: 1, max: 5 },
      repo: { running: 0, max: 2 },
    },
    heartbeat: {
      lastActivityAt: null,
      isStale: false,
      silentForMs: 0,
    },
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
    ...extras,
  };
}

// ── Backoff & world-read failures ───────────────────────────────────────────

describe("reconcileRepo — backoff", () => {
  it("noops when reconcile_backoff_until is in the future", () => {
    const s = snapshot(
      {},
      {
        state: TaskState.RUNNING,
        reconcileBackoffUntil: new Date(NOW.getTime() + 60_000),
      },
    );
    expect(reconcileRepo(s).reason).toBe("reconcile_backoff_active");
  });
});

describe("reconcileRepo — world-read failures", () => {
  it("defers when pod read fails for a RUNNING task", () => {
    const s = snapshot(
      {},
      { state: TaskState.RUNNING },
      { readErrors: [{ source: "pod", message: "timeout" }] },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("deferWithBackoff");
  });

  it("does not defer on capacity read failure for a RUNNING task", () => {
    const s = snapshot(
      {},
      { state: TaskState.RUNNING },
      { readErrors: [{ source: "capacity", message: "timeout" }] },
    );
    const action = reconcileRepo(s);
    expect(action.kind).not.toBe("deferWithBackoff");
  });

  it("defers on capacity read failure for a QUEUED task", () => {
    const s = snapshot(
      {},
      { state: TaskState.QUEUED },
      { readErrors: [{ source: "capacity", message: "timeout" }] },
    );
    expect(reconcileRepo(s).kind).toBe("deferWithBackoff");
  });
});

describe("reconcileRepo — a stall while the PR gives no answer", () => {
  const NO_ANSWER: Array<[string, Partial<WorldSnapshot>, string]> = [
    [
      "the PR read fails",
      { readErrors: [{ source: "pr", message: "502" }] },
      "world_read_failed:pr",
    ],
    [
      "the PR is not the task's",
      { pr: { ...makePr(), targetMismatch: true } },
      "pr_target_mismatch",
    ],
  ];
  const attached = {
    runId: "task-1",
    execState: "started" as const,
    attachedBy: "api-1/hold",
    attachLeaseUntil: new Date(NOW.getTime() + 60_000),
    touchedAt: NOW,
  };
  const hung = {
    lastActivityAt: new Date(NOW.getTime() - 572_000),
    isStale: true,
    silentForMs: 572_000,
    staleReason: "silent" as const,
  };
  const running = { state: TaskState.RUNNING, prUrl: "https://github.com/org/repo/pull/7" };

  it.each(NO_ANSWER)("%s: an attached, hung agent is failed all the same", (_name, extras) => {
    expect(
      reconcileRepo(snapshot({}, running, { ...extras, execution: attached, heartbeat: hung })),
    ).toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
      trigger: "stall_detected",
      statusPatch: { errorMessage: "Agent stalled: no activity for 572s" },
    });
  });

  it.each(NO_ANSWER)("%s: every other run waits for the PR as before", (_name, extras, reason) => {
    const healthy = { ...hung, isStale: false, staleReason: null };
    const detached = { ...attached, attachLeaseUntil: new Date(NOW.getTime() - 1) };
    for (const s of [
      snapshot({}, running, { ...extras, execution: attached, heartbeat: healthy }),
      snapshot({}, running, { ...extras, execution: detached, heartbeat: hung }),
      snapshot({ runTarget: "local" }, running, {
        ...extras,
        execution: attached,
        heartbeat: hung,
      }),
      snapshot(
        {},
        { ...running, state: TaskState.PR_OPENED },
        {
          ...extras,
          execution: attached,
          heartbeat: hung,
        },
      ),
    ]) {
      expect(reconcileRepo(s).reason).toBe(reason);
    }
  });
});

// ── Control intent ──────────────────────────────────────────────────────────

describe("reconcileRepo — control intent", () => {
  it("cancel on QUEUED → CANCELLED", () => {
    const s = snapshot({}, { state: TaskState.QUEUED, controlIntent: "cancel" });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(TaskState.CANCELLED);
      expect(action.clearControlIntent).toBe(true);
    }
  });

  it("cancel on RUNNING → CANCELLED", () => {
    const s = snapshot({}, { state: TaskState.RUNNING, controlIntent: "cancel" });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(TaskState.CANCELLED);
    }
  });

  it("cancel on COMPLETED clears intent (terminal)", () => {
    const s = snapshot({}, { state: TaskState.COMPLETED, controlIntent: "cancel" });
    expect(reconcileRepo(s).kind).toBe("clearControlIntent");
  });

  it("cancel on FAILED clears intent (can't cancel failed)", () => {
    const s = snapshot({}, { state: TaskState.FAILED, controlIntent: "cancel" });
    expect(reconcileRepo(s).kind).toBe("clearControlIntent");
  });

  it("retry on FAILED with retries remaining → QUEUED", () => {
    const s = snapshot(
      { maxRetries: 3 },
      { state: TaskState.FAILED, controlIntent: "retry", retryCount: 1 },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(TaskState.QUEUED);
      expect(action.statusPatch?.retryCount).toBe(2);
    }
  });

  it("retry on CANCELLED → QUEUED", () => {
    const s = snapshot({}, { state: TaskState.CANCELLED, controlIntent: "retry" });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(TaskState.QUEUED);
    }
  });

  it("retry exhausted clears intent", () => {
    const s = snapshot(
      { maxRetries: 3 },
      { state: TaskState.FAILED, controlIntent: "retry", retryCount: 3 },
    );
    expect(reconcileRepo(s).kind).toBe("clearControlIntent");
  });

  it("resume on NEEDS_ATTENTION → QUEUED", () => {
    const s = snapshot({}, { state: TaskState.NEEDS_ATTENTION, controlIntent: "resume" });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(TaskState.QUEUED);
    }
  });

  it("resume on RUNNING clears intent (invalid state)", () => {
    const s = snapshot({}, { state: TaskState.RUNNING, controlIntent: "resume" });
    expect(reconcileRepo(s).kind).toBe("clearControlIntent");
  });

  it("restart on COMPLETED → QUEUED with reset", () => {
    const s = snapshot(
      {},
      {
        state: TaskState.COMPLETED,
        controlIntent: "restart",
        retryCount: 3,
        sessionId: "sess-1",
        containerId: "cont-1",
      },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(TaskState.QUEUED);
      expect(action.statusPatch?.retryCount).toBe(0);
      expect(action.statusPatch?.containerId).toBeNull();
    }
  });

  it("restart on FAILED → QUEUED", () => {
    const s = snapshot({}, { state: TaskState.FAILED, controlIntent: "restart" });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.QUEUED);
  });
});

// ── PENDING ─────────────────────────────────────────────────────────────────

describe("reconcileRepo — PENDING", () => {
  it("with no deps → QUEUED", () => {
    const s = snapshot({}, { state: TaskState.PENDING });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.QUEUED);
  });

  it("with deps → WAITING_ON_DEPS", () => {
    const deps: DependencyObservation[] = [
      { taskId: "dep-1", state: TaskState.RUNNING, blocksParent: false },
    ];
    const s = snapshot({}, { state: TaskState.PENDING }, { dependencies: deps });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.WAITING_ON_DEPS);
  });
});

// ── WAITING_ON_DEPS ─────────────────────────────────────────────────────────

describe("reconcileRepo — WAITING_ON_DEPS", () => {
  it("all deps complete → QUEUED", () => {
    const deps: DependencyObservation[] = [
      { taskId: "dep-1", state: TaskState.COMPLETED, blocksParent: false },
      { taskId: "dep-2", state: TaskState.COMPLETED, blocksParent: false },
    ];
    const s = snapshot({}, { state: TaskState.WAITING_ON_DEPS }, { dependencies: deps });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.QUEUED);
  });

  it("any dep failed → FAILED (cascade)", () => {
    const deps: DependencyObservation[] = [
      { taskId: "dep-1", state: TaskState.FAILED, blocksParent: false },
    ];
    const s = snapshot({}, { state: TaskState.WAITING_ON_DEPS }, { dependencies: deps });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(TaskState.FAILED);
      expect(action.statusPatch?.errorMessage).toContain("dependency");
    }
  });

  it("deps still running → noop", () => {
    const deps: DependencyObservation[] = [
      { taskId: "dep-1", state: TaskState.RUNNING, blocksParent: false },
    ];
    const s = snapshot({}, { state: TaskState.WAITING_ON_DEPS }, { dependencies: deps });
    expect(reconcileRepo(s).kind).toBe("noop");
  });
});

// ── QUEUED ──────────────────────────────────────────────────────────────────

describe("reconcileRepo — QUEUED", () => {
  it("with capacity → requeueForAgent", () => {
    const s = snapshot({}, { state: TaskState.QUEUED });
    expect(reconcileRepo(s).kind).toBe("requeueForAgent");
  });

  it("global saturated → requeueSoon", () => {
    const s = snapshot(
      {},
      { state: TaskState.QUEUED },
      {
        capacity: {
          global: { running: 5, max: 5 },
          repo: { running: 0, max: 2 },
        },
      },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("requeueSoon");
  });

  it("repo saturated → requeueSoon", () => {
    const s = snapshot(
      {},
      { state: TaskState.QUEUED },
      {
        capacity: {
          global: { running: 1, max: 5 },
          repo: { running: 2, max: 2 },
        },
      },
    );
    expect(reconcileRepo(s).kind).toBe("requeueSoon");
  });

  it("off-peak blocked → requeueSoon", () => {
    const s = snapshot(
      { ignoreOffPeak: false },
      { state: TaskState.QUEUED },
      {
        settings: {
          stallThresholdMs: 300_000,
          autoMerge: false,
          cautiousMode: false,
          autoResume: false,
          reviewEnabled: false,
          reviewTrigger: null,
          offPeakOnly: true,
          offPeakActive: false,
          hasReviewSubtask: false,
          maxAutoResumes: 10,
          recentAutoResumeCount: 0,
        },
      },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("requeueSoon");
    expect(action.reason).toBe("off_peak_blocked");
  });

  it("off-peak with ignoreOffPeak → proceeds", () => {
    const s = snapshot(
      { ignoreOffPeak: true },
      { state: TaskState.QUEUED },
      {
        settings: {
          stallThresholdMs: 300_000,
          autoMerge: false,
          cautiousMode: false,
          autoResume: false,
          reviewEnabled: false,
          reviewTrigger: null,
          offPeakOnly: true,
          offPeakActive: false,
          hasReviewSubtask: false,
          maxAutoResumes: 10,
          recentAutoResumeCount: 0,
        },
      },
    );
    expect(reconcileRepo(s).kind).toBe("requeueForAgent");
  });
});

// ── PROVISIONING ────────────────────────────────────────────────────────────

describe("reconcileRepo — PROVISIONING", () => {
  it("pod error → FAILED", () => {
    const s = snapshot(
      {},
      { state: TaskState.PROVISIONING },
      {
        pod: {
          podName: "p1",
          phase: "error",
          lastError: "ImagePullBackOff",
        },
      },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(TaskState.FAILED);
      expect(action.statusPatch?.errorMessage).toBe("ImagePullBackOff");
    }
  });

  it("pod running → noop (worker advances)", () => {
    const s = snapshot(
      {},
      { state: TaskState.PROVISIONING },
      { pod: { podName: "p1", phase: "running", lastError: null } },
    );
    expect(reconcileRepo(s).kind).toBe("noop");
  });
});

// ── RUNNING ─────────────────────────────────────────────────────────────────

describe("reconcileRepo — RUNNING", () => {
  it("PR URL appears → transition to PR_OPENED", () => {
    const s = snapshot(
      {},
      {
        state: TaskState.RUNNING,
        prUrl: "https://github.com/acme/repo/pull/1",
      },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.PR_OPENED);
  });

  it("a PR inherited from the previous run does not promote a freshly queued run", () => {
    const s = snapshot(
      {},
      {
        state: TaskState.RUNNING,
        prUrl: "https://github.com/acme/repo/pull/1",
        prInherited: true,
      },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("noop");
  });

  it("stall detected → FAILED", () => {
    const s = snapshot(
      {},
      { state: TaskState.RUNNING },
      {
        heartbeat: {
          lastActivityAt: new Date(NOW.getTime() - 600_000),
          isStale: true,
          silentForMs: 600_000,
        },
      },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(TaskState.FAILED);
      expect(action.trigger).toBe("stall_detected");
    }
  });

  it("stall detected → FAILED names the silence", () => {
    const s = snapshot(
      {},
      { state: TaskState.RUNNING },
      {
        heartbeat: {
          lastActivityAt: new Date(NOW.getTime() - 572_000),
          isStale: true,
          silentForMs: 572_000,
          staleReason: "silent",
        },
      },
    );
    expect(reconcileRepo(s)).toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
      trigger: "stall_detected",
      reason: "heartbeat_stale",
      statusPatch: { errorMessage: "Agent stalled: no activity for 572s" },
    });
  });

  it("quiet work (issue #1014): silent past the threshold, processes working → healthy", () => {
    const s = snapshot(
      {},
      { state: TaskState.RUNNING },
      {
        pod: { podName: "p1", phase: "running", lastError: null },
        heartbeat: {
          lastActivityAt: new Date(NOW.getTime() - 572_000),
          lastProgressAt: new Date(NOW.getTime() - 20_000),
          isStale: false,
          silentForMs: 572_000,
        },
      },
    );
    expect(reconcileRepo(s)).toEqual({ kind: "noop", reason: "running_healthy" });
  });

  it("processes busy past the quiet-work limit → FAILED, and the message says so", () => {
    const s = snapshot(
      {},
      { state: TaskState.RUNNING },
      {
        heartbeat: {
          lastActivityAt: new Date(NOW.getTime() - 1_800_000),
          lastProgressAt: new Date(NOW.getTime() - 5_000),
          isStale: true,
          silentForMs: 1_800_000,
          staleReason: "quiet_work_limit",
        },
      },
    );
    s.settings = { ...s.settings, stallQuietWorkLimitMs: 1_800_000 };
    expect(reconcileRepo(s)).toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
      trigger: "stall_detected",
      reason: "quiet_work_limit_reached",
      statusPatch: {
        errorMessage:
          "Agent stalled: no output for 1800s. Its processes were still working, past the quiet-work limit of 1800s",
      },
    });
  });

  it("a cancel still wins over quiet work", () => {
    const s = snapshot(
      {},
      { state: TaskState.RUNNING, controlIntent: "cancel" },
      {
        heartbeat: {
          lastActivityAt: new Date(NOW.getTime() - 572_000),
          lastProgressAt: new Date(NOW.getTime() - 20_000),
          isStale: false,
          silentForMs: 572_000,
        },
      },
    );
    expect(reconcileRepo(s)).toMatchObject({ kind: "transition", to: TaskState.CANCELLED });
  });

  it("a dead pod still fails a run that was working quietly", () => {
    const s = snapshot(
      {},
      { state: TaskState.RUNNING },
      {
        pod: { podName: "p1", phase: "terminated", lastError: "OOMKilled" },
        heartbeat: {
          lastActivityAt: new Date(NOW.getTime() - 572_000),
          lastProgressAt: new Date(NOW.getTime() - 20_000),
          isStale: false,
          silentForMs: 572_000,
        },
      },
    );
    expect(reconcileRepo(s)).toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
      trigger: "running_pod_died",
    });
  });

  it("pod died → FAILED", () => {
    const s = snapshot(
      {},
      { state: TaskState.RUNNING },
      { pod: { podName: "p1", phase: "terminated", lastError: "OOMKilled" } },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.FAILED);
  });

  it("healthy → noop", () => {
    const s = snapshot(
      {},
      { state: TaskState.RUNNING },
      {
        pod: { podName: "p1", phase: "running", lastError: null },
        heartbeat: {
          lastActivityAt: new Date(NOW.getTime() - 5000),
          isStale: false,
          silentForMs: 5000,
        },
      },
    );
    expect(reconcileRepo(s).reason).toBe("running_healthy");
  });
});

// ── NEEDS_ATTENTION ─────────────────────────────────────────────────────────

describe("reconcileRepo — NEEDS_ATTENTION", () => {
  it("no intent → noop (awaits user)", () => {
    const s = snapshot({}, { state: TaskState.NEEDS_ATTENTION });
    expect(reconcileRepo(s).kind).toBe("noop");
  });

  const waitingStatus: Partial<RepoRunStatus> = {
    state: TaskState.NEEDS_ATTENTION,
    prUrl: "https://github.com/acme/repo/pull/1",
    prNumber: 1,
    prChecksStatus: "conflicts",
  };

  it("PR merged while it waits → COMPLETED", () => {
    const s = snapshot({}, waitingStatus, { pr: makePr({ merged: true, state: "merged" }) });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(TaskState.COMPLETED);
      expect(action.trigger).toBe("pr_merged");
    }
  });

  it("PR closed while it waits → FAILED", () => {
    const s = snapshot({}, waitingStatus, { pr: makePr({ state: "closed" }) });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.FAILED);
  });

  it("PR still open with conflicts → noop (awaits user, no auto-resume)", () => {
    const s = snapshot({}, waitingStatus, { pr: makePr({ mergeable: false }) });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("noop");
    if (action.kind === "noop") expect(action.reason).toBe("awaiting_user_intent");
  });

  it("a review task's merged PR doesn't move it", () => {
    const s = snapshot({ taskType: "review" }, waitingStatus, {
      pr: makePr({ merged: true, state: "merged" }),
    });
    expect(reconcileRepo(s).kind).toBe("noop");
  });
});

// ── PR_OPENED ───────────────────────────────────────────────────────────────

describe("reconcileRepo — PR_OPENED", () => {
  const openedStatus = (o: Partial<RepoRunStatus> = {}): Partial<RepoRunStatus> => ({
    state: TaskState.PR_OPENED,
    prUrl: "https://github.com/acme/repo/pull/1",
    prNumber: 1,
    ...o,
  });

  it("PR merged → COMPLETED", () => {
    const s = snapshot({}, openedStatus(), { pr: makePr({ merged: true, state: "merged" }) });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.COMPLETED);
  });

  it("PR closed without merge → FAILED", () => {
    const s = snapshot({}, openedStatus(), { pr: makePr({ state: "closed" }) });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.FAILED);
  });

  it("merge conflicts, autoResume on → resumeAgent", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "passing" }), {
      pr: makePr({ mergeable: false, checksStatus: "passing" }),
      settings: {
        stallThresholdMs: 300_000,
        autoMerge: false,
        cautiousMode: false,
        autoResume: true,
        reviewEnabled: false,
        reviewTrigger: null,
        offPeakOnly: false,
        offPeakActive: false,
        hasReviewSubtask: false,
        maxAutoResumes: 10,
        recentAutoResumeCount: 0,
      },
    });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("resumeAgent");
    if (action.kind === "resumeAgent") expect(action.resumeReason).toBe("conflicts");
  });

  it("merge conflicts, autoResume off → NEEDS_ATTENTION", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "passing" }), {
      pr: makePr({ mergeable: false, checksStatus: "passing" }),
    });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.NEEDS_ATTENTION);
  });

  const attachedExecution = {
    runId: "task-1",
    execState: "started" as const,
    attachedBy: "api-1",
    attachLeaseUntil: new Date(NOW.getTime() + 30_000),
    touchedAt: NOW,
  };
  const heartbeatSilentFor = (ms: number) => ({
    lastActivityAt: new Date(NOW.getTime() - ms),
    isStale: false,
    silentForMs: 0,
  });

  it("an attached agent is still working: PR problems wait for it", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "passing" }), {
      pr: makePr({ mergeable: false, checksStatus: "failing" }),
      execution: attachedExecution,
      heartbeat: heartbeatSilentFor(60_000),
    });
    expect(reconcileRepo(s)).toMatchObject({ kind: "noop", reason: "agent_still_running" });
  });

  it.each([
    { name: "auto-merge", over: { autoMerge: true }, action: "autoMergePr" },
    {
      name: "review launch",
      over: { reviewEnabled: true, reviewTrigger: "on_ci_pass" as const },
      action: "launchReview",
    },
  ])("$name waits for an attached agent, then goes ahead", ({ over, action }) => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "pending" }), {
      pr: makePr({ checksStatus: "passing" }),
      execution: attachedExecution,
      heartbeat: heartbeatSilentFor(60_000),
    });
    s.settings = { ...s.settings, ...over };
    expect(reconcileRepo(s)).toMatchObject({ kind: "noop", reason: "agent_still_running" });
    expect(reconcileRepo({ ...s, execution: null }).kind).toBe(action);
  });

  it("an attached agent silent past the stall threshold no longer holds back the PR", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "passing" }), {
      pr: makePr({ mergeable: false, checksStatus: "passing" }),
      execution: attachedExecution,
      heartbeat: heartbeatSilentFor(300_000),
    });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.NEEDS_ATTENTION);
  });

  it("an attached agent working through a silent command still holds the PR", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "passing" }), {
      pr: makePr({ mergeable: false, checksStatus: "failing" }),
      execution: attachedExecution,
      heartbeat: {
        ...heartbeatSilentFor(572_000),
        lastProgressAt: new Date(NOW.getTime() - 20_000),
      },
    });
    s.settings = { ...s.settings, stallQuietWorkLimitMs: 1_800_000 };
    expect(reconcileRepo(s)).toMatchObject({ kind: "noop", reason: "agent_still_running" });
    // Without the allowance, or once the work stopped, the PR is acted on.
    const off = { ...s, settings: { ...s.settings, stallQuietWorkLimitMs: 0 } };
    expect(reconcileRepo(off).reason).not.toBe("agent_still_running");
    const stopped = {
      ...s,
      heartbeat: {
        ...heartbeatSilentFor(900_000),
        lastProgressAt: new Date(NOW.getTime() - 300_000),
      },
    };
    expect(reconcileRepo(stopped).reason).not.toBe("agent_still_running");
  });

  it("an attached agent with no recorded activity does not hold back the PR", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "passing" }), {
      pr: makePr({ mergeable: false, checksStatus: "passing" }),
      execution: attachedExecution,
    });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.NEEDS_ATTENTION);
  });

  it("an attached agent does not hold back a merged PR", () => {
    const s = snapshot({}, openedStatus(), {
      pr: makePr({ merged: true, state: "closed" }),
      execution: attachedExecution,
      heartbeat: heartbeatSilentFor(0),
    });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.COMPLETED);
  });

  it("CI just started failing, autoResume → resumeAgent(ci_failure)", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "passing" }), {
      pr: makePr({ checksStatus: "failing" }),
      settings: {
        stallThresholdMs: 300_000,
        autoMerge: false,
        cautiousMode: false,
        autoResume: true,
        reviewEnabled: false,
        reviewTrigger: null,
        offPeakOnly: false,
        offPeakActive: false,
        hasReviewSubtask: false,
        maxAutoResumes: 10,
        recentAutoResumeCount: 0,
      },
    });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("resumeAgent");
    if (action.kind === "resumeAgent") expect(action.resumeReason).toBe("ci_failure");
  });

  it("CI just passed + on_ci_pass review → launchReview", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "pending" }), {
      pr: makePr({ checksStatus: "passing" }),
      settings: {
        stallThresholdMs: 300_000,
        autoMerge: false,
        cautiousMode: false,
        autoResume: false,
        reviewEnabled: true,
        reviewTrigger: "on_ci_pass",
        offPeakOnly: false,
        offPeakActive: false,
        hasReviewSubtask: false,
        maxAutoResumes: 10,
        recentAutoResumeCount: 0,
      },
    });
    expect(reconcileRepo(s).kind).toBe("launchReview");
  });

  it("first PR detection + on_pr review → launchReview", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: null }), {
      pr: makePr(),
      settings: {
        stallThresholdMs: 300_000,
        autoMerge: false,
        cautiousMode: false,
        autoResume: false,
        reviewEnabled: true,
        reviewTrigger: "on_pr",
        offPeakOnly: false,
        offPeakActive: false,
        hasReviewSubtask: false,
        maxAutoResumes: 10,
        recentAutoResumeCount: 0,
      },
    });
    expect(reconcileRepo(s).kind).toBe("launchReview");
  });

  it("auto-merge when CI passing and no subtasks blocking", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "passing" }), {
      pr: makePr({ checksStatus: "passing" }),
      settings: {
        stallThresholdMs: 300_000,
        autoMerge: true,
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
    });
    expect(reconcileRepo(s).kind).toBe("autoMergePr");
  });

  it("does not auto-merge in cautiousMode", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "passing" }), {
      pr: makePr({ checksStatus: "passing" }),
      settings: {
        stallThresholdMs: 300_000,
        autoMerge: true,
        cautiousMode: true,
        autoResume: false,
        reviewEnabled: false,
        reviewTrigger: null,
        offPeakOnly: false,
        offPeakActive: false,
        hasReviewSubtask: false,
        maxAutoResumes: 10,
        recentAutoResumeCount: 0,
      },
    });
    expect(reconcileRepo(s).kind).not.toBe("autoMergePr");
  });

  it("does not auto-merge when blocking subtasks incomplete", () => {
    const blockingSubs: DependencyObservation[] = [
      { taskId: "rev-1", state: TaskState.RUNNING, blocksParent: true },
    ];
    const s = snapshot({}, openedStatus({ prChecksStatus: "passing" }), {
      pr: makePr({ checksStatus: "passing" }),
      blockingSubtasks: blockingSubs,
      settings: {
        stallThresholdMs: 300_000,
        autoMerge: true,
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
    });
    expect(reconcileRepo(s).kind).not.toBe("autoMergePr");
  });

  it("review changes_requested, autoResume → resumeAgent(review)", () => {
    const s = snapshot({}, openedStatus({ prReviewStatus: "none" }), {
      pr: makePr({ reviewStatus: "changes_requested" }),
      settings: {
        stallThresholdMs: 300_000,
        autoMerge: false,
        cautiousMode: false,
        autoResume: true,
        reviewEnabled: false,
        reviewTrigger: null,
        offPeakOnly: false,
        offPeakActive: false,
        hasReviewSubtask: false,
        maxAutoResumes: 10,
        recentAutoResumeCount: 0,
      },
    });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("resumeAgent");
    if (action.kind === "resumeAgent") expect(action.resumeReason).toBe("review");
  });

  it("pr_status_refresh emits patchStatus when fields drift", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: "pending", prState: "open" }), {
      pr: makePr({ checksStatus: "pending", state: "open", reviewStatus: "pending" }),
    });
    const action = reconcileRepo(s);
    expect(action.kind).toBe("patchStatus");
    if (action.kind === "patchStatus") {
      expect(action.statusPatch.prReviewStatus).toBe("pending");
    }
  });

  it("pr steady state → noop", () => {
    const s = snapshot(
      {},
      openedStatus({
        prChecksStatus: "pending",
        prReviewStatus: "pending",
        prState: "open",
      }),
      {
        pr: makePr({
          checksStatus: "pending",
          state: "open",
          reviewStatus: "pending",
        }),
      },
    );
    expect(reconcileRepo(s).kind).toBe("noop");
  });

  it("PR not yet available → noop (pr-watcher still populating)", () => {
    const s = snapshot({}, openedStatus({ prChecksStatus: null }), { pr: null });
    expect(reconcileRepo(s).reason).toBe("pr_info_not_yet_available");
  });
});

// ── FAILED ──────────────────────────────────────────────────────────────────

describe("reconcileRepo — FAILED", () => {
  it("no PR → noop (terminal without retry intent)", () => {
    const s = snapshot({}, { state: TaskState.FAILED });
    expect(reconcileRepo(s).kind).toBe("noop");
  });

  it("with PR that merged → COMPLETED", () => {
    const s = snapshot(
      {},
      {
        state: TaskState.FAILED,
        prUrl: "https://github.com/acme/repo/pull/1",
        prNumber: 1,
      },
      { pr: makePr({ merged: true, state: "merged" }) },
    );
    const action = reconcileRepo(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") expect(action.to).toBe(TaskState.COMPLETED);
  });

  it("with closed PR already failed → noop (no double-fail)", () => {
    const s = snapshot(
      {},
      {
        state: TaskState.FAILED,
        prUrl: "https://github.com/acme/repo/pull/1",
        prNumber: 1,
      },
      { pr: makePr({ state: "closed" }) },
    );
    expect(reconcileRepo(s).kind).toBe("noop");
  });
});

// ── Terminal states ─────────────────────────────────────────────────────────

describe("reconcileRepo — terminal states", () => {
  it("COMPLETED is a no-op", () => {
    const s = snapshot({}, { state: TaskState.COMPLETED });
    expect(reconcileRepo(s).kind).toBe("noop");
  });

  it("CANCELLED without intent is a no-op", () => {
    const s = snapshot({}, { state: TaskState.CANCELLED });
    expect(reconcileRepo(s).kind).toBe("noop");
  });
});

// ── Non-coding task types never drive PR-reactive actions ───────────────────

describe("reconcileRepo — non-coding task types", () => {
  const autoMergeReadySettings = {
    stallThresholdMs: 300_000,
    autoMerge: true,
    cautiousMode: false,
    autoResume: true,
    reviewEnabled: true,
    reviewTrigger: "on_ci_pass" as const,
    offPeakOnly: false,
    offPeakActive: false,
    hasReviewSubtask: false,
    maxAutoResumes: 10,
    recentAutoResumeCount: 0,
  };

  it("sanity: coding task with the same inputs DOES auto-merge", () => {
    // Paired positive test — if this breaks, the negative tests below are
    // passing for the wrong reason.
    const s = snapshot(
      { taskType: "coding" },
      {
        state: TaskState.PR_OPENED,
        prUrl: "https://github.com/acme/repo/pull/1",
        prNumber: 1,
        prChecksStatus: "passing",
      },
      {
        pr: makePr({ checksStatus: "passing", headSha: "reviewed", headApproved: true }),
        settings: autoMergeReadySettings,
      },
    );
    expect(reconcileRepo(s).kind).toBe("autoMergePr");
  });

  it("pr_review with leaked prUrl + passing CI does NOT auto-merge (PR_OPENED)", () => {
    // Regression guard for the external-PR-review bug: an external-review task
    // whose prUrl points at someone else's PR must never trigger auto-merge,
    // even if all the surface gates (autoMerge, CI, no blocking subtasks) line up.
    const s = snapshot(
      { taskType: "review" },
      {
        state: TaskState.PR_OPENED,
        prUrl: "https://github.com/acme/repo/pull/1",
        prNumber: 1,
        prChecksStatus: "passing",
      },
      {
        pr: makePr({ checksStatus: "passing", headSha: "reviewed", headApproved: true }),
        settings: autoMergeReadySettings,
      },
    );
    const action = reconcileRepo(s);
    expect(action.kind).not.toBe("autoMergePr");
    expect(action.kind).not.toBe("launchReview");
    expect(action.kind).not.toBe("resumeAgent");
  });

  it("pr_review with leaked prUrl does NOT launchReview on CI pass", () => {
    const s = snapshot(
      { taskType: "review" },
      {
        state: TaskState.PR_OPENED,
        prUrl: "https://github.com/acme/repo/pull/1",
        prNumber: 1,
        prChecksStatus: null,
      },
      {
        pr: makePr({ checksStatus: "passing", headSha: "reviewed", headApproved: true }),
        settings: autoMergeReadySettings,
      },
    );
    expect(reconcileRepo(s).kind).not.toBe("launchReview");
  });

  it("pr_review RUNNING with leaked prUrl does NOT promote to PR_OPENED", () => {
    // decideRunning must not inherit the PR lifecycle for non-coding types.
    const s = snapshot(
      { taskType: "review" },
      {
        state: TaskState.RUNNING,
        prUrl: "https://github.com/acme/repo/pull/1",
        prNumber: 1,
        lastActivityAt: NOW,
      },
    );
    const action = reconcileRepo(s);
    if (action.kind === "transition") {
      expect(action.to).not.toBe(TaskState.PR_OPENED);
    }
  });

  it("review subtask with leaked prUrl does NOT auto-merge", () => {
    // Same guard protects internal review subtasks too — defence in depth,
    // in case the snapshot loader ever regresses and populates PR state.
    const s = snapshot(
      { taskType: "review", parentTaskId: "parent-1", blocksParent: true },
      {
        state: TaskState.PR_OPENED,
        prUrl: "https://github.com/acme/repo/pull/1",
        prNumber: 1,
        prChecksStatus: "passing",
      },
      {
        pr: makePr({ checksStatus: "passing", headSha: "reviewed", headApproved: true }),
        settings: autoMergeReadySettings,
      },
    );
    expect(reconcileRepo(s).kind).not.toBe("autoMergePr");
  });

  it("pr_review FAILED with open PR does NOT auto-merge on recovery", () => {
    // FAILED with an open PR still passes through decideFromPrStatus — ensure
    // the non-coding guard covers that path too.
    const s = snapshot(
      { taskType: "review" },
      {
        state: TaskState.FAILED,
        prUrl: "https://github.com/acme/repo/pull/1",
        prNumber: 1,
        prChecksStatus: "passing",
      },
      {
        pr: makePr({ checksStatus: "passing", headSha: "reviewed", headApproved: true }),
        settings: autoMergeReadySettings,
      },
    );
    expect(reconcileRepo(s).kind).not.toBe("autoMergePr");
  });
});

// ── Local tasks (owner's machine via the Optio Local daemon) ────────────────

describe("reconcileRepo — local tasks", () => {
  it("requeues a queued local task for the worker regardless of capacity or off-peak", () => {
    const action = reconcileRepo(
      snapshot(
        { runTarget: "local" },
        { state: TaskState.QUEUED },
        {
          capacity: { global: { running: 5, max: 5 }, repo: { running: 2, max: 2 } },
          settings: {
            stallThresholdMs: 300_000,
            autoMerge: false,
            cautiousMode: false,
            autoResume: false,
            reviewEnabled: false,
            reviewTrigger: null,
            offPeakOnly: true,
            offPeakActive: false,
            hasReviewSubtask: false,
            maxAutoResumes: 10,
            recentAutoResumeCount: 0,
          },
        },
      ),
    );
    expect(action.kind).toBe("requeueForAgent");
    expect(action.reason).toBe("queued_local_run");
  });

  it("never stall-fails a running local task", () => {
    const action = reconcileRepo(
      snapshot(
        { runTarget: "local" },
        { state: TaskState.RUNNING },
        {
          heartbeat: {
            lastActivityAt: new Date(NOW.getTime() - 3_600_000),
            isStale: true,
            silentForMs: 3_600_000,
          },
        },
      ),
    );
    expect(action).toEqual({ kind: "noop", reason: "running_local" });
  });

  it("still promotes a running local task to pr_opened once a PR URL lands", () => {
    const action = reconcileRepo(
      snapshot(
        { runTarget: "local" },
        { state: TaskState.RUNNING, prUrl: "https://github.com/acme/repo/pull/7" },
      ),
    );
    expect(action).toMatchObject({ kind: "transition", to: TaskState.PR_OPENED });
  });
});

describe("review precedence over auto-merge", () => {
  function ready(pr: Partial<PrStatus> = {}, autoResume = false) {
    const s = snapshot(
      {},
      {
        state: TaskState.PR_OPENED,
        prNumber: 1,
        prUrl: "https://gitlab.com/acme/repo/-/merge_requests/1",
        prChecksStatus: "passing",
      },
      { pr: makePr({ checksStatus: "passing", ...pr }) },
    );
    s.settings = { ...s.settings, autoMerge: true, autoResume };
    return reconcileRepo(s);
  }
  it("resumes the review rather than repeatedly trying to merge", () => {
    expect(ready({ reviewStatus: "changes_requested" }, true)).toMatchObject({
      kind: "resumeAgent",
      resumeReason: "review",
    });
  });
  it("requests attention when review auto-resumption is disabled", () => {
    expect(ready({ reviewStatus: "changes_requested" })).toMatchObject({
      kind: "transition",
      to: TaskState.NEEDS_ATTENTION,
    });
  });
  it.each([{ draft: true }, { mergeable: false }])(
    "does not attempt to merge an ineligible PR %j",
    (pr) => {
      expect(ready(pr).kind).not.toBe("autoMergePr");
    },
  );
  it("still merges an eligible passing PR", () => {
    expect(ready()).toMatchObject({ kind: "autoMergePr" });
  });
});

describe("reconcileRepo — changes-requested review identity", () => {
  const openedStatus = (o: Partial<RepoRunStatus> = {}): Partial<RepoRunStatus> => ({
    state: TaskState.PR_OPENED,
    prUrl: "https://github.com/acme/repo/pull/1",
    prNumber: 1,
    ...o,
  });
  const autoResumeOn = {
    stallThresholdMs: 300_000,
    autoMerge: false,
    cautiousMode: false,
    autoResume: true,
    reviewEnabled: false,
    reviewTrigger: null,
    offPeakOnly: false,
    offPeakActive: false,
    hasReviewSubtask: false,
    maxAutoResumes: 10,
    recentAutoResumeCount: 0,
  };

  it("resumes when a new changes-requested review has a newer id", () => {
    const s = snapshot(
      {},
      openedStatus({
        prReviewStatus: "changes_requested",
        prReviewSeenId: "100",
        prReviewComments: "Fix",
      }),
      {
        pr: makePr({
          reviewStatus: "changes_requested",
          changesRequestedReviewId: "101",
          latestReviewComments: "Fix",
        }),
        settings: autoResumeOn,
      },
    );
    expect(reconcileRepo(s)).toMatchObject({
      kind: "resumeAgent",
      resumeReason: "review",
      statusPatch: {
        prReviewStatus: "changes_requested",
        prReviewSeenId: "101",
      },
    });
  });

  it("resumes for a new reviewer's request on the same commit (newer id)", () => {
    const s = snapshot(
      {},
      openedStatus({ prReviewStatus: "changes_requested", prReviewSeenId: "100" }),
      {
        pr: makePr({
          reviewStatus: "changes_requested",
          changesRequestedReviewId: "101",
          headSha: "head-1",
        }),
        settings: autoResumeOn,
      },
    );
    expect(reconcileRepo(s)).toMatchObject({
      kind: "resumeAgent",
      resumeReason: "review",
      statusPatch: { prReviewSeenId: "101" },
    });
  });

  it("does not resume when the same review is still open, even if the PR head moved", () => {
    const s = snapshot(
      {},
      openedStatus({ prReviewStatus: "changes_requested", prReviewSeenId: "100" }),
      {
        pr: makePr({
          reviewStatus: "changes_requested",
          changesRequestedReviewId: "100",
          headSha: "head-2",
        }),
        settings: autoResumeOn,
      },
    );
    expect(reconcileRepo(s).kind).not.toBe("resumeAgent");
  });

  it("fires once for a legacy row with NULL seen id, then persists the live id", () => {
    const s = snapshot(
      {},
      openedStatus({ prReviewStatus: "changes_requested", prReviewSeenId: null }),
      {
        pr: makePr({
          reviewStatus: "changes_requested",
          changesRequestedReviewId: "101",
        }),
        settings: autoResumeOn,
      },
    );
    expect(reconcileRepo(s)).toMatchObject({
      kind: "resumeAgent",
      resumeReason: "review",
      statusPatch: {
        prReviewStatus: "changes_requested",
        prReviewSeenId: "101",
      },
    });
  });

  it("fires once for a legacy NULL seen id when autoResume is off", () => {
    const s = snapshot(
      {},
      openedStatus({ prReviewStatus: "changes_requested", prReviewSeenId: null }),
      {
        pr: makePr({
          reviewStatus: "changes_requested",
          changesRequestedReviewId: "101",
        }),
        settings: { ...autoResumeOn, autoResume: false },
      },
    );
    expect(reconcileRepo(s)).toMatchObject({
      kind: "transition",
      to: TaskState.NEEDS_ATTENTION,
      statusPatch: {
        prReviewStatus: "changes_requested",
        prReviewSeenId: "101",
      },
    });
  });

  it("resumes and persists the id on a status edge", () => {
    const s = snapshot({}, openedStatus({ prReviewStatus: "approved", prReviewSeenId: "100" }), {
      pr: makePr({
        reviewStatus: "changes_requested",
        changesRequestedReviewId: "101",
      }),
      settings: autoResumeOn,
    });
    expect(reconcileRepo(s)).toMatchObject({
      kind: "resumeAgent",
      resumeReason: "review",
      statusPatch: {
        prReviewStatus: "changes_requested",
        prReviewSeenId: "101",
      },
    });
  });

  it.each(["99", "100"])("does not replay review %s after an empty poll", (id) => {
    const s = snapshot({}, openedStatus({ prReviewStatus: "none", prReviewSeenId: "100" }), {
      pr: makePr({ reviewStatus: "changes_requested", changesRequestedReviewId: id }),
      settings: autoResumeOn,
    });
    const action = reconcileRepo(s);
    expect(action).toMatchObject({
      kind: "patchStatus",
      statusPatch: { prReviewStatus: "changes_requested" },
    });
    if (action.kind === "patchStatus")
      expect(action.statusPatch).not.toHaveProperty("prReviewSeenId");
  });

  it("does not resume when the live review id decreases", () => {
    const s = snapshot(
      {},
      openedStatus({ prReviewStatus: "changes_requested", prReviewSeenId: "200" }),
      {
        pr: makePr({
          reviewStatus: "changes_requested",
          changesRequestedReviewId: "150",
        }),
        settings: autoResumeOn,
      },
    );
    const action = reconcileRepo(s);
    expect(action.kind).not.toBe("resumeAgent");
    expect(action).not.toMatchObject({ kind: "transition" });
    if (action.kind === "patchStatus") {
      expect(action.statusPatch).not.toHaveProperty("prReviewSeenId");
    }
  });

  it("does not resume when the latest change request is dismissed, and keeps the stored id", () => {
    for (const live of ["approved", "pending", "none"] as const) {
      const s = snapshot(
        {},
        openedStatus({ prReviewStatus: "changes_requested", prReviewSeenId: "200" }),
        {
          pr: makePr({ reviewStatus: live, changesRequestedReviewId: null }),
          settings: autoResumeOn,
        },
      );
      const action = reconcileRepo(s);
      expect(action.kind).not.toBe("resumeAgent");
      expect(action).not.toMatchObject({ kind: "transition" });
      expect(action).toMatchObject({
        kind: "patchStatus",
        statusPatch: expect.objectContaining({ prReviewStatus: live }),
      });
      if (action.kind === "patchStatus") {
        expect(action.statusPatch).not.toHaveProperty("prReviewSeenId");
      }
    }
  });

  it("is conservative for non-numeric review ids: status edge only", () => {
    const steady = snapshot(
      {},
      openedStatus({ prReviewStatus: "changes_requested", prReviewSeenId: "review-a" }),
      {
        pr: makePr({
          reviewStatus: "changes_requested",
          changesRequestedReviewId: "review-b",
        }),
        settings: autoResumeOn,
      },
    );
    expect(reconcileRepo(steady).kind).not.toBe("resumeAgent");

    const first = snapshot(
      {},
      openedStatus({ prReviewStatus: "changes_requested", prReviewSeenId: null }),
      {
        pr: makePr({
          reviewStatus: "changes_requested",
          changesRequestedReviewId: "review-a",
        }),
        settings: autoResumeOn,
      },
    );
    expect(reconcileRepo(first)).toMatchObject({
      kind: "resumeAgent",
      statusPatch: { prReviewSeenId: "review-a" },
    });
  });

  it("does not resume when headSha changes but review status is not changes_requested", () => {
    const s = snapshot({}, openedStatus({ prReviewStatus: "approved", prReviewSeenId: "100" }), {
      pr: makePr({ reviewStatus: "approved", headSha: "new-sha" }),
      settings: autoResumeOn,
    });
    expect(reconcileRepo(s).kind).not.toBe("resumeAgent");
  });

  it("requests attention and persists the new review id when autoResume is off", () => {
    const s = snapshot(
      {},
      openedStatus({ prReviewStatus: "changes_requested", prReviewSeenId: "100" }),
      {
        pr: makePr({
          reviewStatus: "changes_requested",
          changesRequestedReviewId: "101",
          latestReviewComments: "Fix again",
        }),
        settings: { ...autoResumeOn, autoResume: false },
      },
    );
    expect(reconcileRepo(s)).toMatchObject({
      kind: "transition",
      to: TaskState.NEEDS_ATTENTION,
      statusPatch: {
        prReviewStatus: "changes_requested",
        prReviewSeenId: "101",
        prReviewComments: "Fix again",
      },
    });
  });

  it("updates or clears stored review comments through the status patch", () => {
    const updated = snapshot(
      {},
      openedStatus({
        prReviewStatus: "changes_requested",
        prReviewSeenId: "100",
        prReviewComments: "old",
      }),
      {
        pr: makePr({
          reviewStatus: "changes_requested",
          changesRequestedReviewId: "100",
          latestReviewComments: "new",
        }),
        settings: autoResumeOn,
      },
    );
    expect(reconcileRepo(updated)).toMatchObject({
      kind: "patchStatus",
      statusPatch: { prReviewComments: "new" },
    });

    const cleared = snapshot(
      {},
      openedStatus({
        prReviewStatus: "approved",
        prReviewSeenId: "100",
        prReviewComments: "old",
      }),
      {
        pr: makePr({
          reviewStatus: "approved",
          latestReviewComments: null,
        }),
        settings: autoResumeOn,
      },
    );
    expect(reconcileRepo(cleared)).toMatchObject({
      kind: "patchStatus",
      statusPatch: expect.objectContaining({ prReviewComments: null }),
    });
  });
});
