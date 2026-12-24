/**
 * Stall detection's settings, read in one place so the reconciler, the
 * cleanup worker's "stalled" flag, the task routes and the workers that
 * watch a run all judge it by the same numbers (issue #1014: the
 * reconciler read only the deployment's threshold, never a repo's own).
 *
 *   OPTIO_STALL_THRESHOLD_MS           how long a run may be silent with
 *                                      nothing working (default 5 min); a
 *                                      repo's `stall_threshold_ms` wins
 *   OPTIO_STALL_QUIET_WORK_LIMIT_MS    how long working processes may keep a
 *                                      silent run alive (default 30 min);
 *                                      0 counts output only
 *   OPTIO_STALL_PROBE_INTERVAL_MS      the longest gap between two readings
 *                                      of a silent run's processes (30 s)
 *   OPTIO_STALL_PROBE_MIN_CPU_PERCENT  how much of one core counts as work
 *                                      between two readings (5)
 */
import {
  DEFAULT_STALL_QUIET_WORK_LIMIT_MS,
  DEFAULT_STALL_THRESHOLD_MS,
  parseIntEnv,
  type StallLimits,
} from "@optio/shared";

const DEFAULT_PROBE_INTERVAL_MS = 30_000;
const MIN_PROBE_INTERVAL_MS = 1_000;
/** How many readings fit in a threshold: the first is a baseline, so work shows within three. */
const PROBES_PER_THRESHOLD = 5;
/**
 * An agent waiting on a command that does nothing still ticks over (a
 * headless Claude Code measured ~1.3% of a core on a slow ARM node); a
 * typecheck, a build or a test suite uses most of one or more.
 */
const DEFAULT_MIN_CPU_PERCENT = 5;

function positive(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * A run's stall threshold: its repo's own (`repos.stall_threshold_ms`) when
 * set, else the deployment's, else the default. A value that is not a
 * positive number would fail every run at once and is passed over.
 */
export function stallThresholdMs(repo?: { stallThresholdMs?: number | null } | null): number {
  return (
    positive(repo?.stallThresholdMs) ??
    positive(parseIntEnv("OPTIO_STALL_THRESHOLD_MS", DEFAULT_STALL_THRESHOLD_MS)) ??
    DEFAULT_STALL_THRESHOLD_MS
  );
}

/** How long working processes may keep a silent run alive; 0 = output only. */
export function stallQuietWorkLimitMs(): number {
  const value = parseIntEnv("OPTIO_STALL_QUIET_WORK_LIMIT_MS", DEFAULT_STALL_QUIET_WORK_LIMIT_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_STALL_QUIET_WORK_LIMIT_MS;
}

/** What `assessStall` judges a run of this repo (or of no repo) by. */
export function stallLimits(repo?: { stallThresholdMs?: number | null } | null): StallLimits {
  return { thresholdMs: stallThresholdMs(repo), quietWorkLimitMs: stallQuietWorkLimitMs() };
}

/** How often a silent run's processes are read, given its threshold. */
export function quietWorkProbeIntervalMs(thresholdMs: number): number {
  const longest =
    positive(parseIntEnv("OPTIO_STALL_PROBE_INTERVAL_MS", DEFAULT_PROBE_INTERVAL_MS)) ??
    DEFAULT_PROBE_INTERVAL_MS;
  return Math.max(
    MIN_PROBE_INTERVAL_MS,
    Math.min(longest, Math.floor(thresholdMs / PROBES_PER_THRESHOLD)),
  );
}

/** The share of one core a run's processes must use between two readings to count as working. */
export function quietWorkMinCpuFraction(): number {
  const percent = parseIntEnv("OPTIO_STALL_PROBE_MIN_CPU_PERCENT", DEFAULT_MIN_CPU_PERCENT);
  return (percent >= 1 && percent <= 100 ? percent : DEFAULT_MIN_CPU_PERCENT) / 100;
}
