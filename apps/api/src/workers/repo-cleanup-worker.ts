import { isPodNotFound } from "../utils/pod-status.js";
import { Queue, Worker } from "bullmq";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods, podHealthEvents, prReviewRuns, tasks, repos } from "../db/schema.js";
import { deletePod } from "../services/agent-pod-pool.js";
import {
  cleanupIdleRepoPods,
  updateWorktreeState,
  reconcileActiveTaskCounts,
  listRepoPods,
  deleteNetworkPolicy,
} from "../services/repo-pool-service.js";
import {
  cleanupIdleWorkflowPods,
  reconcileActiveRunCounts,
} from "../services/workflow-pool-service.js";
import { cleanupIdlePersistentAgentPods } from "../services/persistent-agent-pool-service.js";
import {
  cleanupZombieWorkflowRuns,
  cleanupOrphanedRepoTasks,
} from "../services/zombie-cleanup-service.js";
import { getRuntime } from "../services/container-service.js";
import { K8sWorkloadManager } from "../services/k8s-workload-service.js";
import { TaskState, parseIntEnv, describeError } from "@optio/shared";
import * as taskService from "../services/task-service.js";
import { enqueueReconcile } from "../services/reconcile-queue.js";
import { cleanupExpiredSessions } from "../services/session-service.js";
import { publishEvent } from "../services/event-bus.js";
import { logger } from "../logger.js";
import { recordPodHealthEvent } from "../telemetry/metrics.js";
import { emitPodHealthEventLog } from "../telemetry/logs.js";
import { instrumentWorkerProcessor } from "../telemetry/instrument-worker.js";

import { getBullMQOptions } from "../services/redis-config.js";
import { scheduleRepeat } from "../services/repeat-jobs.js";
import { underPollerLease } from "../services/poller-lease.js";
import { removeRunHome } from "../utils/harness-config.js";
import { sweepFinishedRunHomes } from "../services/run-home-sweep-service.js";

const bullmqOpts = getBullMQOptions();

export const repoCleanupQueue = new Queue("repo-cleanup", { ...bullmqOpts });

async function recordHealthEvent(
  repoPodId: string,
  repoUrl: string,
  eventType: string,
  podName: string | null,
  message: string,
) {
  await db.insert(podHealthEvents).values({
    repoPodId,
    repoUrl,
    eventType,
    podName,
    message,
  });
  logger.info({ repoPodId, eventType, message }, "Pod health event");

  // Telemetry: record pod health event metric and log
  recordPodHealthEvent(eventType, repoUrl);
  emitPodHealthEventLog(eventType, podName ?? "unknown", repoUrl);
}

/**
 * A StatefulSet pod whose first start outlasted its creator's wait: the
 * creator marked the row `error` before it recorded a pod name, the
 * StatefulSet stayed, and its controller started the pod later (a quota was
 * raised, an image pull finished). A dispatch refuses such a row and never
 * creates over it, so the sweep is what puts it back in service: once the pod
 * the StatefulSet keeps at that ordinal is running, the row is marked ready
 * the way its creator would have. Anything else — no pod, a pod not running,
 * a cluster that can't be asked — leaves the row as it is. A `provisioning`
 * row with no name is its live creator's and is never touched.
 */
async function adoptLateStatefulSetPod(pod: {
  id: string;
  repoUrl: string;
  state: string;
  managedBy: string | null;
  statefulSetName: string | null;
  instanceIndex: number;
}): Promise<void> {
  if (pod.managedBy !== "statefulset" || pod.state !== "error" || !pod.statefulSetName) return;
  const podName = K8sWorkloadManager.podNameForOrdinal(pod.statefulSetName, pod.instanceIndex);
  try {
    const status = await getRuntime().status({ id: podName, name: podName });
    if (status.state !== "running") return;
  } catch (err) {
    if (!isPodNotFound(err)) {
      logger.warn({ err, podId: pod.id }, "Pod status unavailable; retaining workload");
    }
    return;
  }
  // Only the row as it was read: still failed, still without a pod.
  const adopted = await db
    .update(agentPods)
    .set({ podName, podId: podName, state: "ready", errorMessage: null, updatedAt: new Date() })
    .where(
      sql`${agentPods.id} = ${pod.id} AND ${agentPods.state} = 'error' AND ${agentPods.podName} IS NULL`,
    )
    .returning({ id: agentPods.id });
  if (adopted.length === 0) return;
  await recordHealthEvent(
    pod.id,
    pod.repoUrl,
    "healthy",
    podName,
    "Pod started after its provisioning wait ended",
  );
}

/**
 * Both ticks (the health check and the faster stall check) run the same
 * sweep, one instance at a time (a poller lease); every write in it is a
 * conditional update or a CAS transition, so an overlap is harmless.
 */
export function startRepoCleanupWorker() {
  void scheduleRepeat(
    repoCleanupQueue,
    "repo-cleanup.health-check",
    parseIntEnv("OPTIO_HEALTH_CHECK_INTERVAL", 60000),
  ).catch(() => {});

  // Dedicated stall-check cadence (30s) — more responsive than the 60s health-check
  void scheduleRepeat(
    repoCleanupQueue,
    "repo-cleanup.stall-check",
    parseIntEnv("OPTIO_STALL_CHECK_INTERVAL", 30000),
  ).catch(() => {});

  const worker = new Worker(
    "repo-cleanup",
    instrumentWorkerProcessor("repo-cleanup", async () => {
      await underPollerLease("repo-cleanup", () => sweepPods());
    }),
    {
      ...bullmqOpts,
      concurrency: 1,
    },
  );

  worker.on("failed", (_job, err) => {
    logger.error({ err }, "Health check failed");
  });

  return worker;
}

/** One sweep: pod health, stalls, idle cleanup, expired sessions, finished run homes. */
export async function sweepPods(): Promise<void> {
  const rt = getRuntime();
  const pods = (await listRepoPods()).map((p) => ({ ...p, repoUrl: p.poolKey }));

  for (const pod of pods) {
    // Skip pods without a K8s name. For bare pods, also skip "provisioning"
    // (still being created). For StatefulSet pods, "provisioning" means
    // recovering from a crash — we need to check if they've come back.
    if (!pod.podName) {
      await adoptLateStatefulSetPod(pod);
      continue;
    }
    if (pod.state === "provisioning" && pod.managedBy !== "statefulset") continue;

    try {
      const status = await rt.status({
        id: pod.podId ?? pod.podName,
        name: pod.podName,
      });

      if (status.state === "failed" || status.state === "unknown") {
        const isOom = status.reason?.includes("OOMKilled") ?? false;
        const eventType = isOom ? "oom_killed" : "crashed";
        const message = isOom
          ? `Pod OOM killed: ${status.reason}`
          : `Pod ${status.state}: ${status.reason ?? "unknown reason"}`;

        await recordHealthEvent(pod.id, pod.repoUrl, eventType, pod.podName, message);

        // Mark worktrees dirty for tasks on this pod and wake the
        // reconciler — it observes pod.phase=error from the snapshot and
        // fires the FAILED transition via decideRunning / decideProvisioning.
        const activeTasks = await db
          .select({ id: tasks.id, state: tasks.state })
          .from(tasks)
          .where(
            sql`${tasks.repoUrl} = ${pod.repoUrl} AND ${tasks.state} IN ('running', 'provisioning')`,
          );

        for (const task of activeTasks) {
          try {
            await updateWorktreeState(task.id, "dirty");
            await taskService.updateTaskResult(task.id, undefined, message);
            await enqueueReconcile({ kind: "repo", id: task.id }, { reason: `pod_${eventType}` });
          } catch {}
        }

        if (pod.managedBy === "statefulset") {
          // StatefulSet pods auto-restart (restartPolicy: Always).
          // Mark as provisioning and wait for recovery rather than deleting.
          await db
            .update(agentPods)
            .set({
              state: "provisioning",
              activeCount: 0,
              errorMessage: message,
              updatedAt: new Date(),
            })
            .where(eq(agentPods.id, pod.id));

          logger.warn(
            { repoUrl: pod.repoUrl, podName: pod.podName, eventType },
            "StatefulSet pod crashed — waiting for auto-restart",
          );
        } else {
          // Bare pod: delete and clear record for auto-recreation
          await db
            .update(agentPods)
            .set({
              state: "error",
              errorMessage: message,
              updatedAt: new Date(),
            })
            .where(eq(agentPods.id, pod.id));

          try {
            await deleteNetworkPolicy(pod.podName).catch(() => {});
            await rt.destroy({ id: pod.podId ?? pod.podName, name: pod.podName });
          } catch {}
          await deletePod(pod.id);
          await recordHealthEvent(
            pod.id,
            pod.repoUrl,
            "restarted",
            pod.podName,
            "Pod record cleared for auto-recreation",
          );

          logger.warn(
            { repoUrl: pod.repoUrl, podName: pod.podName, eventType },
            "Unhealthy pod cleaned up",
          );
        }
      } else if (
        status.state === "running" &&
        (pod.state === "error" || pod.state === "provisioning")
      ) {
        // Pod recovered (StatefulSet auto-restart, or unexpected recovery)
        await db
          .update(agentPods)
          .set({ state: "ready", errorMessage: null, updatedAt: new Date() })
          .where(eq(agentPods.id, pod.id));
        await recordHealthEvent(pod.id, pod.repoUrl, "healthy", pod.podName, "Pod recovered");
      }
    } catch (err) {
      if (!isPodNotFound(err)) {
        logger.warn({ err, podId: pod.id }, "Pod status unavailable; retaining workload");
        continue;
      }
      if (pod.managedBy === "statefulset") {
        // StatefulSet pod not found — it may be restarting. Mark as provisioning.
        await db
          .update(agentPods)
          .set({
            state: "provisioning",
            activeCount: 0,
            errorMessage: `Pod not found, may be restarting: ${describeError(err)}`,
            updatedAt: new Date(),
          })
          .where(eq(agentPods.id, pod.id));
      } else {
        // Bare pod not found — clean up the record
        if (pod.podName) {
          await deleteNetworkPolicy(pod.podName).catch(() => {});
        }
        await deletePod(pod.id);
        await recordHealthEvent(
          pod.id,
          pod.repoUrl,
          "crashed",
          pod.podName,
          `Pod not found in cluster: ${describeError(err)}`,
        );
      }
    }
  }

  // Clean up orphaned worktrees inside running pods
  for (const pod of pods) {
    if (!pod.podName || pod.state !== "ready") continue;

    try {
      // List worktrees in the pod
      const session = await rt.exec(
        { id: pod.podId ?? pod.podName, name: pod.podName },
        ["bash", "-c", "ls /workspace/tasks/ 2>/dev/null || echo ''"],
        { tty: false },
      );

      let output = "";
      for await (const chunk of session.stdout as AsyncIterable<Buffer>) {
        output += chunk.toString();
      }
      session.close();

      const worktreeIds = output.trim().split("\n").filter(Boolean);
      if (worktreeIds.length === 0) continue;

      // State-aware worktree cleanup:
      // - "active" / "preserved" worktrees: leave alone, except a completed
      //   task's preserved one (its PR merged; nothing can resume in it)
      // - "dirty" worktrees for failed tasks WITH retries remaining: leave for same-pod retry
      // - "dirty" worktrees for failed tasks WITHOUT retries: remove after grace period
      // - completed/cancelled tasks: remove after grace period
      // - PR review runs: leave alone while in flight, remove after grace period once finished
      // - Neither found: orphan, remove immediately
      const WORKTREE_GRACE_MS = 120_000; // 2 minutes after terminal state before cleanup
      for (const taskId of worktreeIds) {
        const [task] = await db
          .select({
            state: tasks.state,
            updatedAt: tasks.updatedAt,
            worktreeState: tasks.worktreeState,
            retryCount: tasks.retryCount,
            maxRetries: tasks.maxRetries,
          })
          .from(tasks)
          .where(eq(tasks.id, taskId));

        if (!task) {
          // PR review runs check out their worktree under the run id, which
          // has no tasks row. A review still in flight is using it; a finished
          // one is removed after the same grace period as a terminal task.
          const [reviewRun] = await db
            .select({ state: prReviewRuns.state, updatedAt: prReviewRuns.updatedAt })
            .from(prReviewRuns)
            .where(eq(prReviewRuns.id, taskId));
          if (reviewRun) {
            const isReviewInFlight = ["queued", "provisioning", "running"].includes(
              reviewRun.state,
            );
            if (isReviewInFlight) continue;
            const reviewAge = Date.now() - new Date(reviewRun.updatedAt).getTime();
            if (reviewAge <= WORKTREE_GRACE_MS) continue;
          }

          // No task or review run found (or a finished review past its grace
          // period) — orphan worktree, clean it up
          try {
            const cleanSession = await rt.exec(
              { id: pod.podId ?? pod.podName, name: pod.podName },
              [
                "bash",
                "-c",
                `cd /workspace/repo && git worktree remove --force /workspace/tasks/${taskId} 2>/dev/null; rm -rf /workspace/tasks/${taskId}; ${removeRunHome(taskId)}`,
              ],
              { tty: false },
            );
            for await (const _ of cleanSession.stdout as AsyncIterable<Buffer>) {
            }
            cleanSession.close();
            await recordHealthEvent(
              pod.id,
              pod.repoUrl,
              "orphan_cleaned",
              pod.podName,
              `Cleaned orphan worktree for task ${taskId}`,
            );
          } catch {}
          continue;
        }

        // Preserve worktrees for active tasks and tasks awaiting resume.
        // `completed` is final: a worktree preserved while the PR was open
        // is no longer awaited by anything once it merged.
        if (task.worktreeState === "active") continue;
        if (task.worktreeState === "preserved" && task.state !== "completed") continue;
        if (["running", "provisioning", "pr_opened", "needs_attention"].includes(task.state)) {
          continue;
        }

        // For failed tasks with retries remaining, keep worktree for same-pod retry
        if (
          task.state === "failed" &&
          task.worktreeState === "dirty" &&
          task.retryCount < task.maxRetries
        ) {
          continue;
        }

        // Terminal state or failed with no retries — clean up after grace period
        const age = task.updatedAt ? Date.now() - new Date(task.updatedAt).getTime() : 0;
        if (age > WORKTREE_GRACE_MS) {
          try {
            const cleanSession = await rt.exec(
              { id: pod.podId ?? pod.podName, name: pod.podName },
              [
                "bash",
                "-c",
                `cd /workspace/repo && git worktree remove --force /workspace/tasks/${taskId} 2>/dev/null; rm -rf /workspace/tasks/${taskId}; ${removeRunHome(taskId)}`,
              ],
              { tty: false },
            );
            for await (const _ of cleanSession.stdout as AsyncIterable<Buffer>) {
            }
            cleanSession.close();

            await updateWorktreeState(taskId, "removed");
            await recordHealthEvent(
              pod.id,
              pod.repoUrl,
              "orphan_cleaned",
              pod.podName,
              `Cleaned worktree for task ${taskId} (state: ${task.state})`,
            );
          } catch {}
        }
      }
    } catch {
      // Pod may not be accessible — skip
    }
  }

  // ── Soft stall detection ──────────────────────────────────────────────
  // Flag running tasks that have been silent beyond their threshold.
  // This does NOT fail/retry the task — it's an observable warning only.
  try {
    // Local runs report activity on their terminal, not the pod task row.
    // Their daemon and local-run-service own liveness and completion.
    const runningTasks = await db
      .select({
        id: tasks.id,
        repoUrl: tasks.repoUrl,
        workspaceId: tasks.workspaceId,
        lastActivityAt: tasks.lastActivityAt,
        activitySubstate: tasks.activitySubstate,
      })
      .from(tasks)
      .where(
        sql`${tasks.runTarget} = 'cluster'
            AND ${tasks.state} = 'running' AND ${tasks.lastActivityAt} IS NOT NULL`,
      );

    // Cache repo configs to avoid repeated queries
    const repoConfigCache = new Map<string, typeof repos.$inferSelect | null>();

    for (const task of runningTasks) {
      const now = Date.now();
      const lastActivity = new Date(task.lastActivityAt!).getTime();
      const silentForMs = now - lastActivity;

      // Get per-repo threshold
      let repoConfig = repoConfigCache.get(task.repoUrl);
      if (repoConfig === undefined) {
        const [rc] = await db.select().from(repos).where(eq(repos.repoUrl, task.repoUrl));
        repoConfig = rc ?? null;
        repoConfigCache.set(task.repoUrl, repoConfig);
      }
      const threshold = taskService.getStallThresholdForRepo(repoConfig);

      if (silentForMs >= threshold && task.activitySubstate !== "stalled") {
        // Mark as stalled
        await db.update(tasks).set({ activitySubstate: "stalled" }).where(eq(tasks.id, task.id));

        // Get last log summary for the stall event
        const lastLogSummary = await taskService.getLastLogSummary(task.id);

        await publishEvent({
          type: "task:stalled",
          taskId: task.id,
          lastActivityAt: task.lastActivityAt!.toISOString(),
          silentForMs,
          lastLogSummary,
          timestamp: new Date().toISOString(),
        });

        logger.info({ taskId: task.id, silentForMs, threshold }, "Task flagged as stalled (soft)");
      } else if (silentForMs < threshold && task.activitySubstate === "stalled") {
        // Recovered — activity flush in task-worker already handles this,
        // but catch edge cases here too
        await db.update(tasks).set({ activitySubstate: "recovered" }).where(eq(tasks.id, task.id));

        await publishEvent({
          type: "task:recovered",
          taskId: task.id,
          silentWasMs: silentForMs,
          timestamp: new Date().toISOString(),
        });

        logger.info({ taskId: task.id }, "Task recovered from stall");
      }
    }
  } catch (err) {
    logger.warn({ err }, "Soft stall detection pass failed");
  }

  // Detect stale running/provisioning tasks (agent exec died without updating state).
  //
  // TODO(reconciler): move this block into the reconciler. It needs:
  //   1. Stale-retry counter exposed in the snapshot (count of
  //      auto_retry_stale events) so the decision function can cap retries.
  //   2. A new side-effect action in the executor that calls
  //      killOrphanedAgentInPod + updateWorktreeState before the
  //      FAILED→QUEUED transition.
  //   3. An "escalate to NEEDS_ATTENTION on cleanup failure" branch in
  //      decideRunning, which today only emits a plain FAILED transition.
  // Until then, this loop owns stall recovery for tasks whose updatedAt
  // hasn't moved in OPTIO_STALE_TASK_MS — the reconciler's heartbeat-based
  // decideRunning stall handler is a safety net, not a replacement.
  const STALE_TASK_MS = parseIntEnv("OPTIO_STALE_TASK_MS", 600000); // 10 min
  const staleTasks = await db
    .select()
    .from(tasks)
    .where(
      sql`${tasks.runTarget} = 'cluster'
              AND ${tasks.state} IN ('running', 'provisioning')
              AND ${tasks.updatedAt} < NOW() - INTERVAL '1 millisecond' * ${STALE_TASK_MS}`,
    );

  for (const task of staleTasks) {
    try {
      // Silence cannot prove that side effects did not happen. Preserve
      // the checkout and require explicit recovery instead of replaying.
      await updateWorktreeState(task.id, "preserved");
      await taskService.transitionTask(
        task.id,
        task.state === "running" ? TaskState.NEEDS_ATTENTION : TaskState.FAILED,
        "stale_recovery_required",
        "Execution stopped reporting progress. Workspace preserved; inspect the process and its last results before resuming.",
      );
    } catch (err) {
      logger.warn({ err, taskId: task.id }, "Failed to mark stale task for recovery");
    }
  }

  // Reconcile each repo pod's active count to catch any drift
  const reconciled = await reconcileActiveTaskCounts();
  if (reconciled > 0) {
    logger.info({ reconciled }, "Reconciled repo pod activeTaskCounts");
  }

  // Clean up idle pods (existing behavior)
  const cleaned = await cleanupIdleRepoPods();
  if (cleaned > 0) {
    logger.info({ cleaned }, "Cleaned up idle repo pods");
  }

  // Clean up idle workflow pods, after repairing their counts the same way
  try {
    const runCountsFixed = await reconcileActiveRunCounts();
    if (runCountsFixed > 0) {
      logger.info({ runCountsFixed }, "Reconciled workflow pod active counts");
    }
    const workflowCleaned = await cleanupIdleWorkflowPods();
    if (workflowCleaned > 0) {
      logger.info({ workflowCleaned }, "Cleaned up idle workflow pods");
    }
  } catch (err) {
    logger.warn({ err }, "Failed to clean up idle workflow pods");
  }

  // Clean up persistent agent pods past their warm window.
  try {
    const paCleaned = await cleanupIdlePersistentAgentPods();
    if (paCleaned > 0) {
      logger.info({ paCleaned }, "Cleaned up idle persistent agent pods");
    }
  } catch (err) {
    logger.warn({ err }, "Failed to clean up idle persistent agent pods");
  }

  // Run homes of finished runs (the run protocol's directories in the
  // pods): the attached worker removes them; this is the backstop.
  try {
    const homes = await sweepFinishedRunHomes();
    if (homes > 0) logger.info({ homes }, "Removed finished run homes");
  } catch (err) {
    logger.warn({ err }, "Failed to sweep run homes");
  }

  // Detect zombie workflow_runs (running but pod terminated/gone)
  try {
    const zombieRuns = await cleanupZombieWorkflowRuns();
    if (zombieRuns > 0) {
      logger.info({ zombieRuns }, "Cleaned up zombie workflow runs");
    }
  } catch (err) {
    logger.warn({ err }, "Failed to clean up zombie workflow runs");
  }

  // Detect orphaned repo tasks (running but pod record gone)
  try {
    const orphanedTasks = await cleanupOrphanedRepoTasks();
    if (orphanedTasks > 0) {
      logger.info({ orphanedTasks }, "Cleaned up orphaned repo tasks");
    }
  } catch (err) {
    logger.warn({ err }, "Failed to clean up orphaned repo tasks");
  }

  // Clean up expired auth sessions
  try {
    const expiredSessions = await cleanupExpiredSessions();
    if (expiredSessions > 0) {
      logger.info({ expiredSessions }, "Cleaned up expired sessions");
    }
  } catch (err) {
    logger.warn({ err }, "Failed to clean up expired sessions");
  }
}
