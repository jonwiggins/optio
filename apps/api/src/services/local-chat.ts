import { and, eq, isNull, sql } from "drizzle-orm";
import { tasks } from "../db/schema.js";

type LocalTask = Pick<typeof tasks.$inferSelect, "id" | "metadata" | "localTerminalId">;
export type LocalChat = { messageId: string; sessionId: string | null };

// Only the stopped Local message route writes this key. A queued task can also
// be picked up by reconciliation or startup recovery with just its task ID.
export function localChat(task: LocalTask): LocalChat | undefined {
  return task.metadata?.localChatResume as LocalChat | undefined;
}

// A sibling can already have parked a terminal while the task is still queued.
export function sameLocalDispatch(task: LocalTask) {
  return and(
    eq(tasks.id, task.id),
    eq(tasks.state, "queued"),
    task.localTerminalId
      ? eq(tasks.localTerminalId, task.localTerminalId)
      : isNull(tasks.localTerminalId),
    sql`(${tasks.metadata}->'localChatResume'->>'messageId') IS NOT DISTINCT FROM ${localChat(task)?.messageId ?? null}::text`,
  );
}
