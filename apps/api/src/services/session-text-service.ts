/**
 * "Delete chat text": the owner of an ended session that was moved from a
 * machine deletes every copy Optio has of what was said in it. The session's
 * row, its usage and cost, and the PRs it opened stay, and
 * `movedFrom.textDeletedAt` says when. The machine is never asked anything.
 *
 * What goes, and what can't: docs/optio-local.md, "Delete the chat text".
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import type { Tx } from "../db/transact.js";
import {
  agentTeamMembers,
  agentTeamReports,
  agentTeams,
  interactiveSessions,
  sessionChatEvents,
  sessionChatTurns,
  sessionToolApprovals,
} from "../db/schema.js";
import { removeWorkflowPods, workflowPodsLeft } from "./workflow-pool-service.js";

/** Not this session, or not now: the message says which. */
export class TextNotDeletable extends Error {}

/**
 * What the agent teams this session led were asked and told their coordinator.
 * What their members were given and did is their own work, and stays.
 */
async function deleteTeamText(tx: Tx, sessionId: string, again: boolean): Promise<void> {
  const ids = (
    await tx
      .select({ id: agentTeams.id })
      .from(agentTeams)
      .where(and(eq(agentTeams.rootKind, "session"), eq(agentTeams.rootId, sessionId)))
      .orderBy(agentTeams.id)
      .for("update")
  ).map((t) => t.id);
  if (!ids.length) return;
  // A team's own row stays open until the next one begins: its members say whether it is over.
  const [open] = await tx
    .select({ id: agentTeamMembers.id })
    .from(agentTeamMembers)
    .where(and(inArray(agentTeamMembers.teamId, ids), isNull(agentTeamMembers.endedAt)))
    .limit(1);
  // One that was started again since writes nothing here, so it doesn't stand in a retry's way.
  if (open && !again)
    throw new TextNotDeletable(
      "Agents this session started are still working. Stop its team, or wait until they finish.",
    );
  await tx.update(agentTeams).set({ originalRequest: null }).where(inArray(agentTeams.id, ids));
  await tx
    .update(agentTeamMembers)
    .set({ goal: "", acceptance: null, result: null, lastNotice: null })
    .where(inArray(agentTeamMembers.teamId, ids));
  await tx.delete(agentTeamReports).where(inArray(agentTeamReports.teamId, ids));
}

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
    await deleteTeamText(tx, id, !!session.movedFrom.textDeletedAt);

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
