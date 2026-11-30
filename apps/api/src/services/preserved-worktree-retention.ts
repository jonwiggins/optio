import { parseIntEnv } from "@optio/shared";

/**
 * How long a cancelled or failed task keeps its preserved worktree (and with
 * it, its repo pod) after the task's last update, in ms. 0, the default,
 * keeps it indefinitely as before (#808): giving up a worktree someone may
 * still want to inspect is the operator's call. Read per call so a changed
 * env applies.
 */
export function preservedWorktreeRetentionMs(): number {
  const ms = parseIntEnv("OPTIO_PRESERVED_WORKTREE_RETENTION_MS", 0);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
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
