import { TaskState } from "../types/task.js";
import type {
  RepoAction,
  WorldSnapshot,
  RepoRunSpec,
  RepoRunStatus,
  DependencyObservation,
} from "./types.js";
import { readExecution } from "./attachment.js";
import { assessStall, describeStall } from "../utils/is-stalled.js";

/**
 * Pure decision function for Repo Task runs (tasks table).
 *
 * Inputs: a WorldSnapshot describing the run, pod state, PR state,
 * dependencies, capacity, heartbeat, and repo settings. Output: a single
 * Action. No I/O, no DB, no clock — the caller supplies `now`.
 */
export function reconcileRepo(snapshot: WorldSnapshot): RepoAction {
  if (snapshot.run.kind !== "repo") {
    return {
      kind: "noop",
      reason: `reconcile-repo called on ${snapshot.run.kind} run`,
    };
  }
  const run = snapshot.run;
  const spec: RepoRunSpec = run.spec;
  const status: RepoRunStatus = run.status;
  const nowMs = snapshot.now.getTime();

  // Backoff guard.
  if (status.reconcileBackoffUntil && status.reconcileBackoffUntil.getTime() > nowMs) {
    return { kind: "noop", reason: "reconcile_backoff_active" };
  }

  // Control intent takes precedence over observed state.
  const intentAction = interpretIntent(status, spec);
  if (intentAction) return intentAction;

  // If any upstream world read failed, defer rather than act on stale data.
  // Exception: capacity reads are only needed in QUEUED.
  const hasBlockingReadError = snapshot.readErrors.some((e) =>
    e.source === "capacity" ? status.state === TaskState.QUEUED : true,
  );
  // A stall is read off the run's own row, so neither a PR that cannot be
  // read nor one that is not this task's may keep a hung agent running.
  if ((snapshot.pr?.targetMismatch || hasBlockingReadError) && isAttachedAndStalled(snapshot)) {
    return stalled(snapshot);
  }
  if (snapshot.pr?.targetMismatch) return { kind: "noop", reason: "pr_target_mismatch" };
  if (hasBlockingReadError) {
    return {
      kind: "deferWithBackoff",
      untilMs: nowMs + jitteredBackoff(status.reconcileAttempts),
      reason: `world_read_failed:${snapshot.readErrors[0].source}`,
    };
  }

  switch (status.state) {
    case TaskState.PENDING:
      return decidePending(snapshot);
    case TaskState.WAITING_ON_DEPS:
      return decideWaitingOnDeps(snapshot);
    case TaskState.QUEUED:
      return decideQueued(snapshot);
    case TaskState.PROVISIONING:
      return decideProvisioning(snapshot);
    case TaskState.RUNNING:
      return decideRunning(snapshot);
    case TaskState.NEEDS_ATTENTION:
      return decideNeedsAttention(snapshot);
    case TaskState.PR_OPENED:
      return decidePrOpened(snapshot);
    case TaskState.FAILED:
      return decideFailed(snapshot);
    case TaskState.CANCELLED:
      return { kind: "noop", reason: "cancelled_no_intent" };
    case TaskState.COMPLETED:
      return { kind: "noop", reason: "terminal_completed" };
    default:
      return {
        kind: "noop",
        reason: `unknown_state:${status.state as string}`,
      };
  }
}

// ── Intent ──────────────────────────────────────────────────────────────────

function interpretIntent(status: RepoRunStatus, spec: RepoRunSpec): RepoAction | null {
  if (!status.controlIntent) return null;

  const terminal = status.state === TaskState.COMPLETED || status.state === TaskState.CANCELLED;

  switch (status.controlIntent) {
    case "cancel": {
      if (terminal) {
        return { kind: "clearControlIntent", reason: "intent_cancel_on_terminal" };
      }
      if (status.state === TaskState.FAILED) {
        // FAILED has no direct transition to CANCELLED; surface via clear and
        // leave the failed state in place.
        return {
          kind: "clearControlIntent",
          reason: "intent_cancel_on_failed",
        };
      }
      return {
        kind: "transition",
        to: TaskState.CANCELLED,
        statusPatch: { errorMessage: "Cancelled by user" },
        clearControlIntent: true,
        trigger: "user_cancel",
        reason: "control_intent=cancel",
      };
    }
    case "retry": {
      if (status.state !== TaskState.FAILED && status.state !== TaskState.CANCELLED) {
        return { kind: "clearControlIntent", reason: "intent_retry_invalid_state" };
      }
      if (status.retryCount >= spec.maxRetries) {
        return {
          kind: "clearControlIntent",
          reason: "intent_retry_exhausted",
        };
      }
      return {
        kind: "transition",
        to: TaskState.QUEUED,
        statusPatch: {
          errorMessage: null,
          retryCount: status.retryCount + 1,
        },
        clearControlIntent: true,
        trigger: "user_retry",
        reason: "control_intent=retry",
      };
    }
    case "resume": {
      if (status.state !== TaskState.NEEDS_ATTENTION) {
        return {
          kind: "clearControlIntent",
          reason: "intent_resume_invalid_state",
        };
      }
      return {
        kind: "transition",
        to: TaskState.QUEUED,
        statusPatch: { errorMessage: null },
        clearControlIntent: true,
        trigger: "user_resume",
        reason: "control_intent=resume",
      };
    }
    case "restart": {
      if (terminal || status.state === TaskState.FAILED) {
        return {
          kind: "transition",
          to: TaskState.QUEUED,
          statusPatch: {
            errorMessage: null,
            retryCount: 0,
            containerId: null,
            sessionId: null,
          },
          clearControlIntent: true,
          trigger: "force_restart",
          reason: "control_intent=restart",
        };
      }
      return {
        kind: "clearControlIntent",
        reason: "intent_restart_invalid_state",
      };
    }
  }
}

// ── Per-state decisions ─────────────────────────────────────────────────────

function decidePending(snapshot: WorldSnapshot): RepoAction {
  if (snapshot.dependencies.length === 0) {
    return {
      kind: "transition",
      to: TaskState.QUEUED,
      trigger: "no_deps",
      reason: "pending_no_deps",
    };
  }
  return {
    kind: "transition",
    to: TaskState.WAITING_ON_DEPS,
    trigger: "deps_pending",
    reason: "pending_has_deps",
  };
}

function decideWaitingOnDeps(snapshot: WorldSnapshot): RepoAction {
  const { dependencies } = snapshot;
  const anyFailed = dependencies.some(
    (d) => d.state === TaskState.FAILED || d.state === TaskState.CANCELLED,
  );
  if (anyFailed) {
    return {
      kind: "transition",
      to: TaskState.FAILED,
      statusPatch: { errorMessage: "Upstream dependency failed" },
      trigger: "dependency_failed",
      reason: "upstream_failed",
    };
  }
  const allComplete = dependencies.every((d) => d.state === TaskState.COMPLETED);
  if (allComplete) {
    return {
      kind: "transition",
      to: TaskState.QUEUED,
      trigger: "deps_satisfied",
      reason: "all_deps_complete",
    };
  }
  return { kind: "noop", reason: "deps_still_pending" };
}

function decideQueued(snapshot: WorldSnapshot): RepoAction {
  if (snapshot.run.kind !== "repo") return { kind: "noop", reason: "wrong_kind" };
  const { spec } = snapshot.run;

  // Local tasks run on the owner's machine: no pod capacity to wait for and
  // no off-peak window to respect (off-peak exists to spare cluster load).
  // The worker hands them to the Optio Local daemon.
  if (spec.runTarget === "local") {
    return {
      kind: "requeueForAgent",
      trigger: "reconcile_queued",
      reason: "queued_local_run",
    };
  }

  if (snapshot.settings.offPeakOnly && !spec.ignoreOffPeak && !snapshot.settings.offPeakActive) {
    return {
      kind: "requeueSoon",
      delayMs: offPeakRequeueDelay(),
      reason: "off_peak_blocked",
    };
  }

  const { global } = snapshot.capacity;
  if (global.running >= global.max) {
    return {
      kind: "requeueSoon",
      delayMs: capacityRequeueDelay(),
      reason: `global_capacity_saturated:${global.running}/${global.max}`,
    };
  }

  const repoCapacity = snapshot.capacity.repo;
  if (repoCapacity && repoCapacity.running >= repoCapacity.max) {
    return {
      kind: "requeueSoon",
      delayMs: capacityRequeueDelay(),
      reason: `repo_capacity_saturated:${repoCapacity.running}/${repoCapacity.max}`,
    };
  }

  return {
    kind: "requeueForAgent",
    trigger: "reconcile_queued",
    reason: "queued_capacity_available",
  };
}

function decideProvisioning(snapshot: WorldSnapshot): RepoAction {
  const { pod } = snapshot;
  if (pod && (pod.phase === "terminated" || pod.phase === "error")) {
    return {
      kind: "transition",
      to: TaskState.FAILED,
      statusPatch: {
        errorMessage: pod.lastError ?? `Pod ${pod.phase} during provisioning`,
      },
      trigger: "provisioning_pod_died",
      reason: `pod_phase=${pod.phase}`,
    };
  }
  // The instance setting the run up holds it until its agent runs
  // (docs/plans/scale-out.md §2). One that went away left either a started
  // agent — attach to it — or nothing yet: queue the task again.
  const execution = readExecution(snapshot.execution, snapshot.now);
  if (execution.kind === "detached") {
    return reattach(snapshot, execution.attempt, "provisioning_started_unattached");
  }
  if (execution.kind === "never_started") {
    return {
      kind: "requeueRun",
      runId: snapshot.run.ref.id,
      trigger: "provisioning_interrupted",
      reason: "provisioning_unattached_never_started",
    };
  }
  // Otherwise let the worker drive provisioning → running.
  return { kind: "noop", reason: "provisioning_in_progress" };
}

function reattach(snapshot: WorldSnapshot, attempt: number, reason: string): RepoAction {
  return { kind: "reattach", runId: snapshot.run.ref.id, attempt, reason };
}

function decideRunning(snapshot: WorldSnapshot): RepoAction {
  if (snapshot.run.kind !== "repo") return { kind: "noop", reason: "wrong_kind" };
  const { spec, status } = snapshot.run;

  // PR was just detected in agent output; promote. Only coding tasks follow
  // the PR lifecycle — pr_review tasks reference someone else's PR and never
  // enter PR_OPENED even if a prUrl is set on the row.
  if (
    spec.taskType === "coding" &&
    status.prUrl &&
    !status.prInherited &&
    status.state === TaskState.RUNNING
  ) {
    return {
      kind: "transition",
      to: TaskState.PR_OPENED,
      trigger: "pr_detected",
      reason: "pr_url_set_while_running",
    };
  }

  // Local tasks: no pod, and liveness belongs to the Optio Local daemon (an
  // interactive session idles while it waits for its owner) — see
  // reconcile-standalone's decideRunning for the same rule.
  if (spec.runTarget === "local") {
    return { kind: "noop", reason: "running_local" };
  }

  // Pod died.
  if (snapshot.pod && (snapshot.pod.phase === "terminated" || snapshot.pod.phase === "error")) {
    return {
      kind: "transition",
      to: TaskState.FAILED,
      statusPatch: {
        errorMessage: snapshot.pod.lastError ?? `Pod ${snapshot.pod.phase} while running`,
      },
      trigger: "running_pod_died",
      reason: `pod_phase=${snapshot.pod.phase}`,
    };
  }

  // Nobody streams the run: its agent goes on in its pod, so attach to it
  // again — silence while unattached says nothing about the agent.
  const execution = readExecution(snapshot.execution, snapshot.now);
  if (execution.kind === "detached") {
    return reattach(snapshot, execution.attempt, "running_unattached");
  }
  if (execution.kind === "never_started") {
    // A run reaches `running` only once its agent started, so this one ran
    // the old way, as an exec stream of a process that is gone: what it did
    // is unknown, and a person decides (as a restart used to leave it).
    return {
      kind: "transition",
      to: TaskState.NEEDS_ATTENTION,
      statusPatch: {
        errorMessage:
          "The run's execution was interrupted (it predates re-attachable runs). Workspace retained; outcome may be incomplete. Inspect before resuming.",
      },
      trigger: "execution_interrupted",
      reason: "running_unattached_never_started",
    };
  }

  // Stall detection: only while an instance streams the run.
  if (snapshot.heartbeat.isStale) return stalled(snapshot);

  return { kind: "noop", reason: "running_healthy" };
}

/** Fails a stalled run. The snapshot has already told silence from quiet work (`assessStall`). */
function stalled(snapshot: WorldSnapshot): RepoAction {
  const { silentForMs, staleReason } = snapshot.heartbeat;
  return {
    kind: "transition",
    to: TaskState.FAILED,
    statusPatch: {
      errorMessage: describeStall(
        { silentForMs, staleReason: staleReason ?? "silent" },
        { quietWorkLimitMs: snapshot.settings.stallQuietWorkLimitMs },
      ),
    },
    trigger: "stall_detected",
    reason: staleReason === "quiet_work_limit" ? "quiet_work_limit_reached" : "heartbeat_stale",
  };
}

/**
 * A running task an instance streams, whose agent is stalled. The cleanup
 * worker's stale sweep leaves attached runs to this module, so nothing else
 * ends one.
 */
function isAttachedAndStalled(snapshot: WorldSnapshot): boolean {
  return (
    snapshot.run.kind === "repo" &&
    snapshot.run.status.state === TaskState.RUNNING &&
    snapshot.run.spec.runTarget !== "local" &&
    snapshot.heartbeat.isStale &&
    readExecution(snapshot.execution, snapshot.now).kind === "attached"
  );
}

function decideNeedsAttention(snapshot: WorldSnapshot): RepoAction {
  // Waiting for user intent (resume / cancel): the reconciler never resumes or
  // retries on its own. Only the task's PR settling moves it on, because a person
  // may fix and merge (or close) the PR while the task waits.
  if (snapshot.run.kind === "repo" && snapshot.run.spec.taskType === "coding" && snapshot.pr) {
    const settled = decideSettledPr(snapshot.pr, snapshot.run.status, true);
    if (settled) return settled;
  }
  return { kind: "noop", reason: "awaiting_user_intent" };
}

function decidePrOpened(snapshot: WorldSnapshot): RepoAction {
  return decideFromPrStatus(snapshot, /*allowFailComplete*/ true);
}

function decideFailed(snapshot: WorldSnapshot): RepoAction {
  if (snapshot.run.kind !== "repo") return { kind: "noop", reason: "wrong_kind" };
  const { status } = snapshot.run;
  // Failed tasks with an open PR are still watched (CI may recover, auto-merge
  // may become possible). Failed tasks without a PR are terminal for the
  // reconciler — only user retry intent advances them.
  if (status.prUrl && snapshot.pr) {
    return decideFromPrStatus(snapshot, /*allowFailComplete*/ true);
  }
  return { kind: "noop", reason: "failed_no_pr" };
}

/**
 * What the deployment's merge confirmation adds to the auto-merge path
 * (work/auto-merge.ts): a setting a person confirmed. With it off, nothing.
 */
function autoMergeAllowed(settings: WorldSnapshot["settings"]): boolean {
  return settings.mergeConfirmationRequired !== true || settings.autoMergeConfirmed === true;
}

function decideSettledPr(
  pr: NonNullable<WorldSnapshot["pr"]>,
  status: RepoRunStatus,
  allowFailComplete: boolean,
): RepoAction | null {
  // PR merged → complete.
  if (pr.merged) {
    if (!allowFailComplete && status.state === TaskState.FAILED) {
      return { kind: "noop", reason: "failed_state_no_complete" };
    }
    return {
      kind: "transition",
      to: TaskState.COMPLETED,
      statusPatch: {
        prState: "merged",
        prChecksStatus: effectiveChecksStatus(pr, status),
      },
      trigger: "pr_merged",
      reason: "pr_merged",
    };
  }

  // PR closed without merge → fail (unless already failed).
  if (pr.state === "closed") {
    if (status.state === TaskState.FAILED) {
      return { kind: "noop", reason: "pr_closed_already_failed" };
    }
    return {
      kind: "transition",
      to: TaskState.FAILED,
      statusPatch: {
        prState: "closed",
        prChecksStatus: effectiveChecksStatus(pr, status),
        errorMessage: "PR was closed without merging",
      },
      trigger: "pr_closed",
      reason: "pr_closed",
    };
  }

  return null;
}

/** Map PR status into an action. Mirrors determinePrAction in pr-watcher-worker. */
function decideFromPrStatus(snapshot: WorldSnapshot, allowFailComplete: boolean): RepoAction {
  if (snapshot.run.kind !== "repo") return { kind: "noop", reason: "wrong_kind" };
  const { spec, status } = snapshot.run;
  // Only coding tasks own the PR attached to their row. Review subtasks and
  // external pr_review tasks must never drive PR-reactive actions (auto-merge,
  // auto-resume, launch-review) — the PR they reference isn't theirs.
  // Defence-in-depth: even if a stray prUrl write ever leaks through, this
  // guard prevents the reconciler from acting on it.
  if (spec.taskType !== "coding") {
    return { kind: "noop", reason: `pr_machinery_disabled_for_${spec.taskType}` };
  }
  const pr = snapshot.pr;
  if (!pr) {
    return { kind: "noop", reason: "pr_info_not_yet_available" };
  }

  const settled = decideSettledPr(pr, status, allowFailComplete);
  if (settled) return settled;

  // The agent still streaming is the one on the PR (a conflicts or CI
  // resume starts on a PR that is already open): what is wrong with the PR
  // is its job, and the next pass judges the result. The lease renews on a
  // timer, not on output, so only recent activity (its output, or its
  // processes working through a silent command) keeps a hung agent from
  // holding the PR forever.
  const lease = snapshot.execution?.attachLeaseUntil;
  const lastActivity = snapshot.heartbeat.lastActivityAt;
  if (
    lease &&
    lease.getTime() > snapshot.now.getTime() &&
    lastActivity &&
    !assessStall(
      { lastActivityAt: lastActivity, lastProgressAt: snapshot.heartbeat.lastProgressAt },
      snapshot.now,
      {
        thresholdMs: snapshot.settings.stallThresholdMs,
        quietWorkLimitMs: snapshot.settings.stallQuietWorkLimitMs,
      },
    ).isStale
  ) {
    return { kind: "noop", reason: "agent_still_running" };
  }

  const canResume = status.state !== TaskState.FAILED;
  const prev = {
    checks: status.prChecksStatus,
    review: status.prReviewStatus,
  };

  const autoResumeAllowed =
    snapshot.settings.autoResume &&
    canResume &&
    snapshot.settings.recentAutoResumeCount < snapshot.settings.maxAutoResumes;

  // Merge conflicts (edge-triggered).
  if (pr.mergeable === false && pr.state === "open" && prev.checks !== "conflicts") {
    if (autoResumeAllowed) {
      return {
        kind: "resumeAgent",
        resumeReason: "conflicts",
        reason: "pr_conflicts_auto_resume",
      };
    }
    if (!canResume) {
      return {
        kind: "patchStatus",
        statusPatch: { prChecksStatus: "failing" },
        reason: "pr_conflicts_failed_task",
      };
    }
    return {
      kind: "transition",
      to: TaskState.NEEDS_ATTENTION,
      statusPatch: { prChecksStatus: "failing" },
      trigger: "merge_conflicts",
      reason: "pr_conflicts_needs_attention",
    };
  }

  // CI just started failing.
  if (pr.checksStatus === "failing" && prev.checks !== "failing" && pr.state === "open") {
    if (autoResumeAllowed) {
      return {
        kind: "resumeAgent",
        resumeReason: "ci_failure",
        reason: "ci_failing_auto_resume",
      };
    }
    if (!canResume) {
      return {
        kind: "patchStatus",
        statusPatch: { prChecksStatus: "failing" },
        reason: "ci_failing_failed_task",
      };
    }
    return {
      kind: "transition",
      to: TaskState.NEEDS_ATTENTION,
      statusPatch: { prChecksStatus: "failing" },
      trigger: "ci_failing",
      reason: "ci_failing_needs_attention",
    };
  }

  // CI just passed → trigger review if configured for on_ci_pass.
  if (
    pr.checksStatus === "passing" &&
    prev.checks !== "passing" &&
    pr.state === "open" &&
    snapshot.settings.reviewEnabled &&
    snapshot.settings.reviewTrigger === "on_ci_pass" &&
    !snapshot.settings.hasReviewSubtask
  ) {
    return { kind: "launchReview", reason: "ci_passing_launch_review" };
  }

  // First PR detection → trigger review if configured for on_pr.
  if (
    prev.checks === null &&
    pr.state === "open" &&
    snapshot.settings.reviewEnabled &&
    snapshot.settings.reviewTrigger === "on_pr" &&
    !snapshot.settings.hasReviewSubtask
  ) {
    return { kind: "launchReview", reason: "on_pr_launch_review" };
  }

  // Auto-merge path. With the deployment's merge confirmation on, only a
  // setting a person confirmed (the checkbox AND the dialog) merges.
  const checksOk = pr.checksStatus === "passing" || pr.checksStatus === "none";
  if (
    checksOk &&
    pr.state === "open" &&
    snapshot.settings.autoMerge &&
    !pr.draft &&
    pr.mergeable !== false &&
    pr.reviewStatus !== "changes_requested" &&
    (!(snapshot.settings.reviewEnabled || snapshot.settings.hasReviewSubtask) ||
      (!!pr.headSha && pr.headApproved === true)) &&
    autoMergeAllowed(snapshot.settings) &&
    !snapshot.settings.cautiousMode &&
    blockingSubtasksComplete(snapshot.blockingSubtasks)
  ) {
    return { kind: "autoMergePr", reason: "auto_merge_ready" };
  }

  // Review requested changes (edge-triggered on status or review identity).
  // The newest open change request gets its own monotonic provider id, so a
  // newer one is a new edge even when the aggregate status and commit did not
  // change; a dismissal that exposes an older review never fires.
  const liveReviewId = pr.changesRequestedReviewId ?? null;
  // A temporarily empty review response can reset the aggregate status. A
  // known numeric id still has to advance before we spend another resume.
  const comparableIds =
    /^\d+$/.test(liveReviewId ?? "") && /^\d+$/.test(status.prReviewSeenId ?? "");
  const reviewStatusEdge =
    pr.reviewStatus === "changes_requested" &&
    prev.review !== "changes_requested" &&
    !comparableIds;
  const reviewIdEdge =
    pr.reviewStatus === "changes_requested" &&
    liveReviewId !== null &&
    (status.prReviewSeenId === null || isNewerReviewId(liveReviewId, status.prReviewSeenId));
  if (reviewStatusEdge || reviewIdEdge) {
    const statusPatch: Partial<RepoRunStatus> = { prReviewStatus: "changes_requested" };
    if (liveReviewId !== null) statusPatch.prReviewSeenId = liveReviewId;
    if (status.prReviewComments !== pr.latestReviewComments) {
      statusPatch.prReviewComments = pr.latestReviewComments;
    }
    if (autoResumeAllowed) {
      return {
        kind: "resumeAgent",
        resumeReason: "review",
        reason: "review_changes_auto_resume",
        statusPatch,
      };
    }
    if (!canResume) {
      return {
        kind: "patchStatus",
        statusPatch,
        reason: "review_changes_failed_task",
      };
    }
    return {
      kind: "transition",
      to: TaskState.NEEDS_ATTENTION,
      statusPatch,
      trigger: "review_changes_requested",
      reason: "review_changes_needs_attention",
    };
  }

  // Persist current PR snapshot so the UI reflects the latest.
  const patch: Partial<RepoRunStatus> = {};
  const effectiveChecks = effectiveChecksStatus(pr, status);
  if (prev.checks !== effectiveChecks) patch.prChecksStatus = effectiveChecks;
  if (prev.review !== pr.reviewStatus) patch.prReviewStatus = pr.reviewStatus;
  if (status.prState !== pr.state) patch.prState = pr.state;
  if (status.prNumber !== pr.number) patch.prNumber = pr.number;
  if (status.prReviewComments !== pr.latestReviewComments) {
    patch.prReviewComments = pr.latestReviewComments;
  }
  if (Object.keys(patch).length > 0) {
    return {
      kind: "patchStatus",
      statusPatch: patch,
      reason: "pr_status_fields_refresh",
    };
  }

  return { kind: "noop", reason: "pr_status_steady" };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Strictly newer provider review id; nonnumeric ids cannot be ordered, so no id edge. */
function isNewerReviewId(live: string, stored: string): boolean {
  if (!/^\d+$/.test(live) || !/^\d+$/.test(stored)) return false;
  return BigInt(live) > BigInt(stored);
}

function blockingSubtasksComplete(subs: DependencyObservation[]): boolean {
  if (subs.length === 0) return true;
  return subs.every((s) => s.state === TaskState.COMPLETED || !s.blocksParent);
}

function effectiveChecksStatus(
  pr: NonNullable<WorldSnapshot["pr"]>,
  _status: RepoRunStatus,
): "pending" | "passing" | "failing" | "none" {
  return pr.checksStatus;
}

function capacityRequeueDelay(): number {
  return 10_000 + Math.floor(Math.random() * 5_000);
}

function offPeakRequeueDelay(): number {
  // Check again in a minute — off-peak windows are coarse-grained.
  return 60_000 + Math.floor(Math.random() * 15_000);
}

function jitteredBackoff(attempts: number): number {
  const base = 30_000;
  const capped = Math.min(attempts, 6);
  return base * Math.pow(2, capped) + Math.floor(Math.random() * 5_000);
}
