/** Shared by the HTTP controls and MCP; authorization belongs to the caller. */
import { TaskState } from "@optio/shared";
import { and, eq, gt } from "drizzle-orm";
import { db } from "../db/client.js";
import { FRESH_PROVISIONING } from "./provisioning-retry.js";
import { queuedStart, storeResumeData } from "./resume-data.js";
import { tasks } from "../db/schema.js";
import { RunPrunedError, isPromptPruned } from "./pruned-run.js";
import * as taskService from "./task-service.js";
import { taskQueue } from "../workers/task-worker.js";

export class TaskControlError extends Error {
  readonly status = 409;
}
export type TaskControl = "cancel" | "retry" | "resume" | "restart" | "redo" | "run-now";
export async function controlTask(
  id: string,
  action: TaskControl,
  opts: {
    prompt?: string;
    userId?: string;
    task?: NonNullable<Awaited<ReturnType<typeof taskService.getTask>>>;
  } = {},
) {
  const task = opts.task ?? (await taskService.getTask(id));
  if (!task) throw new TaskControlError("Task not found");
  // Past the run retention the prompt is gone: no control runs the task again,
  // not even a resume or restart with a new prompt (its context would be gone
  // too). transitionTask and forceRedoTask refuse it as well; this says so
  // before anything else is touched.
  if (action !== "cancel" && isPromptPruned(task))
    throw new RunPrunedError(task.state as TaskState);
  if (action === "cancel")
    return taskService.transitionTask(
      id,
      TaskState.CANCELLED,
      "user_cancel",
      undefined,
      opts.userId,
    );
  if (action === "resume" && !["needs_attention", "failed"].includes(task.state))
    throw new TaskControlError(`Cannot resume task in ${task.state} state`);
  if (action === "restart" && !["needs_attention", "failed", "pr_opened"].includes(task.state))
    throw new TaskControlError(`Cannot force-restart task in ${task.state} state`);
  if (action === "run-now" && task.state !== "queued")
    throw new TaskControlError("Task is not in queued state");
  if (action === "redo" || action === "run-now") {
    const start = action === "run-now" ? await queuedStart(id) : 0;
    const pending = await taskQueue.getJobs(["waiting", "delayed", "prioritized"]);
    for (const job of pending) {
      if (job.data?.taskId !== id) continue;
      // A resume no worker has seen yet: its message goes on the row (resume-data.ts).
      if (action === "run-now") await storeResumeData(job.data, start);
      await job.remove().catch(() => {});
    }
  }
  let updated;
  let data: Parameters<typeof taskQueue.add>[1] = { taskId: id };
  if (action === "redo") updated = await taskService.forceRedoTask(id);
  else if (action === "run-now") {
    await db
      .update(tasks)
      .set({ ignoreOffPeak: true, ...FRESH_PROVISIONING, updatedAt: new Date() })
      .where(eq(tasks.id, id));
  } else if (action === "retry" && task.state === TaskState.QUEUED) {
    return startWaitingTask(id);
  } else if (action === "retry") {
    updated = await taskService.transitionTask(
      id,
      TaskState.QUEUED,
      "user_retry",
      undefined,
      opts.userId,
    );
    if (task.prUrl) data = { ...data, restartFromBranch: true };
    else if (task.lastPodId) data = { ...data, reuseWorktree: true };
  } else if (action === "resume") {
    await taskService.transitionTask(id, TaskState.QUEUED, "user_resume", opts.prompt);
    data = {
      ...data,
      resumeSessionId: task.sessionId,
      resumePrompt: opts.prompt ?? "Continue working on this task.",
    };
  } else {
    const prompt = opts.prompt ?? buildRestartPrompt(task);
    await taskService.transitionTask(id, TaskState.QUEUED, "force_restart", prompt.slice(0, 200));
    data = { ...data, resumePrompt: prompt, restartFromBranch: !!task.prUrl };
  }
  await taskQueue.add("process-task", data, {
    jobId: `${id}-${action === "run-now" ? "runnow" : action}-${Date.now()}`,
    ...(action === "run-now" ? { priority: task.priority ?? 100 } : { attempts: 1 }),
  });
  return updated ?? taskService.getTask(id);
}

/** Retry on a task that waits to be tried again (provisioning-retry.ts): it starts now. */
async function startWaitingTask(id: string) {
  const [task] = await db
    .update(tasks)
    .set({ ...FRESH_PROVISIONING, updatedAt: new Date() })
    .where(
      and(
        eq(tasks.id, id),
        eq(tasks.state, TaskState.QUEUED),
        gt(tasks.provisioningRetryAt, new Date()),
      ),
    )
    .returning();
  if (!task) throw new TaskControlError("Task is already queued");
  // The waiting job, brought forward: it may carry a resume's prompt. A new
  // one when the queue lost it.
  for (const job of await taskQueue.getDelayed()) {
    if (job.data?.taskId !== id) continue;
    if (
      await job.promote().then(
        () => true,
        () => false,
      )
    )
      return task;
  }
  await taskQueue.add(
    "process-task",
    { taskId: id },
    { jobId: `${id}-retry-${Date.now()}`, attempts: 1 },
  );
  return task;
}

function buildRestartPrompt(task: {
  prUrl?: string | null;
  prNumber?: number | null;
  prChecksStatus?: string | null;
  prReviewStatus?: string | null;
  prReviewComments?: string | null;
  errorMessage?: string | null;
}): string {
  const parts: string[] = [];

  if (task.prUrl) {
    parts.push(`You have an existing PR (${task.prUrl}) on this branch. Do NOT create a new PR.`);
  }

  if (task.prChecksStatus === "conflicts") {
    parts.push(
      "Your PR has merge conflicts with the base branch. Please:\n1. Run `git fetch origin && git rebase origin/main`\n2. Resolve any conflicts\n3. Run the tests to make sure everything still works\n4. Force-push: `git push --force-with-lease`",
    );
  } else if (task.prChecksStatus === "failing") {
    parts.push(
      "CI checks are failing on the PR. Investigate the failures, fix the issues, and push.",
    );
  }

  if (task.prReviewStatus === "changes_requested" && task.prReviewComments) {
    parts.push(
      `A reviewer requested changes:\n\n${task.prReviewComments}\n\nPlease address this feedback.`,
    );
  }

  if (task.errorMessage) {
    parts.push(`The previous run failed with: ${task.errorMessage}`);
  }

  if (parts.length === 0) {
    parts.push("Continue working on this task. Review the current state and fix any issues.");
  }

  return parts.join("\n\n");
}
