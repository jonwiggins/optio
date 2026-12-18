import { and, eq } from "drizzle-orm";
import { classifyError, describeError, TaskState } from "@optio/shared";
import { db } from "../db/client.js";
import { tasks } from "../db/schema.js";
import { logger } from "../logger.js";

export const MAX_PROVISIONING_RETRIES = 3;
export const PROVISIONING_RETRY_BASE_DELAY_MS = 30_000;
export const PROVISIONING_RETRY_JITTER_MS = 5_000;

export interface ProvisioningRetryStep {
  exhausted: boolean;
  retryCount: number;
  retryAfter: Date | null;
  delayMs: number;
}

/** Pure retry step: increment the count and compute the durable retry deadline. */
export function nextProvisioningRetry(
  retryCount: number,
  nowMs = Date.now(),
  jitterMs = Math.floor(Math.random() * PROVISIONING_RETRY_JITTER_MS),
): ProvisioningRetryStep {
  if (retryCount >= MAX_PROVISIONING_RETRIES) {
    return { exhausted: true, retryCount, retryAfter: null, delayMs: 0 };
  }
  const jitter = Math.max(0, Math.min(PROVISIONING_RETRY_JITTER_MS - 1, jitterMs));
  const delayMs = PROVISIONING_RETRY_BASE_DELAY_MS + jitter;
  return {
    exhausted: false,
    retryCount: retryCount + 1,
    retryAfter: new Date(nowMs + delayMs),
    delayMs,
  };
}

export type ProvisioningFailureOutcome = "failed" | "requeued" | "skipped";

/**
 * A task's provisioning failed. The worker records the outcome and moves the
 * task back to queued; it never enqueues the next attempt itself. The
 * reconciler reads the durable `provisioning_retry_after` deadline and is the
 * one scheduler that requeues the task when it is due.
 */
export async function handleProvisioningFailure(
  taskId: string,
  err: unknown,
): Promise<ProvisioningFailureOutcome> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task || task.state !== TaskState.PROVISIONING) return "skipped";
  const taskService = await import("./task-service.js");

  const errStr = describeError(err);
  const classified = classifyError(errStr);
  const retryCount = task.provisioningRetryCount ?? 0;
  const retriesExhausted = retryCount >= MAX_PROVISIONING_RETRIES;

  if (!classified.retryable || retriesExhausted) {
    const reason = !classified.retryable
      ? `Unrecoverable provisioning error (${classified.title})`
      : `Provisioning failed after ${retryCount} retries`;
    logger.error(
      { taskId, err: errStr, provisioningRetryCount: retryCount, classified: classified.title },
      reason,
    );
    await taskService.updateTaskResult(taskId, undefined, errStr);
    await taskService.transitionTask(
      taskId,
      TaskState.FAILED,
      "provisioning_permanent_failure",
      errStr,
    );
    return "failed";
  }

  const next = nextProvisioningRetry(retryCount);
  await db
    .update(tasks)
    .set({
      provisioningRetryCount: next.retryCount,
      provisioningRetryAfter: next.retryAfter,
    })
    .where(and(eq(tasks.id, taskId), eq(tasks.state, TaskState.PROVISIONING)));
  logger.warn(
    { taskId, err: errStr, provisioningRetryCount: next.retryCount, retryAfter: next.retryAfter },
    "Pod provisioning failed, re-queuing task",
  );
  await taskService.updateTaskResult(taskId, undefined, errStr);
  await taskService.transitionTask(taskId, TaskState.QUEUED, "provisioning_retry", errStr);
  return "requeued";
}
