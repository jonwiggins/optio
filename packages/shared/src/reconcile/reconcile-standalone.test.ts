import { CODEX_APP_SERVER_ERROR } from "../error-classifier.js";
import { describe, it, expect } from "vitest";
import { reconcileStandalone } from "./reconcile-standalone.js";
import type { WorldSnapshot, StandaloneRunSpec, StandaloneRunStatus, Run } from "./types.js";
import { WorkflowRunState } from "../types/workflow.js";

// ── Test fixtures ───────────────────────────────────────────────────────────

const NOW = new Date("2026-04-17T12:00:00Z");

function makeSpec(overrides: Partial<StandaloneRunSpec> = {}): StandaloneRunSpec {
  return {
    workflowId: "wf-1",
    workflowEnabled: true,
    agentRuntime: "claude-code",
    promptRendered: "do the thing",
    params: null,
    maxConcurrent: 5,
    maxRetries: 3,
    workspaceId: "ws-1",
    runTarget: "cluster",
    ...overrides,
  };
}

function makeStatus(overrides: Partial<StandaloneRunStatus> = {}): StandaloneRunStatus {
  return {
    state: WorkflowRunState.QUEUED,
    costUsd: null,
    errorMessage: null,
    sessionId: null,
    podName: null,
    retryCount: 0,
    startedAt: null,
    finishedAt: null,
    controlIntent: null,
    reconcileBackoffUntil: null,
    reconcileAttempts: 0,
    updatedAt: new Date(NOW.getTime() - 1000),
    ...overrides,
  };
}

function snapshot(
  spec: Partial<StandaloneRunSpec>,
  status: Partial<StandaloneRunStatus>,
  extras: Partial<WorldSnapshot> = {},
): WorldSnapshot {
  const run: Run = {
    kind: "standalone",
    ref: { kind: "standalone", id: "run-1" },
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
      maxAutoResumes: 0,
      recentAutoResumeCount: 0,
    },
    readErrors: [],
    ...extras,
  };
}

// ── Backoff ─────────────────────────────────────────────────────────────────

describe("reconcileStandalone — backoff", () => {
  it("noops when reconcile_backoff_until is in the future", () => {
    const s = snapshot(
      {},
      {
        state: WorkflowRunState.RUNNING,
        reconcileBackoffUntil: new Date(NOW.getTime() + 60_000),
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("noop");
    expect(action.reason).toBe("reconcile_backoff_active");
  });

  it("proceeds when backoff has expired", () => {
    const s = snapshot(
      {},
      {
        state: WorkflowRunState.QUEUED,
        reconcileBackoffUntil: new Date(NOW.getTime() - 1000),
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("enqueueAgent");
  });
});

// ── World-read failures ─────────────────────────────────────────────────────

describe("reconcileStandalone — world-read failures", () => {
  it("defers with backoff when snapshot has read errors", () => {
    const s = snapshot(
      {},
      { state: WorkflowRunState.RUNNING },
      { readErrors: [{ source: "pod", message: "k8s timeout" }] },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("deferWithBackoff");
    if (action.kind === "deferWithBackoff") {
      expect(action.untilMs).toBeGreaterThan(NOW.getTime());
      expect(action.reason).toBe("world_read_failed:pod");
    }
  });
});

// ── Intent ──────────────────────────────────────────────────────────────────

describe("reconcileStandalone — control intent", () => {
  it("cancel from QUEUED transitions to FAILED with the retry budget exhausted", () => {
    const s = snapshot(
      { maxRetries: 3 },
      { state: WorkflowRunState.QUEUED, controlIntent: "cancel" },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(WorkflowRunState.FAILED);
      expect(action.clearControlIntent).toBe(true);
      expect(action.statusPatch?.errorMessage).toBe("Cancelled by user");
      // Exhausted budget is what keeps decideFailed from auto-retrying the
      // cancelled run back to QUEUED on the next pass.
      expect(action.statusPatch?.retryCount).toBe(3);
    }
  });

  it("cancel from RUNNING transitions to FAILED", () => {
    const s = snapshot({}, { state: WorkflowRunState.RUNNING, controlIntent: "cancel" });
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(WorkflowRunState.FAILED);
      expect(action.statusPatch?.retryCount).toBe(3);
    }
  });

  it("cancel never lowers a retryCount already above maxRetries", () => {
    const s = snapshot(
      { maxRetries: 1 },
      { state: WorkflowRunState.RUNNING, controlIntent: "cancel", retryCount: 4 },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.statusPatch?.retryCount).toBe(4);
    }
  });

  it("a cancelled run (FAILED, budget exhausted, no intent) is left alone", () => {
    // The post-cancel shape both cancel paths write: FAILED + "Cancelled by
    // user" + retryCount == maxRetries. decideFailed must NOT auto-retry it.
    const s = snapshot(
      { maxRetries: 3 },
      {
        state: WorkflowRunState.FAILED,
        errorMessage: "Cancelled by user",
        retryCount: 3,
        finishedAt: NOW,
      },
    );
    const action = reconcileStandalone(s);
    expect(action).toEqual({ kind: "noop", reason: "failed_no_retry_intent" });
  });

  it("cancel on terminal COMPLETED clears intent without transitioning", () => {
    const s = snapshot({}, { state: WorkflowRunState.COMPLETED, controlIntent: "cancel" });
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("clearControlIntent");
  });

  it("retry from FAILED with retries remaining → QUEUED", () => {
    const s = snapshot(
      { maxRetries: 3 },
      {
        state: WorkflowRunState.FAILED,
        controlIntent: "retry",
        retryCount: 1,
        errorMessage: "transient error",
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(WorkflowRunState.QUEUED);
      expect(action.statusPatch?.errorMessage).toBeNull();
      expect(action.statusPatch?.retryCount).toBe(2);
      expect(action.clearControlIntent).toBe(true);
    }
  });

  it("retry exhausted clears intent without transitioning", () => {
    const s = snapshot(
      { maxRetries: 3 },
      {
        state: WorkflowRunState.FAILED,
        controlIntent: "retry",
        retryCount: 3,
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("clearControlIntent");
    expect(action.reason).toBe("intent_retry_exhausted");
  });

  it("retry from non-FAILED state clears intent (invalid)", () => {
    const s = snapshot({}, { state: WorkflowRunState.RUNNING, controlIntent: "retry" });
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("clearControlIntent");
  });

  it("resume/restart on standalone clears intent (unsupported)", () => {
    const resumeS = snapshot({}, { state: WorkflowRunState.RUNNING, controlIntent: "resume" });
    const restartS = snapshot({}, { state: WorkflowRunState.FAILED, controlIntent: "restart" });
    expect(reconcileStandalone(resumeS).kind).toBe("clearControlIntent");
    expect(reconcileStandalone(restartS).kind).toBe("clearControlIntent");
  });
});

// ── QUEUED ──────────────────────────────────────────────────────────────────

describe("reconcileStandalone — QUEUED", () => {
  it("enqueues agent when capacity is available", () => {
    const action = reconcileStandalone(snapshot({}, {}));
    expect(action.kind).toBe("enqueueAgent");
  });

  it("fails when workflow is disabled", () => {
    const s = snapshot({ workflowEnabled: false }, {});
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(WorkflowRunState.FAILED);
      expect(action.statusPatch?.errorMessage).toBe("Workflow is disabled");
    }
  });

  it("fails a disabled workflow even while a provisioning retry deadline is pending", () => {
    const s = snapshot(
      { workflowEnabled: false },
      {
        provisioningRetryCount: 1,
        provisioningRetryAfter: new Date(NOW.getTime() + 30_000),
      },
    );
    expect(reconcileStandalone(s)).toMatchObject({
      kind: "transition",
      to: WorkflowRunState.FAILED,
      trigger: "workflow_disabled",
      reason: "workflow_disabled",
      statusPatch: { errorMessage: "Workflow is disabled" },
    });
  });

  it("requeues when global capacity is saturated", () => {
    const s = snapshot({}, {}, { capacity: { global: { running: 5, max: 5 } } });
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("requeueSoon");
    if (action.kind === "requeueSoon") {
      expect(action.delayMs).toBeGreaterThanOrEqual(10_000);
      expect(action.reason).toContain("global_capacity_saturated");
    }
  });

  it("requeues when per-workflow capacity is saturated", () => {
    const s = snapshot(
      {},
      {},
      {
        capacity: {
          global: { running: 1, max: 5 },
          repo: { running: 2, max: 2 },
        },
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("requeueSoon");
    if (action.kind === "requeueSoon") {
      expect(action.reason).toContain("workflow_capacity_saturated");
    }
  });

  it("a provisioning retry not due yet waits until retry_after", () => {
    const s = snapshot(
      {},
      {
        provisioningRetryCount: 1,
        provisioningRetryAfter: new Date(NOW.getTime() + 30_000),
      },
      { capacity: { global: { running: 5, max: 5 } } },
    );
    const action = reconcileStandalone(s);
    expect(action).toMatchObject({
      kind: "requeueSoon",
      delayMs: 30_000,
      reason: "provisioning_retry_wait",
    });
  });

  it("a provisioning retry that is due enqueues the run", () => {
    const s = snapshot(
      {},
      {
        provisioningRetryCount: 1,
        provisioningRetryAfter: new Date(NOW.getTime() - 1_000),
      },
    );
    expect(reconcileStandalone(s).kind).toBe("enqueueAgent");
  });
});

// ── RUNNING ─────────────────────────────────────────────────────────────────

describe("reconcileStandalone — RUNNING", () => {
  it("noops when agent is healthy", () => {
    const s = snapshot(
      {},
      {
        state: WorkflowRunState.RUNNING,
        startedAt: new Date(NOW.getTime() - 30_000),
      },
      {
        pod: { podName: "p1", phase: "running", lastError: null },
        heartbeat: {
          lastActivityAt: new Date(NOW.getTime() - 5000),
          isStale: false,
          silentForMs: 5000,
        },
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("noop");
    expect(action.reason).toBe("running_healthy");
  });

  it("transitions to COMPLETED when finishedAt is set without error", () => {
    const s = snapshot(
      {},
      {
        state: WorkflowRunState.RUNNING,
        finishedAt: NOW,
        errorMessage: null,
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(WorkflowRunState.COMPLETED);
    }
  });

  it("transitions to FAILED when finishedAt is set with error", () => {
    const s = snapshot(
      {},
      {
        state: WorkflowRunState.RUNNING,
        finishedAt: NOW,
        errorMessage: "agent crashed",
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(WorkflowRunState.FAILED);
    }
  });

  it("transitions to FAILED when heartbeat is stale", () => {
    const s = snapshot(
      {},
      { state: WorkflowRunState.RUNNING },
      {
        heartbeat: {
          lastActivityAt: new Date(NOW.getTime() - 600_000),
          isStale: true,
          silentForMs: 600_000,
        },
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(WorkflowRunState.FAILED);
      expect(action.trigger).toBe("stall_detected");
      expect(action.statusPatch?.errorMessage).toContain("stalled");
    }
  });

  it("transitions to FAILED when pod is terminated", () => {
    const s = snapshot(
      {},
      { state: WorkflowRunState.RUNNING },
      {
        pod: {
          podName: "p1",
          phase: "terminated",
          lastError: "OOMKilled",
        },
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(WorkflowRunState.FAILED);
      expect(action.statusPatch?.errorMessage).toBe("OOMKilled");
    }
  });

  it("transitions to FAILED when pod is in error phase", () => {
    const s = snapshot(
      {},
      { state: WorkflowRunState.RUNNING },
      {
        pod: { podName: "p1", phase: "error", lastError: null },
      },
    );
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.statusPatch?.errorMessage).toBe("Pod error");
    }
  });
});

// ── Terminal states ─────────────────────────────────────────────────────────

describe("reconcileStandalone — terminal states", () => {
  it.each(["cluster", "local"] as const)(
    "preserves a Codex sign-in failure after a Job is set to %s until explicit retry",
    (runTarget) => {
      const failed = {
        state: WorkflowRunState.FAILED,
        errorMessage: "AgentCredentialError: " + CODEX_APP_SERVER_ERROR,
      };
      expect(reconcileStandalone(snapshot({ runTarget }, failed))).toMatchObject({
        kind: "noop",
        reason: "codex_sign_in",
      });
      expect(
        reconcileStandalone(snapshot({ runTarget }, { ...failed, controlIntent: "retry" })),
      ).toMatchObject({ kind: "transition", to: WorkflowRunState.QUEUED });
    },
  );

  it("COMPLETED is a no-op", () => {
    const s = snapshot({}, { state: WorkflowRunState.COMPLETED });
    expect(reconcileStandalone(s).kind).toBe("noop");
  });

  it("FAILED noops when retries exhausted", () => {
    const s = snapshot({ maxRetries: 3 }, { state: WorkflowRunState.FAILED, retryCount: 3 });
    expect(reconcileStandalone(s).kind).toBe("noop");
  });
});

// ── Auto-retry on FAILED ────────────────────────────────────────────────────

describe("reconcileStandalone — auto-retry on FAILED", () => {
  it("leaves an MCP conflict for the user even when the Job has retries left", () => {
    const failed = {
      state: WorkflowRunState.FAILED,
      errorMessage:
        "Duplicate MCP name from global MCP server and connection. Rename one in Connections or turn one off for this work.",
    };
    expect(reconcileStandalone(snapshot({ maxRetries: 3 }, failed))).toMatchObject({
      kind: "noop",
    });
    expect(
      reconcileStandalone(snapshot({ maxRetries: 3 }, { ...failed, controlIntent: "retry" })),
    ).toMatchObject({
      kind: "transition",
      to: WorkflowRunState.QUEUED,
      trigger: "user_retry",
    });
  });

  it("still retries a transient Local failure", () => {
    const s = snapshot(
      { runTarget: "local", maxRetries: 3 },
      { state: WorkflowRunState.FAILED, errorMessage: "Temporary spawn failure" },
    );
    expect(reconcileStandalone(s)).toMatchObject({
      kind: "transition",
      to: WorkflowRunState.QUEUED,
      trigger: "auto_retry",
    });
  });

  it("transitions FAILED → QUEUED with retryCount++ when retries remain", () => {
    const s = snapshot({ maxRetries: 3 }, { state: WorkflowRunState.FAILED, retryCount: 0 });
    const action = reconcileStandalone(s);
    expect(action.kind).toBe("transition");
    if (action.kind === "transition") {
      expect(action.to).toBe(WorkflowRunState.QUEUED);
      expect(action.statusPatch?.retryCount).toBe(1);
      expect(action.statusPatch?.errorMessage).toBeNull();
    }
  });

  it("clears stale finishedAt when auto-retrying so decideRunning doesn't short-circuit", () => {
    // Without this, the next decideRunning pass sees finishedAt && !errorMessage
    // and immediately transitions the retry to COMPLETED before the agent runs.
    const s = snapshot(
      { maxRetries: 3 },
      {
        state: WorkflowRunState.FAILED,
        retryCount: 0,
        finishedAt: new Date(NOW.getTime() - 60_000),
      },
    );
    const action = reconcileStandalone(s);
    if (action.kind !== "transition") throw new Error("expected transition");
    expect(action.statusPatch?.finishedAt).toBeNull();
  });

  it("sets reconcileBackoffUntil for the executor to schedule a delayed reconcile", () => {
    const s = snapshot({ maxRetries: 3 }, { state: WorkflowRunState.FAILED, retryCount: 0 });
    const action = reconcileStandalone(s);
    if (action.kind !== "transition") throw new Error("expected transition");
    const backoff = action.statusPatch?.reconcileBackoffUntil;
    expect(backoff).toBeInstanceOf(Date);
    if (backoff instanceof Date) {
      const delayMs = backoff.getTime() - s.now.getTime();
      // First retry: 5s base + up to 3s jitter
      expect(delayMs).toBeGreaterThanOrEqual(5_000);
      expect(delayMs).toBeLessThan(8_001);
    }
  });

  it("backoff grows exponentially across retries", () => {
    const s0 = snapshot({ maxRetries: 5 }, { state: WorkflowRunState.FAILED, retryCount: 0 });
    const s3 = snapshot({ maxRetries: 5 }, { state: WorkflowRunState.FAILED, retryCount: 3 });
    const a0 = reconcileStandalone(s0);
    const a3 = reconcileStandalone(s3);
    if (a0.kind !== "transition" || a3.kind !== "transition") throw new Error();
    const backoff0 = a0.statusPatch?.reconcileBackoffUntil as Date;
    const backoff3 = a3.statusPatch?.reconcileBackoffUntil as Date;
    // 5s vs 40s — much larger
    expect(backoff3.getTime() - s3.now.getTime()).toBeGreaterThan(
      (backoff0.getTime() - s0.now.getTime()) * 4,
    );
  });
});

// ── Local runs (owner's machine via the Optio Local daemon) ─────────────────

describe("reconcileStandalone — local runs", () => {
  it("enqueues a queued local run even when cluster capacity is saturated", () => {
    const action = reconcileStandalone(
      snapshot(
        { runTarget: "local" },
        { state: WorkflowRunState.QUEUED },
        { capacity: { global: { running: 5, max: 5 }, repo: { running: 2, max: 2 } } },
      ),
    );
    expect(action.kind).toBe("enqueueAgent");
    expect(action.reason).toBe("queued_local_run");
  });

  it("still fails a queued local run whose workflow is disabled", () => {
    const action = reconcileStandalone(
      snapshot({ runTarget: "local", workflowEnabled: false }, { state: WorkflowRunState.QUEUED }),
    );
    expect(action).toMatchObject({ kind: "transition", to: WorkflowRunState.FAILED });
  });

  it("never stall-fails a running local run (the daemon owns liveness)", () => {
    const action = reconcileStandalone(
      snapshot(
        { runTarget: "local" },
        { state: WorkflowRunState.RUNNING, startedAt: new Date(NOW.getTime() - 3_600_000) },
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

  it("still closes out a running local run once finishedAt is stamped", () => {
    const action = reconcileStandalone(
      snapshot(
        { runTarget: "local" },
        { state: WorkflowRunState.RUNNING, startedAt: NOW, finishedAt: NOW },
      ),
    );
    expect(action).toMatchObject({ kind: "transition", to: WorkflowRunState.COMPLETED });
  });

  it("honours cancel intent on a local run like any other", () => {
    const action = reconcileStandalone(
      snapshot(
        { runTarget: "local" },
        { state: WorkflowRunState.RUNNING, controlIntent: "cancel" },
      ),
    );
    expect(action).toMatchObject({ kind: "transition", to: WorkflowRunState.FAILED });
  });
});

describe("uncertain execution recovery", () => {
  it("does not automatically retry a lost execution", () => {
    const action = reconcileStandalone(
      snapshot({}, { state: WorkflowRunState.FAILED, recoveryRequired: true }),
    );
    expect(action).toEqual({ kind: "noop", reason: "outcome_uncertain_requires_user" });
  });
  it("accepts an explicit retry and clears the recovery requirement", () => {
    const action = reconcileStandalone(
      snapshot(
        {},
        { state: WorkflowRunState.FAILED, recoveryRequired: true, controlIntent: "retry" },
      ),
    );
    expect(action).toMatchObject({
      kind: "transition",
      to: WorkflowRunState.QUEUED,
      statusPatch: { recoveryRequired: false },
    });
  });
});

// ── Provisioning retry cap (#1) and boundaries (#9) ────────────────────────

describe("reconcileStandalone — provisioning retry budget", () => {
  it("never auto-retries a FAILED run whose provisioning budget is exhausted", () => {
    const s = snapshot(
      { maxRetries: 5 },
      { state: WorkflowRunState.FAILED, retryCount: 0, provisioningRetryCount: 3 },
    );
    expect(reconcileStandalone(s)).toEqual({
      kind: "noop",
      reason: "provisioning_retry_exhausted",
    });
  });

  it("still lets an explicit user retry through after the provisioning budget is exhausted", () => {
    const s = snapshot(
      { maxRetries: 5 },
      {
        state: WorkflowRunState.FAILED,
        retryCount: 0,
        provisioningRetryCount: 3,
        controlIntent: "retry",
      },
    );
    expect(reconcileStandalone(s)).toMatchObject({
      kind: "transition",
      to: WorkflowRunState.QUEUED,
      trigger: "user_retry",
    });
  });

  it("waits for provisioningRetryAfter before local runs and capacity checks", () => {
    const retryAfter = new Date(NOW.getTime() + 12_345);
    for (const spec of [{ runTarget: "local" as const }, {}]) {
      const s = snapshot(
        spec,
        { state: WorkflowRunState.QUEUED, provisioningRetryAfter: retryAfter },
        { capacity: { global: { running: 5, max: 5 } } },
      );
      expect(reconcileStandalone(s)).toEqual({
        kind: "requeueSoon",
        delayMs: 12_345,
        reason: "provisioning_retry_wait",
      });
    }
  });

  it("treats retryAfter == now as due (not waiting)", () => {
    const s = snapshot(
      {},
      { state: WorkflowRunState.QUEUED, provisioningRetryAfter: new Date(NOW.getTime()) },
    );
    expect(reconcileStandalone(s)).toMatchObject({ kind: "enqueueAgent" });
  });
});
