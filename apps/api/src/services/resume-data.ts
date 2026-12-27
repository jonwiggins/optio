/**
 * What a task's next start is given besides its prompt: a resume's message
 * and session, and which branch or worktree it goes on from. The one that
 * asks for the start puts it in the queue's job, but any job can end up
 * starting the task (the reconciler's knows only its id), and not at the
 * first try. So the first worker to see it moves it to the task's row
 * (`metadata.resume`), where every job reads it once it has claimed the task,
 * until an agent has started with it (`recordRunStarted`) or the task is
 * cancelled.
 */
import { sanitizeJson } from "@optio/shared";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { tasks } from "../db/schema.js";
import { updatedAtMatches } from "../utils/pg-timestamp.js";

export interface ResumeData {
  resumeSessionId?: string;
  resumePrompt?: string;
  restartFromBranch?: boolean;
  reuseWorktree?: boolean;
}

/** The task's metadata without it: it was given to an agent, or no longer applies. */
export const withoutResumeData = sql`COALESCE(${tasks.metadata}, '{}'::jsonb) - 'resume'`;

/** What the task's next start is given. Read on its own: the row's metadata comes without it (db/schema.ts). */
export async function readResumeData(taskId: string): Promise<ResumeData> {
  const [row] = await db
    .select({ resume: sql<ResumeData | null>`${tasks.metadata}->'resume'` })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  return row?.resume ?? {};
}

/** The ways back to the queue, a Redo of a queued task included; not the notes made while it waits. */
const queuedTimes = sql<number>`(SELECT count(*)::int FROM task_events e
  WHERE e.task_id = repo_tasks.id AND e.to_state = 'queued'
    AND (e.from_state IS DISTINCT FROM 'queued' OR e.trigger = 'force_redo'))`;

/** Which of its starts a task is queued for: to be read before the row a job goes by. */
export async function queuedStart(taskId: string): Promise<number> {
  const [row] = await db.select({ n: queuedTimes }).from(tasks).where(eq(tasks.id, taskId));
  return row?.n ?? 0;
}

/**
 * Moves a job's resume data to the task's row, and returns the job's data
 * without it, for whichever job queues the task again. A new message takes
 * the place of all that was there; a Retry, which has none, keeps the
 * message no agent has had yet. Only while the task is queued for the start
 * the job was for (`start`, from `queuedStart`): after a Redo or a cancel
 * the message is not wanted any more.
 */
export async function storeResumeData<T extends ResumeData & { taskId: string }>(
  data: T,
  start: number,
) {
  const { resumeSessionId, resumePrompt, restartFromBranch, reuseWorktree, ...rest } = data;
  // jsonb takes neither a NUL nor half a character, which a clipped log can end in.
  const given = JSON.stringify(
    sanitizeJson({
      resumeSessionId: resumeSessionId ?? undefined,
      resumePrompt,
      restartFromBranch,
      reuseWorktree,
    }),
  );
  if (given === "{}") return rest;
  const kept = resumePrompt ? sql`'{}'::jsonb` : sql`COALESCE(${tasks.metadata}->'resume', '{}')`;
  for (;;) {
    const [now] = await db
      .select({ state: tasks.state, updatedAt: tasks.updatedAt, start: queuedTimes })
      .from(tasks)
      .where(eq(tasks.id, data.taskId));
    if (now?.state !== "queued" || now.start !== start) return rest;
    const written = await db
      .update(tasks)
      .set({
        metadata: sql`COALESCE(${tasks.metadata}, '{}'::jsonb) || jsonb_build_object('resume', ${kept} || ${given}::jsonb)`,
      })
      .where(
        and(
          eq(tasks.id, data.taskId),
          eq(tasks.state, "queued"),
          updatedAtMatches(tasks.updatedAt, now.updatedAt),
        ),
      )
      .returning({ id: tasks.id });
    // Something else touched the row in between: look again.
    if (written.length > 0) return rest;
  }
}

export async function clearResumeData(taskId: string): Promise<void> {
  await db.update(tasks).set({ metadata: withoutResumeData }).where(eq(tasks.id, taskId));
}

/** A cancelled task's messages that no worker has seen yet: a later start must not bring them. */
export async function dropQueuedMessages(taskId: string): Promise<void> {
  const { taskQueue } = await import("../workers/task-worker.js");
  for (const job of await taskQueue.getJobs(["waiting", "delayed", "prioritized"]))
    if (job?.data?.taskId === taskId && job.data.resumePrompt) await job.remove().catch(() => {});
}
