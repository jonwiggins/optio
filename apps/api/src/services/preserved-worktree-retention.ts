import { logger } from "../logger.js";

const ENV = "OPTIO_PRESERVED_WORKTREE_RETENTION_MS";

/**
 * The shortest retention accepted. Anything below it is far more likely a
 * value meant in another unit (`24` for hours, `3600` for seconds) than a
 * wish to delete a failed task's worktree within the minute.
 */
export const MIN_PRESERVED_WORKTREE_RETENTION_MS = 60_000;

/**
 * The longest retention accepted: ten years. A larger number is a mistake
 * (microseconds, a stray digit), and one large enough puts "now minus the
 * retention" before year 1, a cutoff Postgres rejects and, further out, a
 * date that cannot be formatted, so the idle-pod query threw on every cycle.
 */
export const MAX_PRESERVED_WORKTREE_RETENTION_MS = 10 * 365 * 24 * 60 * 60_000;

/** The last refused value, so a bad setting is reported once, not per sweep. */
let warnedFor: string | null = null;

function refuse(value: string, reason: string): number {
  if (warnedFor !== value) {
    warnedFor = value;
    logger.warn(
      { value },
      `${ENV} ${reason}; retention stays off (no preserved worktree is removed). ` +
        `Set a whole number of milliseconds from ${MIN_PRESERVED_WORKTREE_RETENTION_MS} to ` +
        `${MAX_PRESERVED_WORKTREE_RETENTION_MS} (a day is 86400000), or 0 / unset to keep it off`,
    );
  }
  return 0;
}

/**
 * How long a cancelled or failed task keeps its preserved worktree (and with
 * it, its repo pod) after the task's last update, in ms. 0, the default,
 * keeps it indefinitely as before (#808): giving up a worktree someone may
 * still want to inspect is the operator's call. Read per call so a changed
 * env applies.
 *
 * The setting deletes work, so it is read strictly: only a plain whole
 * number of milliseconds between a minute and ten years turns it on.
 * Anything else (`24h`, `1.5`, `-1`, `3600`) leaves it off with a warning, where a lenient
 * parse would have read `24h` as 24 ms and released every such worktree on
 * the next sweep.
 */
export function preservedWorktreeRetentionMs(): number {
  const value = process.env[ENV]?.trim() ?? "";
  if (value === "") return 0;
  if (!/^\d+$/.test(value)) return refuse(value, "is not a whole number of milliseconds");
  const ms = Number(value);
  if (ms === 0) return 0;
  if (!(ms <= MAX_PRESERVED_WORKTREE_RETENTION_MS)) {
    return refuse(value, `is above the maximum of ${MAX_PRESERVED_WORKTREE_RETENTION_MS} ms`);
  }
  if (ms < MIN_PRESERVED_WORKTREE_RETENTION_MS) {
    return refuse(value, `is below the minimum of ${MIN_PRESERVED_WORKTREE_RETENTION_MS} ms`);
  }
  return ms;
}

/** The states whose preserved worktree the retention releases. */
const RETENTION_STATES = ["cancelled", "failed"] as const;

/**
 * Whether a preserved worktree has outlived its retention: the task was
 * cancelled or failed, needs no explicit recovery, and has not been touched
 * for longer than OPTIO_PRESERVED_WORKTREE_RETENTION_MS. Always false while
 * the retention is off.
 */
export function preservedWorktreeExpired(
  task: {
    state: string;
    worktreeState: string | null;
    recoveryRequired?: boolean | null;
    updatedAt: Date | string | null;
  },
  now = Date.now(),
): boolean {
  const retentionMs = preservedWorktreeRetentionMs();
  if (retentionMs === 0) return false;
  if (task.worktreeState !== "preserved" || task.recoveryRequired) return false;
  if (!(RETENTION_STATES as readonly string[]).includes(task.state)) return false;
  if (!task.updatedAt) return false;
  return now - new Date(task.updatedAt).getTime() > retentionMs;
}
