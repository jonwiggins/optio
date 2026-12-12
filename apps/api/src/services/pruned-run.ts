/**
 * A repo task whose prompt the run retention removed (services/run-retention.ts,
 * docs/log-retention.md) never runs again. Kept apart from the retention
 * itself (no database, no settings) so the task service and the worker can
 * check it cheaply.
 */
import { InvalidTransitionError, TaskState } from "@optio/shared";

/** A run whose prompt the retention removed: it can't be run again as it was. */
export function isPromptPruned(run: { metadata?: Record<string, unknown> | null }): boolean {
  const retention = run.metadata?.retention as { prunedAt?: unknown } | undefined;
  return typeof retention?.prunedAt === "string";
}

export const PROMPT_PRUNED_MESSAGE =
  "This run's prompt and logs were removed by the retention policy, so it can't run again. Create a new task instead.";

/**
 * Re-queuing a run whose prompt the retention removed. An invalid transition
 * (so every caller that handles one, the HTTP 409 included, handles it),
 * with the reason as its message.
 */
export class RunPrunedError extends InvalidTransitionError {
  constructor(from: TaskState, to: TaskState = TaskState.QUEUED) {
    super(from, to);
    this.message = PROMPT_PRUNED_MESSAGE;
  }
}
