/** What keeps a session's chat text from being stored again once its owner deleted it (session-text-service.ts). */
import { eq, sql } from "drizzle-orm";
import type { Tx } from "../db/transact.js";
import { interactiveSessions } from "../db/schema.js";

export const TEXT_DELETED = "The chat text of this session was deleted";

/** Whether its owner deleted the chat text. */
export const textDeleted = () =>
  sql<boolean>`COALESCE(${interactiveSessions.movedFrom} ? 'textDeletedAt', false)`;

/**
 * Call this first in a transaction that stores what was said in a session, and
 * store nothing when it is true. Whoever deletes the text either waits for the
 * transaction and sees what it wrote, or came first and is seen here.
 */
export async function lockSessionText(tx: Tx, sessionId: string): Promise<boolean> {
  const [session] = await tx
    .select({ deleted: textDeleted() })
    .from(interactiveSessions)
    .where(eq(interactiveSessions.id, sessionId))
    .for("key share");
  return !!session?.deleted;
}
