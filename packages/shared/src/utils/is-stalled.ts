import { DEFAULT_STALL_THRESHOLD_MS } from "../constants.js";

/** The two clocks stall detection reads off a run. */
export interface StallClock {
  /** The attempt's last agent event: its output. */
  lastActivityAt?: Date | string | null;
  /**
   * The last time the run's processes were seen working (CPU time advancing
   * in its process tree) while its output was silent.
   */
  lastProgressAt?: Date | string | null;
}

export interface StallLimits {
  /** How long a run may be silent with nothing working. */
  thresholdMs: number;
  /**
   * How long working processes may keep a silent run alive, counted from
   * its last output. At or below `thresholdMs` (0, unset) only output counts.
   */
  quietWorkLimitMs?: number;
}

export interface StallAssessment {
  isStale: boolean;
  /** How long the run's output has been silent. */
  silentForMs: number;
  /** Silent past the threshold, and alive on its processes' work. */
  quietWork: boolean;
  /**
   * Why a stale run is stale: nothing was working (`silent`), or its
   * processes were, for longer than the limit (`quiet_work_limit`).
   */
  staleReason: "silent" | "quiet_work_limit" | null;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Whether a run is stalled. Silence past the threshold is a stall unless
 * the run's processes were seen working within the last threshold: a
 * command an agent waits on (a commit hook's typecheck, a test suite) can
 * be busy for a long time while the harness prints nothing. That allowance
 * ends at the quiet-work limit, so a process that spins without ever
 * printing is still bounded. Work seen at or before the last output is an
 * earlier silence's (or an earlier attempt's, whose claim is the new
 * attempt's first activity) and never counts.
 */
export function assessStall(clock: StallClock, now: Date, limits: StallLimits): StallAssessment {
  const lastActivity = toDate(clock.lastActivityAt);
  if (!lastActivity) {
    return { isStale: false, silentForMs: 0, quietWork: false, staleReason: null };
  }
  const silentForMs = Math.max(0, now.getTime() - lastActivity.getTime());
  if (silentForMs < limits.thresholdMs) {
    return { isStale: false, silentForMs, quietWork: false, staleReason: null };
  }
  const lastProgress = toDate(clock.lastProgressAt);
  const working =
    lastProgress !== null &&
    lastProgress.getTime() > lastActivity.getTime() &&
    now.getTime() - lastProgress.getTime() < limits.thresholdMs;
  const quietWorkLimitMs = limits.quietWorkLimitMs ?? 0;
  // A limit at or below the threshold allows nothing beyond it.
  if (!working || quietWorkLimitMs <= limits.thresholdMs) {
    return { isStale: true, silentForMs, quietWork: false, staleReason: "silent" };
  }
  if (silentForMs < quietWorkLimitMs) {
    return { isStale: false, silentForMs, quietWork: true, staleReason: null };
  }
  return { isStale: true, silentForMs, quietWork: false, staleReason: "quiet_work_limit" };
}

/** The error a stalled run is failed with. */
export function describeStall(
  stall: Pick<StallAssessment, "silentForMs" | "staleReason">,
  limits: Pick<StallLimits, "quietWorkLimitMs">,
): string {
  const silent = Math.round(stall.silentForMs / 1000);
  if (stall.staleReason === "quiet_work_limit") {
    const limit = Math.round((limits.quietWorkLimitMs ?? 0) / 1000);
    return `Agent stalled: no output for ${silent}s. Its processes were still working, past the quiet-work limit of ${limit}s`;
  }
  return `Agent stalled: no activity for ${silent}s`;
}

/** A task as the stall helpers read it. */
type StallTask = StallClock & { state: string; runTarget?: string };

/**
 * Pure function to check if a task is stalled based on its lastActivityAt
 * timestamp and a configurable threshold (`assessStall`: with a quiet-work
 * limit, a silent task whose processes are working is not). Local runs
 * report activity on their terminal; their task-row timestamp cannot
 * establish a stall.
 */
export function isTaskStalled(
  task: StallTask,
  now: Date = new Date(),
  thresholdMs: number = DEFAULT_STALL_THRESHOLD_MS,
  quietWorkLimitMs?: number,
): boolean {
  if (task.state !== "running" || task.runTarget === "local") return false;
  return assessStall(task, now, { thresholdMs, quietWorkLimitMs }).isStale;
}

/**
 * Compute how long a task has been silent (in ms).
 * Returns 0 for Local runs, missing activity, or a task that is not running.
 */
export function getSilentDuration(task: StallTask, now: Date = new Date()): number {
  if (task.state !== "running" || task.runTarget === "local") return 0;
  return assessStall(task, now, { thresholdMs: Infinity }).silentForMs;
}
