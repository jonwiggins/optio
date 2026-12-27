/**
 * "Delete chat text": the owner of an ended session that was moved from a
 * machine deletes every copy Optio has of what was said in it. The session's
 * row, its usage and cost, and the PRs it opened stay, and
 * `movedFrom.textDeletedAt` says when. The machine is never asked anything.
 *
 * What goes, and what can't: docs/optio-local.md, "Delete the chat text".
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  interactiveSessions,
  sessionChatEvents,
  sessionChatTurns,
  sessionToolApprovals,
} from "../db/schema.js";
import { removeWorkflowPods, workflowPodsLeft } from "./workflow-pool-service.js";

/** Not this session, or not now: the message says which. */
export class TextNotDeletable extends Error {}

/**
 * Deletes the text from the database, all of it or none, then the session's
 * pod. `podTextLeft` when the pod could not be deleted: calling this again
 * tries that again.
 */
export async function deleteSessionText(id: string): Promise<{ podTextLeft: boolean }> {
  await db.transaction(async (tx) => {
    // Every writer of this session's text takes this row's lock first.
    const [session] = await tx
      .select()
      .from(interactiveSessions)
      .where(eq(interactiveSessions.id, id))
      .for("update");
    if (!session?.movedFrom)
      throw new TextNotDeletable(
        "Only a session moved from a machine can have its chat text deleted",
      );
    if (session.state !== "ended")
      throw new TextNotDeletable("End the session before deleting its chat text");
    const [turn] = await tx
      .select({ id: sessionChatTurns.id })
      .from(sessionChatTurns)
      .where(
        and(
          eq(sessionChatTurns.sessionId, id),
          inArray(sessionChatTurns.state, ["queued", "running"]),
        ),
      )
      .limit(1);
    if (turn || session.movedFrom.state === "copying")
      throw new TextNotDeletable("The session is still stopping. Try again in a minute.");

    await tx.delete(sessionChatEvents).where(eq(sessionChatEvents.sessionId, id));
    await tx.delete(sessionToolApprovals).where(eq(sessionToolApprovals.sessionId, id));
    await tx
      .update(sessionChatTurns)
      // A short prompt can be guessed from its hash.
      .set({ prompt: null, promptHash: "" })
      .where(eq(sessionChatTurns.sessionId, id));
    await tx
      .update(interactiveSessions)
      .set({
        initialPrompt: "",
        // Found in what was said.
        links: [],
        agentSessionId: null,
        movedFrom: sql`jsonb_build_object('textDeletedAt', ${new Date().toISOString()}::text) || ${interactiveSessions.movedFrom}`,
      })
      .where(eq(interactiveSessions.id, id));
  });
  // The pod is this session's alone and has no volume: with it go the
  // transcript, the CLI's own history, and each turn's prompt and output.
  await removeWorkflowPods(id);
  return { podTextLeft: await workflowPodsLeft(id) };
}
