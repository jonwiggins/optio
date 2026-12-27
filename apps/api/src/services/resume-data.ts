/**
 * What a task's next start is given besides its prompt: a resume's message
 * and session, and which branch or worktree it goes on from. The one that
 * asks for the start puts it in the queue's job, but any job can end up
 * starting the task (the reconciler's knows only its id), and not at the
 * first try. So the first worker to see it moves it to the task's row
 * (`metadata.resume`), where every job reads it once it has claimed the task,
 * until an agent has started with it (`recordRunStarted`).
 */
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { tasks } from "../db/schema.js";

export interface ResumeData {
  resumeSessionId?: string;
  resumePrompt?: string;
  restartFromBranch?: boolean;
  reuseWorktree?: boolean;
}

/** The task's metadata without it: it was given to an agent, or no longer applies. */
export const withoutResumeData = sql`COALESCE(${tasks.metadata}, '{}'::jsonb) - 'resume'`;

export function resumeDataOf(task: Pick<typeof tasks.$inferSelect, "metadata">): ResumeData {
  return (task.metadata?.resume as ResumeData | undefined) ?? {};
}

/**
 * Moves a job's resume data to the task's row, and returns the job's data
 * without it, for whichever job queues the task again. A new message takes
 * the place of all that was there; a Retry, which has none, keeps the
 * message no agent has had yet.
 */
export async function storeResumeData<T extends ResumeData & { taskId: string }>(data: T) {
  const { resumeSessionId, resumePrompt, restartFromBranch, reuseWorktree, ...rest } = data;
  const given = JSON.stringify({
    resumeSessionId: resumeSessionId ?? undefined,
    resumePrompt,
    restartFromBranch,
    reuseWorktree,
  });
  if (given !== "{}") {
    const kept = resumePrompt ? sql`'{}'::jsonb` : sql`COALESCE(${tasks.metadata}->'resume', '{}')`;
    await db
      .update(tasks)
      .set({
        metadata: sql`COALESCE(${tasks.metadata}, '{}'::jsonb) || jsonb_build_object('resume', ${kept} || ${given}::jsonb)`,
      })
      .where(eq(tasks.id, data.taskId));
  }
  return rest;
}

export async function clearResumeData(taskId: string): Promise<void> {
  await db.update(tasks).set({ metadata: withoutResumeData }).where(eq(tasks.id, taskId));
}
