import { randomUUID } from "node:crypto";
import { errorMessage } from "../utils/log-errors.js";
import { eq, desc, and, or, ilike, gte, lte, isNull, sql, type SQL } from "drizzle-orm";
import { dropQueuedMessages, withoutResumeData } from "./resume-data.js";
import { ensurePrimaryPrRow, prNumberFromUrl } from "./task-pr-service.js";
import { db } from "../db/client.js";
import {
  FRESH_PROVISIONING,
  PROVISIONING_WAIT_OVER,
  provisioningWaitIsOver,
} from "./provisioning-retry.js";
import { tasks, taskEvents, taskLogs, users, repos, workRuns } from "../db/schema.js";
import * as runLogService from "./run-log-service.js";
import {
  TaskState,
  transition,
  InvalidTransitionError,
  normalizeRepoUrl,
  toLocalAgentKind,
  stripNul,
  type CreateTaskInput,
  type WorkSettings,
} from "@optio/shared";
import { publishEvent } from "./event-bus.js";
import { stallThresholdMs } from "./stall-settings.js";
import { RunPrunedError, isPromptPruned } from "./pruned-run.js";
import { visibleOwner, type Actor } from "./ownership.js";
import { repoDefaultBranch } from "./repo-service.js";
import { logger } from "../logger.js";
import { enqueueWebhookEvent } from "../workers/webhook-worker.js";
import type { WebhookEvent } from "./webhook-service.js";
import { recordStateTransition } from "../telemetry/metrics.js";
import { emitStateTransitionLog } from "../telemetry/logs.js";
import { updatedAtMatches } from "../utils/pg-timestamp.js";

/**
 * Thrown when a state transition fails because another worker changed the
 * state between our read and write (atomic conditional update returned 0 rows).
 */
export class StateRaceError extends Error {
  constructor(
    public readonly attemptedFrom: TaskState,
    public readonly attemptedTo: TaskState,
    public readonly actualState: TaskState | undefined,
  ) {
    super(
      `State race: expected ${attemptedFrom} → ${attemptedTo}, but state is now ${actualState ?? "unknown"}`,
    );
    this.name = "StateRaceError";
  }
}

/** Caller-supplied task metadata without the system's own keys: the run retention's and the worker's (resume-data.ts). */
function withoutRetentionMarker(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!metadata) return metadata;
  const { retention: _retention, resume: _resume, ...rest } = metadata;
  return rest;
}

export async function createTask(
  input: CreateTaskInput & {
    id?: string;
    workspaceId?: string | null;
    /** The work definition (scheduled Task) spawning it. */
    workId?: string | null;
    /** Null = the organization's; see services/work-ownership.ts. */
    ownerUserId?: string | null;
    /** Secrets (by name) the agent gets in its pod; null = the workspace's default. */
    podSecrets?: string[] | null;
    /** What it changes about the repo's agent environment; null = the repo's. */
    settings?: WorkSettings | null;
    /** When / by whom a person confirmed `autoMerge: true` (shared work/auto-merge.ts). */
    autoMergeConfirmedAt?: Date | null;
    autoMergeConfirmedBy?: string | null;
  },
) {
  if (input.id) {
    const existing = await getTask(input.id);
    if (existing) return existing;
  }
  // No branch given = the repo's default branch, not "main" (#643).
  const repoBranch =
    input.repoBranch?.trim() || (await repoDefaultBranch(input.repoUrl, input.workspaceId));
  const id = input.id ?? randomUUID();
  const { admitRun } = await import("./agent-teams.js");
  const admit = await admitRun({ id, workId: input.workId });
  const task = await db.transaction(async (tx) => {
    await admit?.(tx);
    const [made] = await tx
      .insert(tasks)
      .values({
        id,
        title: input.title,
        prompt: input.prompt,
        repoUrl: normalizeRepoUrl(input.repoUrl),
        repoBranch,
        agentType: input.agentType,
        ticketSource: input.ticketSource,
        ticketExternalId: input.ticketExternalId,
        // `retention` is the run retention's own marker (services/pruned-run.ts):
        // never taken from a caller, who could otherwise lock their own task.
        metadata: withoutRetentionMarker(input.metadata),
        maxRetries: input.maxRetries ?? 3,
        priority: input.priority ?? 100,
        createdBy: input.createdBy ?? undefined,
        workspaceId: input.workspaceId ?? undefined,
        // Run location (validated upstream by local-run-service.validateRunLocation).
        runTarget: input.runTarget ?? "cluster",
        localHostId: input.runTarget === "local" ? (input.localHostId ?? null) : null,
        localDir: input.runTarget === "local" ? (input.localDir ?? null) : null,
        localSessionMode:
          input.runTarget === "local" ? (input.localSessionMode ?? "headless") : null,
        ownerUserId: input.ownerUserId ?? null,
        podSecrets: input.podSecrets ?? null,
        settings: input.settings ?? null,
        autoResume: input.autoResume ?? null,
        autoMerge: input.autoMerge ?? null,
        // Kept only with merging on (the reconciler reads it while the
        // deployment's merge confirmation is on).
        autoMergeConfirmedAt:
          input.autoMerge === true ? (input.autoMergeConfirmedAt ?? null) : null,
        autoMergeConfirmedBy:
          input.autoMerge === true ? (input.autoMergeConfirmedBy ?? null) : null,
        workId: input.workId ?? null,
      })
      .returning();
    return made;
  });

  await publishEvent({
    type: "task:created",
    taskId: task.id,
    title: task.title,
    timestamp: new Date().toISOString(),
    ownerUserId: task.ownerUserId ?? null,
  });

  return task;
}

/** Why a task can't be submitted as asked (the caller answers 400). */
export class TaskInputError extends Error {}

/**
 * The agent a new task runs: the one asked for, else the repo's default.
 * Throws `TaskInputError` when it can't run on a machine and the task would.
 */
export async function resolveTaskAgent(input: {
  agentType?: string | null;
  repoUrl: string;
  workspaceId?: string | null;
  runTarget?: string;
}): Promise<string> {
  let agentType = input.agentType ?? "";
  if (!agentType) {
    const { getRepoByUrl } = await import("./repo-service.js");
    const repo = await getRepoByUrl(input.repoUrl, input.workspaceId ?? null);
    agentType = repo?.defaultAgentType ?? "claude-code";
  }
  if (input.runTarget === "local" && !toLocalAgentKind(agentType)) {
    throw new TaskInputError(
      `${agentType} can't run on your machine — pick Claude Code, Codex, Cursor, Gemini, or OpenCode`,
    );
  }
  return agentType;
}

/**
 * Create a one-off repo task and put it in line: queued (and handed to the
 * task worker), or waiting on the tasks it depends on. The agent defaults to
 * the repo's. Returns the task in the state it moved to. Throws
 * `TaskInputError` before creating anything when the agent can't run where
 * asked, and after when a dependency can't be added (the task stays
 * pending, as the HTTP route always left it).
 */
export async function submitTask(
  input: Omit<CreateTaskInput, "agentType" | "dependsOn"> & {
    /** Chosen by the caller when something already refers to it (agent-teams.ts). */
    id?: string;
    agentType?: string | null;
    workspaceId?: string | null;
    ownerUserId?: string | null;
    podSecrets?: string[] | null;
    settings?: WorkSettings | null;
    autoMergeConfirmedAt?: Date | null;
    autoMergeConfirmedBy?: string | null;
    dependsOn?: string[];
  },
  userId?: string,
  /** Runs on the created (still pending) task before it is queued — e.g. to attach a PR. */
  beforeQueue?: (task: { id: string; repoUrl: string; state: string }) => Promise<void>,
) {
  const agentType = await resolveTaskAgent(input);
  const { dependsOn, ...rest } = input;
  const task = await createTask({ ...rest, agentType, createdBy: userId ?? input.createdBy });
  if (beforeQueue) await beforeQueue(task);
  if (dependsOn && dependsOn.length > 0) {
    const { addDependencies } = await import("./dependency-service.js");
    try {
      await addDependencies(task.id, dependsOn);
    } catch (err) {
      throw new TaskInputError(errorMessage(err));
    }
    return (
      (await transitionTask(
        task.id,
        TaskState.WAITING_ON_DEPS,
        "task_submitted_with_deps",
        undefined,
        userId,
      )) ?? task
    );
  }
  // The creation event can wake reconciliation on another server before this
  // request resumes. Only queue a still-pending task; never reset an attempt
  // that the other server has already started. Lock the check and transition
  // together so reconciliation cannot advance it between them.
  const submission = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).for("update");
    if (!current) throw new Error(`Task not found: ${task.id}`);
    if (current.state !== TaskState.PENDING) return { task: current, written: null };
    const written = await writeTransition(
      tx,
      task.id,
      TaskState.QUEUED,
      "task_submitted",
      undefined,
      userId,
    );
    return { task: written.updatedTask, written };
  });
  if (!submission.written) return submission.task;
  await announceTransition(submission.written);
  // Dynamic import: the task worker imports this module.
  const { taskQueue } = await import("../workers/task-worker.js");
  await taskQueue.add(
    "process-task",
    { taskId: task.id },
    {
      jobId: task.id,
      priority: task.priority ?? 100,
      attempts: task.maxRetries + 1,
      backoff: { type: "exponential", delay: 5000 },
    },
  );
  return submission.task;
}

export async function getTask(id: string) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, id));
  return task ?? null;
}

/**
 * The most recent task whose PR is `prUrl`, across all workspaces (the
 * GitHub merge webhook is not workspace-scoped). Null when none matches.
 */
export async function getTaskByPrUrl(prUrl: string) {
  if (!prUrl) return null;
  const [task] = await db
    .select()
    .from(tasks)
    .where(eq(tasks.prUrl, prUrl))
    .orderBy(desc(tasks.createdAt))
    .limit(1);
  return task ?? null;
}

export async function listTasks(opts?: {
  state?: string;
  limit?: number;
  offset?: number;
  workspaceId?: string | null;
  /** Only the tasks this definition (a scheduled Task) spawned. */
  workId?: string;
  /** Only the tasks this viewer may see: the organization's and their own (see ownership.ts). */
  visibleTo?: Actor;
}) {
  const conditions = [];
  if (opts?.state) {
    conditions.push(eq(tasks.state, opts.state as any));
  }
  if (opts?.workspaceId) {
    conditions.push(eq(tasks.workspaceId, opts.workspaceId));
  }
  if (opts?.workId) {
    conditions.push(eq(tasks.workId, opts.workId));
  }
  if (opts?.visibleTo) {
    const visible = visibleOwner(tasks.ownerUserId, opts.visibleTo);
    if (visible) conditions.push(visible);
  }

  let query = db.select().from(tasks).orderBy(desc(tasks.createdAt));
  if (conditions.length > 0) {
    query = query.where(and(...conditions)) as typeof query;
  }
  if (opts?.limit) {
    query = query.limit(opts.limit) as typeof query;
  }
  if (opts?.offset) {
    query = query.offset(opts.offset) as typeof query;
  }
  return query;
}

export interface SearchTasksOpts {
  q?: string;
  state?: string;
  repoUrl?: string;
  agentType?: string;
  taskType?: string;
  costMin?: string;
  costMax?: string;
  createdAfter?: string;
  createdBefore?: string;
  author?: string;
  cursor?: string;
  limit?: number;
  workspaceId?: string | null;
  /** Only the tasks this viewer may see (see ownership.ts). */
  visibleTo?: Actor;
}

export async function searchTasks(opts: SearchTasksOpts) {
  const limit = opts.limit ?? 50;
  const conditions = [];

  // Workspace filter
  if (opts.workspaceId) {
    conditions.push(eq(tasks.workspaceId, opts.workspaceId));
  }
  if (opts.visibleTo) {
    const visible = visibleOwner(tasks.ownerUserId, opts.visibleTo);
    if (visible) conditions.push(visible);
  }

  // Full-text search on title and prompt
  if (opts.q) {
    const pattern = `%${opts.q}%`;
    conditions.push(or(ilike(tasks.title, pattern), ilike(tasks.prompt, pattern))!);
  }

  // Exact field filters
  if (opts.state) {
    conditions.push(eq(tasks.state, opts.state as any));
  }
  if (opts.repoUrl) {
    conditions.push(eq(tasks.repoUrl, normalizeRepoUrl(opts.repoUrl)));
  }
  if (opts.agentType) {
    conditions.push(eq(tasks.agentType, opts.agentType));
  }
  if (opts.taskType) {
    conditions.push(eq(tasks.taskType, opts.taskType));
  }
  if (opts.author) {
    conditions.push(eq(tasks.createdBy, opts.author));
  }

  // Cost range (costUsd is stored as text, cast to numeric for comparison)
  if (opts.costMin) {
    conditions.push(sql`CAST(${tasks.costUsd} AS numeric) >= ${Number(opts.costMin)}`);
  }
  if (opts.costMax) {
    conditions.push(sql`CAST(${tasks.costUsd} AS numeric) <= ${Number(opts.costMax)}`);
  }

  // Date range — filter on updatedAt so actively running tasks (which may have
  // been created days ago) still appear in time-filtered views
  if (opts.createdAfter) {
    conditions.push(gte(tasks.updatedAt, new Date(opts.createdAfter)));
  }
  if (opts.createdBefore) {
    conditions.push(lte(tasks.updatedAt, new Date(opts.createdBefore)));
  }

  // Cursor-based pagination: cursor is base64 of "createdAt|id"
  if (opts.cursor) {
    const decoded = Buffer.from(opts.cursor, "base64").toString();
    const sepIdx = decoded.indexOf("|");
    if (sepIdx !== -1) {
      const cursorDate = decoded.slice(0, sepIdx);
      const cursorId = decoded.slice(sepIdx + 1);
      conditions.push(
        or(
          sql`${tasks.createdAt} < ${new Date(cursorDate)}`,
          and(eq(tasks.createdAt, new Date(cursorDate) as any), sql`${tasks.id} < ${cursorId}`),
        )!,
      );
    }
  }

  let query = db
    .select()
    .from(tasks)
    .orderBy(desc(tasks.createdAt), desc(tasks.id))
    .limit(limit + 1);

  if (conditions.length > 0) {
    query = query.where(and(...conditions)) as typeof query;
  }

  const results = await query;
  const hasMore = results.length > limit;
  const items = hasMore ? results.slice(0, limit) : results;

  let nextCursor: string | null = null;
  if (hasMore && items.length > 0) {
    const last = items[items.length - 1];
    nextCursor = Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString("base64");
  }

  return { tasks: items, nextCursor, hasMore };
}

/**
 * Where a transition's reads and writes run: the shared client, or a
 * transaction (a claim under the advisory lock, services/claim-lock.ts).
 */
export type TransitionExecutor = Pick<typeof db, "select" | "update" | "insert">;

export async function transitionTask(
  id: string,
  toState: TaskState,
  trigger: string,
  message?: string,
  userId?: string,
  extraFields?: Record<string, unknown>,
  expectedVersion?: Date,
  /** Lands only while this holds too (else a StateRaceError). */
  onlyIf?: SQL,
) {
  // The state change, its extra fields, the event row and (back to queued)
  // the attempt reset commit together. Extra fields or a version guard need
  // the transaction even when the target is not queued.
  const hasExtra = !!extraFields && Object.keys(extraFields).length > 0;
  const write = () =>
    toState === TaskState.QUEUED || hasExtra || expectedVersion || onlyIf
      ? db.transaction((tx) =>
          writeTransition(
            tx,
            id,
            toState,
            trigger,
            message,
            userId,
            hasExtra ? extraFields : undefined,
            expectedVersion,
            onlyIf,
          ),
        )
      : writeTransition(db, id, toState, trigger, message, userId, undefined, expectedVersion);
  const written = await write().catch((err) => {
    // A cancel is wanted whatever the task just moved to: once more, from there.
    if (toState !== TaskState.CANCELLED || expectedVersion || onlyIf) throw err;
    if (!(err instanceof StateRaceError)) throw err;
    return write();
  });
  await announceTransition(written);
  return written.updatedTask;
}

/**
 * NEEDS_ATTENTION then QUEUED in one transaction, so a failed or interrupted
 * second step cannot leave the task stuck between them. The announcements run
 * only after commit, in transition order.
 */
export async function transitionTaskThroughNeedsAttention(
  id: string,
  attention: { trigger: string; message?: string },
  queuedTrigger: string,
  extraFields?: Record<string, unknown>,
  expectedVersion?: Date,
) {
  const hasExtra = !!extraFields && Object.keys(extraFields).length > 0;
  const [first, second] = await db.transaction(async (tx) => {
    const needsAttention = await writeTransition(
      tx,
      id,
      TaskState.NEEDS_ATTENTION,
      attention.trigger,
      attention.message,
      undefined,
      hasExtra ? extraFields : undefined,
      expectedVersion,
    );
    const queued = await writeTransition(tx, id, TaskState.QUEUED, queuedTrigger);
    return [needsAttention, queued] as const;
  });
  await announceTransition(first);
  await announceTransition(second);
  return second.updatedTask;
}

/**
 * `transitionTask` inside a claim (`withClaimLock`): the CAS and its event
 * row on the claim's transaction, so they commit with it, and the
 * announcement — events, webhooks, the reconciler — registered to run once
 * it has committed. The updated task, or null when another worker won the
 * race (the shapes `tryTransitionTask` treats as lost), or put the task back
 * to wait for its next try meanwhile (provisioning-retry.ts).
 */
export async function claimTransitionIn(
  claim: { tx: TransitionExecutor; afterCommit(step: () => unknown): void },
  id: string,
  toState: TaskState,
  trigger: string,
) {
  try {
    const written = await writeTransition(
      claim.tx,
      id,
      toState,
      trigger,
      undefined,
      undefined,
      undefined,
      undefined,
      provisioningWaitIsOver(tasks.provisioningRetryAt),
    );
    claim.afterCommit(() => announceTransition(written));
    return written.updatedTask;
  } catch (err) {
    if (err instanceof StateRaceError || err instanceof InvalidTransitionError) return null;
    throw err;
  }
}

type WrittenTransition = Awaited<ReturnType<typeof writeTransition>>;

/** The run retention hasn't cleared this task's prompt (services/pruned-run.ts). */
const notPruned = sql`(${tasks.metadata} -> 'retention' ->> 'prunedAt') IS NULL`;

/** The read, validation, CAS update and event row of a transition. */
async function writeTransition(
  exec: TransitionExecutor,
  id: string,
  toState: TaskState,
  trigger: string,
  message?: string,
  userId?: string,
  extraFields?: Record<string, unknown>,
  expectedVersion?: Date,
  onlyIf?: SQL,
) {
  const [task] = await exec.select().from(tasks).where(eq(tasks.id, id));
  if (!task) throw new Error(`Task not found: ${id}`);

  const currentState = task.state as TaskState;
  transition(currentState, toState); // throws if invalid
  // Back to queued runs the agent on the task's prompt: one the run retention
  // removed would run nothing (services/pruned-run.ts). Every way back —
  // retry, resume, force-restart, a chat message, bulk retry, Slack, the
  // controller, the PR panel, the reconciler — comes through here.
  if (toState === TaskState.QUEUED && isPromptPruned(task)) {
    throw new RunPrunedError(currentState, toState);
  }

  const updateFields: Record<string, unknown> = {
    state: toState,
    updatedAt: new Date(),
  };

  if (toState === TaskState.RUNNING && !task.startedAt) {
    updateFields.startedAt = new Date();
  }
  // Stall detection: set lastActivityAt when entering running, reset substate when leaving
  if (toState === TaskState.RUNNING) {
    updateFields.lastActivityAt = new Date();
    // A new attempt: what the last one's processes did is not its work.
    updateFields.lastProgressAt = null;
    updateFields.activitySubstate = "active";
  }
  if (currentState === TaskState.RUNNING && toState !== TaskState.RUNNING) {
    updateFields.activitySubstate = "active";
  }
  if (
    toState === TaskState.COMPLETED ||
    toState === TaskState.FAILED ||
    toState === TaskState.CANCELLED
  ) {
    updateFields.completedAt = new Date();
  }
  // What a resume brought ends with a cancel: a later Retry is without it.
  if (toState === TaskState.CANCELLED) updateFields.metadata = withoutResumeData;
  // Clear error fields on successful completion (PR merged after prior errors)
  // and on PR-open: the agent can exit non-zero after opening a valid PR, in
  // which case updateTaskResult has already persisted e.g. "Exit code: 1".
  // A task with an open PR is not completed, but it must not look failed.
  if (toState === TaskState.COMPLETED || toState === TaskState.PR_OPENED) {
    updateFields.errorMessage = null;
    // Retain only the system's delivery outcome on a successful review.
    // The agent's own summary cannot establish whether it posted.
    updateFields.resultSummary =
      toState === TaskState.COMPLETED &&
      (trigger === "review_posted" || trigger === "review_delivery_unconfirmed")
        ? (message ?? null)
        : null;
  }
  // Store the reason when a task needs attention so the UI can display it
  if (toState === TaskState.NEEDS_ATTENTION) {
    updateFields.errorMessage = message || trigger;
  }
  // Reset fields when retrying/re-queuing
  if (toState === TaskState.QUEUED) {
    updateFields.errorMessage = null;
    updateFields.resultSummary = null;
    updateFields.completedAt = null;
    updateFields.startedAt = null;
    updateFields.containerId = null;
  }

  // Its wait is over once it is picked up.
  if (toState === TaskState.PROVISIONING) Object.assign(updateFields, PROVISIONING_WAIT_OVER);
  // Queued out of `provisioning` is a retry of the same start; from anywhere
  // else its agent had started, or a person asked.
  const fresh =
    toState === TaskState.QUEUED && currentState !== TaskState.PROVISIONING
      ? FRESH_PROVISIONING
      : {};

  // Atomic conditional update — only succeeds if state hasn't changed since we read it
  // (and, back to queued, if the run retention hasn't cleared the prompt since:
  // its sweep may mark the row between our read and this write).
  const update = (extra: Record<string, unknown> = {}) =>
    exec
      .update(tasks)
      .set({ ...fresh, ...extraFields, ...updateFields, ...extra })
      .where(
        and(
          eq(tasks.id, id),
          eq(tasks.state, currentState as any),
          toState === TaskState.QUEUED ? notPruned : undefined,
          expectedVersion ? updatedAtMatches(tasks.updatedAt, expectedVersion) : undefined,
          onlyIf,
        ),
      )
      .returning();
  // Back to queued is a new attempt (docs/plans/scale-out.md §2): no agent
  // started, nothing consumed, nobody attached — and the last attempt's
  // agent, if it was started, is stopped once this commits.
  let previous: runLogService.PreviousAttempt | null = null;
  let updated: Awaited<ReturnType<typeof update>>;
  if (toState === TaskState.QUEUED) {
    const reset = await runLogService.resetRunAttempt(
      exec,
      { kind: "work-run", id },
      async (fresh) => {
        const rows = await update(fresh);
        return rows.length > 0 ? rows : null;
      },
    );
    updated = reset.result ?? [];
    previous = reset.previous;
  } else {
    updated = await update();
  }

  if (updated.length === 0) {
    // Another worker changed the state between our read and write, or the
    // run retention cleared the prompt meanwhile.
    const [fresh] = await exec
      .select({ state: tasks.state, metadata: tasks.metadata })
      .from(tasks)
      .where(eq(tasks.id, id));
    if (toState === TaskState.QUEUED && fresh && isPromptPruned(fresh)) {
      throw new RunPrunedError(fresh.state as TaskState, toState);
    }
    throw new StateRaceError(currentState, toState, fresh?.state as TaskState);
  }

  await exec.insert(taskEvents).values({
    taskId: id,
    fromState: currentState,
    toState,
    trigger,
    message,
    userId,
  });

  return { id, task, currentState, toState, trigger, updatedTask: updated[0], previous };
}

/**
 * What follows a committed transition: metrics, the state event, linked
 * issue, webhooks, notifications, dependents, kills, and the reconciler.
 */
async function announceTransition(written: WrittenTransition) {
  const { id, task, currentState, toState, trigger, updatedTask } = written;
  const updated = [updatedTask];

  // Queued again: the last attempt's agent stops (a force-redo, a retry).
  runLogService.stopPreviousAttempt(written.previous);

  // Emit OTel state transition metric and log
  recordStateTransition(currentState, toState, trigger);
  emitStateTransitionLog(id, currentState, toState, trigger);

  await publishEvent({
    type: "task:state_changed",
    taskId: id,
    fromState: currentState,
    toState,
    timestamp: new Date().toISOString(),
    ownerUserId: updatedTask.ownerUserId ?? null,
    // Include task data so the frontend can update without refetching
    costUsd: updatedTask.costUsd ?? undefined,
    inputTokens: updatedTask.inputTokens ?? undefined,
    outputTokens: updatedTask.outputTokens ?? undefined,
    modelUsed: updatedTask.modelUsed ?? undefined,
    errorMessage: updatedTask.errorMessage ?? undefined,
  });

  // Close linked issue when task completes (GitHub or GitLab)
  if (
    toState === TaskState.COMPLETED &&
    (task.ticketSource === "github" || task.ticketSource === "gitlab") &&
    task.ticketExternalId
  ) {
    closeIssue(task.repoUrl, task.ticketExternalId, task.prUrl, task.workspaceId).catch((err) =>
      logger.warn({ err, taskId: id }, "Failed to close linked issue"),
    );
  }

  // The ticket round trip: the ticket hears how its work goes (ticket-writeback.ts;
  // nothing unless the provider's round trip is on).
  if (task.ticketSource && task.ticketExternalId) {
    import("./ticket-writeback.js")
      .then(({ onTicketWorkTransition }) =>
        onTicketWorkTransition({ taskId: id, toState, trigger, at: updatedTask.updatedAt }),
      )
      .catch((err) => logger.warn({ err, taskId: id }, "Failed to write back to the ticket"));
  }

  // Dispatch webhook notifications for relevant state changes
  const webhookEventMap: Partial<Record<TaskState, WebhookEvent>> = {
    [TaskState.COMPLETED]: task.taskType === "review" ? "review.completed" : "task.completed",
    [TaskState.FAILED]: "task.failed",
    [TaskState.NEEDS_ATTENTION]: "task.needs_attention",
    [TaskState.PR_OPENED]: "task.pr_opened",
  };
  const webhookEvent = webhookEventMap[toState];
  if (webhookEvent) {
    enqueueWebhookEvent(webhookEvent, {
      taskId: id,
      taskTitle: task.title,
      repoUrl: task.repoUrl,
      repoBranch: task.repoBranch,
      fromState: currentState,
      toState,
      prUrl: updated[0].prUrl ?? undefined,
      errorMessage: updated[0].errorMessage ?? undefined,
      taskType: task.taskType,
    }).catch((err) => logger.warn({ err, taskId: id }, "Failed to enqueue webhook event"));
  }

  // Send Slack notification (fire-and-forget)
  sendSlackNotificationForTask(updated[0], toState).catch((err) =>
    logger.warn({ err, taskId: id }, "Failed to send Slack notification"),
  );

  // Send push notification (fire-and-forget)
  import("./notification-service.js")
    .then(({ sendPushNotificationForTransition }) =>
      sendPushNotificationForTransition(updated[0], toState),
    )
    .catch((err) => logger.warn({ err, taskId: id }, "Failed to send push notification"));

  // iOS (APNs) + Android (FCM) alert + Watch refresh (fire-and-forget; no-op unless configured)
  import("./glance-service.js")
    .then(({ onTaskTransition }) => onTaskTransition(updated[0], toState))
    .catch((err) => logger.warn({ err, taskId: id }, "Failed to send native push notification"));

  // The result of work an @-mention started goes back to its thread (services/gitlab-bot/).
  import("./gitlab-bot/outcome.js")
    .then(({ onMentionedTaskTransition }) => onMentionedTaskTransition(id, toState))
    .catch((err) => logger.warn({ err, taskId: id }, "Failed to post the run's result"));

  // Handle task dependency graph: unblock dependents on completion, cascade on failure
  if (toState === TaskState.COMPLETED) {
    import("./dependency-service.js")
      .then(({ onDependencyComplete }) => onDependencyComplete(id))
      .catch((err) => logger.warn({ err, taskId: id }, "Failed to unblock dependent tasks"));
  }
  if (toState === TaskState.FAILED) {
    import("./dependency-service.js")
      .then(({ cascadeFailure }) => cascadeFailure(id))
      .catch((err) => logger.warn({ err, taskId: id }, "Failed to cascade failure to dependents"));
  }

  if (toState === TaskState.CANCELLED && currentState === TaskState.QUEUED)
    await dropQueuedMessages(id).catch((err) =>
      logger.warn({ err, taskId: id }, "Failed to drop a cancelled task's queued messages"),
    );

  // A cancelled task must actually stop: kill the in-pod agent process so it
  // stops burning tokens (#549) — from whichever instance took the cancel
  // (docs/plans/scale-out.md §1). A failure the reconciler decides (a stall,
  // a dead pod) stops a still-running agent the same way; a run that failed
  // on its own already exited (`exec_state` is no longer `started`).
  // Fire-and-forget — post-exec paths are guarded on task state, so a late
  // kill cannot corrupt anything.
  const activeRun = currentState === TaskState.RUNNING || currentState === TaskState.PROVISIONING;
  if (
    activeRun &&
    (toState === TaskState.CANCELLED ||
      (toState === TaskState.FAILED && task.execState === "started"))
  ) {
    import("./task-cancellation-service.js")
      .then(({ terminateTaskExecution }) => terminateTaskExecution(id))
      .catch((err) =>
        logger.warn({ err, taskId: id }, "Failed to terminate execution for cancelled task"),
      );
  }

  // Local tasks run in a terminal on the owner's machine: a cancel or a
  // server-side failure (dependency cascade, reconciler) must stop that
  // process too. No-op when the terminal already exited — which is how a
  // local task normally reaches failed in the first place.
  if ((toState === TaskState.CANCELLED || toState === TaskState.FAILED) && task.localTerminalId) {
    const terminalId = task.localTerminalId;
    import("./local-run-service.js")
      .then(({ killLinkedTerminal }) => killLinkedTerminal(terminalId, `task_${toState}`))
      .catch((err) => logger.warn({ err, taskId: id }, "Failed to kill local terminal for task"));
  }

  // A local task in a remote workspace (docs/remote-workspaces.md): the workspace stays
  // while the task may resume (pr_opened, a retry) and goes once it settles,
  // unless another run still uses it. Cheap for every other host (one read).
  if (
    (toState === TaskState.COMPLETED ||
      toState === TaskState.FAILED ||
      toState === TaskState.CANCELLED) &&
    updatedTask.runTarget === "local" &&
    updatedTask.localHostId
  ) {
    const hostId = updatedTask.localHostId;
    import("./remote-workspace-service.js")
      .then(({ onRemoteWorkspaceTaskSettled }) => onRemoteWorkspaceTaskSettled(hostId))
      .catch((err) => logger.warn({ err, taskId: id }, "Failed to let a remote workspace go"));
  }

  // Wake the reconciler. Every state change is a signal it may want to act
  // (capacity opened up, PR-related state changed, dependency cascade, etc).
  import("./reconcile-queue.js")
    .then(({ enqueueReconcile }) =>
      enqueueReconcile({ kind: "repo", id }, { reason: `transition:${currentState}->${toState}` }),
    )
    .catch((err) => logger.warn({ err, taskId: id }, "Failed to enqueue reconcile"));
}

async function closeIssue(
  repoUrl: string,
  issueNumber: string,
  prUrl?: string | null,
  workspaceId?: string | null,
) {
  const { getGitPlatformForRepo } = await import("./git-token-service.js");
  const { platform, ri } = await getGitPlatformForRepo(repoUrl, {
    server: true,
    workspaceId: workspaceId ?? null,
  });

  // Post completion comment
  const comment = prUrl
    ? `✅ **Optio** completed this issue. Changes merged in ${prUrl}.`
    : `✅ **Optio** completed this issue.`;

  await platform.createIssueComment(ri, parseInt(issueNumber, 10), comment);
  await platform.closeIssue(ri, parseInt(issueNumber, 10));

  logger.info({ repoUrl, issueNumber }, "Closed linked issue");
}

/**
 * Like transitionTask, but returns null instead of throwing when another
 * worker wins the race. Used by the task worker at the critical
 * queued → provisioning claim point.
 *
 * Two race shapes are both treated as "lost the race, exit cleanly":
 *   - StateRaceError: the CAS update returned 0 rows (state changed between
 *     our read and write of the *same* transition).
 *   - InvalidTransitionError: another worker advanced the state to the same
 *     target ahead of us, so the validator throws (e.g. provisioning →
 *     provisioning when the winner already moved us into provisioning).
 */
export async function tryTransitionTask(
  id: string,
  toState: TaskState,
  trigger: string,
  message?: string,
  userId?: string,
) {
  try {
    return await transitionTask(id, toState, trigger, message, userId);
  } catch (err) {
    if (err instanceof StateRaceError || err instanceof InvalidTransitionError) {
      return null;
    }
    throw err;
  }
}

/**
 * Bump tasks.updatedAt without a state transition or event.
 * Called periodically during log streaming so the stale detector
 * knows the task is still active.
 */
export async function touchTaskHeartbeat(id: string) {
  await db.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, id));
}

export async function updateTaskContainer(id: string, containerId: string) {
  await db.update(tasks).set({ containerId, updatedAt: new Date() }).where(eq(tasks.id, id));
}

export async function updateTaskPr(
  id: string,
  prUrl: string,
  source: "tool_call" | "branch" | "attached" = "branch",
) {
  // A cancelled task must never adopt a PR. The agent can still emit a PR
  // URL after the user cancels (late exec output before the kill lands, or
  // an API-fallback detection); dropping the write keeps cancelled tasks
  // out of the PR pipeline entirely (#549).
  const current = await getTask(id);
  if (current?.state === TaskState.CANCELLED) {
    logger.info({ taskId: id, prUrl }, "Ignoring PR URL for cancelled task");
    return;
  }
  const prNumber = prNumberFromUrl(prUrl) ?? undefined;
  await db
    .update(tasks)
    .set({ prUrl, ...(prNumber != null && { prNumber }), updatedAt: new Date() })
    .where(eq(tasks.id, id));
  // Every PR of a task has a task_prs row, the primary included.
  if (current) await ensurePrimaryPrRow(id, current.repoUrl, prUrl, source);
}

export async function updateTaskSession(
  id: string,
  sessionId: string,
  patch: Partial<Pick<typeof tasks.$inferInsert, "conversationUsage">> = {},
) {
  await db
    .update(tasks)
    .set({ sessionId, ...patch, updatedAt: new Date() })
    .where(eq(tasks.id, id));
}

export async function updateTaskResult(id: string, resultSummary?: string, errorMessage?: string) {
  // Agent text (a result, a stderr tail) can carry a NUL, which a text column can't hold.
  await db
    .update(tasks)
    .set({
      resultSummary: typeof resultSummary === "string" ? stripNul(resultSummary) : resultSummary,
      errorMessage: typeof errorMessage === "string" ? stripNul(errorMessage) : errorMessage,
      updatedAt: new Date(),
    })
    .where(eq(tasks.id, id));
}

export async function appendTaskLog(
  taskId: string,
  content: string,
  stream = "stdout",
  logType?: string,
  metadata?: Record<string, unknown>,
) {
  const row = await runLogService.insertLog({ taskId }, { content, stream, logType, metadata });
  await publishTaskLogRow(taskId, row);
}

/**
 * The live frame for a stored log row — id, timestamp, type, metadata as
 * GET /api/tasks/:id/logs returns them — so clients that merge REST
 * history with the live stream can recognize the same line twice.
 */
export async function publishTaskLogRow(taskId: string, row: runLogService.LogRow) {
  await publishEvent({
    type: "task:log",
    taskId,
    id: row.id,
    stream: row.stream as "stdout" | "stderr",
    content: row.content,
    timestamp: row.timestamp.toISOString(),
    logType: row.logType ?? undefined,
    metadata: row.metadata ?? undefined,
  });
}

export async function getTaskLogs(
  taskId: string,
  opts?: { limit?: number; offset?: number; search?: string; logType?: string },
) {
  return runLogService.listLogs({ taskId }, opts);
}

export async function forceRedoTask(id: string) {
  const task = await getTask(id);
  if (!task) throw new Error(`Task not found: ${id}`);
  // Redo runs the prompt again: one the run retention removed would run nothing.
  if (isPromptPruned(task)) throw new RunPrunedError(task.state as TaskState);

  // A local task's previous attempt may still be running in its terminal.
  if (task.localTerminalId) {
    const terminalId = task.localTerminalId;
    import("./local-run-service.js")
      .then(({ killLinkedTerminal }) => killLinkedTerminal(terminalId, "force_redo"))
      .catch((err) => logger.warn({ err, taskId: id }, "Failed to kill local terminal for redo"));
  }

  // Clear all execution data and reset to queued — a new attempt, its last
  // one's logs gone with it, in one transaction (a log batch of the last
  // attempt either commits before and is deleted, or finds its hold gone
  // and rolls back). The last attempt's agent stops once this commits.
  const fromState = task.state as TaskState;
  const { previous } = await db.transaction(async (tx) => {
    const reset = await runLogService.resetRunAttempt(
      tx,
      { kind: "work-run", id },
      async (fresh) => {
        const redone = await tx
          .update(tasks)
          .set({
            state: TaskState.QUEUED,
            sessionId: null,
            containerId: null,
            localTerminalId: null,
            prUrl: null,
            prNumber: null,
            prState: null,
            prChecksStatus: null,
            prReviewStatus: null,
            prReviewComments: null,
            prReviewSeenId: null,
            resultSummary: null,
            costUsd: null,
            errorMessage: null,
            startedAt: null,
            completedAt: null,
            metadata: withoutResumeData,
            ...FRESH_PROVISIONING,
            ...fresh,
            updatedAt: new Date(),
          })
          .where(and(eq(tasks.id, id), notPruned))
          .returning({ id: tasks.id });
        // The run retention cleared the prompt since we read it: roll back.
        if (redone.length === 0) throw new RunPrunedError(fromState);
        return true;
      },
    );

    // Delete all logs
    await tx.delete(taskLogs).where(eq(taskLogs.taskId, id));

    // Record the force-redo event (keep event history for audit)
    await tx.insert(taskEvents).values({
      taskId: id,
      fromState,
      toState: TaskState.QUEUED,
      trigger: "force_redo",
      message: `Force redo from ${fromState}`,
    });
    return reset;
  });
  runLogService.stopPreviousAttempt(previous);

  await publishEvent({
    type: "task:state_changed",
    taskId: id,
    fromState,
    toState: TaskState.QUEUED,
    timestamp: new Date().toISOString(),
  });

  return await getTask(id);
}

/**
 * Record a task event without a state transition (e.g. user_message, user_interrupt).
 * Uses the task's current state as both fromState and toState.
 */
export async function recordTaskEvent(
  taskId: string,
  currentState: string,
  trigger: string,
  message?: string,
  userId?: string,
) {
  await db.insert(taskEvents).values({
    taskId,
    fromState: currentState as any,
    toState: currentState as any,
    trigger,
    message,
    userId,
  });
}

export async function getTaskEvents(taskId: string) {
  const rows = await db
    .select({
      id: taskEvents.id,
      taskId: taskEvents.taskId,
      fromState: taskEvents.fromState,
      toState: taskEvents.toState,
      trigger: taskEvents.trigger,
      message: taskEvents.message,
      userId: taskEvents.userId,
      createdAt: taskEvents.createdAt,
      userName: users.displayName,
      userAvatar: users.avatarUrl,
    })
    .from(taskEvents)
    .leftJoin(users, eq(taskEvents.userId, users.id))
    .where(eq(taskEvents.taskId, taskId))
    .orderBy(taskEvents.createdAt);

  return rows.map((row) => ({
    id: row.id,
    taskId: row.taskId,
    fromState: row.fromState,
    toState: row.toState,
    trigger: row.trigger,
    message: row.message,
    userId: row.userId,
    createdAt: row.createdAt,
    user: row.userId
      ? { id: row.userId, displayName: row.userName!, avatarUrl: row.userAvatar }
      : undefined,
  }));
}

/**
 * Resolve repo config and send a Slack notification for a task state change.
 */
async function sendSlackNotificationForTask(
  task: {
    id: string;
    title: string;
    repoUrl: string;
    state: string;
    prUrl?: string | null;
    costUsd?: string | null;
    errorMessage?: string | null;
  },
  toState: TaskState,
): Promise<void> {
  const { notifySlackOnTransition } = await import("./slack-service.js");
  const { getRepoByUrl } = await import("./repo-service.js");
  const repoConfig = await getRepoByUrl(task.repoUrl);
  await notifySlackOnTransition({ ...task, state: toState }, toState, repoConfig);
}

/**
 * Update the task's lastActivityAt timestamp and handle stall recovery.
 * Called from the task-worker with debounced writes.
 */
export async function updateTaskActivity(taskId: string, at: Date) {
  // Use a conditional update: if the task was stalled, flip to recovered
  const updated = await db
    .update(tasks)
    .set({
      lastActivityAt: at,
      activitySubstate: sql`CASE WHEN ${tasks.activitySubstate} = 'stalled' THEN 'recovered' ELSE ${tasks.activitySubstate} END`,
    })
    .where(eq(tasks.id, taskId))
    .returning({ activitySubstate: tasks.activitySubstate, lastActivityAt: tasks.lastActivityAt });

  // If we just recovered from stalled, publish the event
  if (updated.length > 0 && updated[0].activitySubstate === "recovered") {
    const task = await getTask(taskId);
    if (task) {
      const silentWasMs = task.lastActivityAt
        ? at.getTime() - new Date(task.lastActivityAt).getTime()
        : 0;
      await publishEvent({
        type: "task:recovered",
        taskId,
        silentWasMs: Math.max(0, silentWasMs),
        timestamp: new Date().toISOString(),
      });
    }
  }
}

/**
 * The task's processes were seen working while its output was silent
 * (services/run-progress.ts): the reconciler reads `last_progress_at` as
 * quiet work, and `updated_at` moves as it does for output, so the stale
 * sweep leaves a working run alone. Only for the attempt the hold `token`
 * streams: a hold that lost its run (queued again, taken) writes nothing.
 */
export async function recordTaskProgress(taskId: string, token: string, at: Date) {
  await db
    .update(tasks)
    .set({ lastProgressAt: at, updatedAt: at })
    .where(and(eq(tasks.id, taskId), eq(tasks.attachedBy, token)));
}

/**
 * Get the effective stall threshold for a repo.
 * Priority: per-repo override → env var → hardcoded default.
 */
export function getStallThresholdForRepo(
  repoConfig: {
    stallThresholdMs?: number | null;
  } | null,
): number {
  return stallThresholdMs(repoConfig);
}

/**
 * Get the last meaningful log entry summary for a stalled task.
 * Returns a short string like "Bash $ npm test" or "Read file.ts".
 */
export async function getLastLogSummary(taskId: string): Promise<string | undefined> {
  const [log] = await db
    .select({ content: taskLogs.content, logType: taskLogs.logType })
    .from(taskLogs)
    .where(
      and(
        eq(taskLogs.taskId, taskId),
        sql`${taskLogs.logType} IN ('tool_use', 'text', 'tool_result')`,
      ),
    )
    .orderBy(desc(taskLogs.timestamp))
    .limit(1);

  if (!log) return undefined;
  // Truncate to a reasonable summary length
  const summary = log.content.trim().slice(0, 120);
  return summary || undefined;
}

/**
 * Get repo config for a given repo URL. Used by stall detector.
 */
export async function getRepoConfig(repoUrl: string) {
  const [repo] = await db.select().from(repos).where(eq(repos.repoUrl, repoUrl));
  return repo ?? null;
}

/**
 * Compute aggregated pipeline stats server-side via a single grouped COUNT query.
 * Returns the same shape as the frontend TaskStats interface so the dashboard
 * can consume it directly.
 */
export async function getTaskStats(workspaceId?: string | null) {
  const conditions = [];
  if (workspaceId) {
    conditions.push(eq(tasks.workspaceId, workspaceId));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  // Single query: count tasks grouped by state, and for pr_opened tasks
  // also count CI vs review sub-buckets
  const rows = await db
    .select({
      state: tasks.state,
      prChecksStatus: tasks.prChecksStatus,
      prReviewStatus: tasks.prReviewStatus,
      count: sql<number>`count(*)::int`,
    })
    .from(tasks)
    .where(whereClause)
    .groupBy(tasks.state, tasks.prChecksStatus, tasks.prReviewStatus);

  let total = 0;
  let queued = 0;
  let running = 0;
  let ci = 0;
  let review = 0;
  let needsAttention = 0;
  let failed = 0;
  let completed = 0;

  for (const row of rows) {
    const count = row.count;
    total += count;

    switch (row.state) {
      case "pending":
      case "queued":
      case "provisioning":
        queued += count;
        break;
      case "running":
        running += count;
        break;
      case "needs_attention":
        needsAttention += count;
        break;
      case "failed":
        failed += count;
        break;
      case "completed":
        completed += count;
        break;
      case "pr_opened": {
        // Mirror the client-side logic: if review status is meaningful
        // (not "none"/"pending"), it's a review; otherwise CI.
        const reviewStatus = row.prReviewStatus;
        const isReview = reviewStatus != null && !["none", "pending"].includes(reviewStatus);
        if (isReview) {
          review += count;
        } else {
          ci += count;
        }
        break;
      }
      // waiting_on_deps, cancelled — counted in total only
    }
  }

  return { total, queued, running, ci, review, needsAttention, failed, completed };
}

/** Catch-up uses current tenant and owner visibility, including auth-disabled dev. */
export async function getRecentEvents(opts: { limit?: number; actor: Actor }) {
  const { actor } = opts;
  const rows = await db
    .select({ event: taskEvents })
    .from(taskEvents)
    .innerJoin(workRuns, eq(workRuns.id, taskEvents.taskId))
    .where(
      and(
        actor.workspaceId
          ? eq(workRuns.workspaceId, actor.workspaceId)
          : isNull(workRuns.workspaceId),
        visibleOwner(workRuns.ownerUserId, actor),
      ),
    )
    .orderBy(desc(taskEvents.createdAt))
    .limit(opts.limit ?? 20);
  return rows.map(({ event }) => event);
}
