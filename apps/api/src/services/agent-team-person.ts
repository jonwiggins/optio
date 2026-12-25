/**
 * What a person does themselves to work an agent started (docs/agent-teams.md).
 * Running it, switching it on or saving all of it makes it theirs, once that
 * has worked. Pausing it, or changing one thing about it, approves nothing.
 * After any of these an agent acting on its own can't change it any more.
 */
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentTeamMembers, agentTeams, persistentAgents } from "../db/schema.js";

const about = (ids: string[]) =>
  or(inArray(agentTeamMembers.childId, ids), inArray(agentTeamMembers.runId, ids));

/**
 * Work whose part in a team has ended is this person's from here on, and what
 * goes on by itself has their approval as it is now. Returns how to take that
 * back, for an act that then fails.
 */
export async function personTookOver(ids: string[]): Promise<() => Promise<void>> {
  if (!ids.length) return async () => {};
  const now = new Date();
  const taken = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(agentTeamMembers)
      .where(
        and(
          about(ids),
          isNull(agentTeamMembers.approvedAt),
          or(
            isNotNull(agentTeamMembers.endedAt),
            and(
              inArray(agentTeamMembers.lifetime, ["kept", "scheduled"]),
              eq(agentTeamMembers.status, "active"),
            ),
          ),
        ),
      )
      .for("update");
    for (const m of rows)
      await tx
        .update(agentTeamMembers)
        .set({
          approvedAt: now,
          ...(m.lifetime === "scheduled" && !m.endedAt ? { lifetime: "kept" as const } : {}),
        })
        .where(eq(agentTeamMembers.id, m.id));
    return rows;
  });
  return async () => {
    for (const m of taken)
      await db
        .update(agentTeamMembers)
        .set({ approvedAt: null, lifetime: m.lifetime })
        // Unless something else has decided about it since.
        .where(and(eq(agentTeamMembers.id, m.id), eq(agentTeamMembers.approvedAt, now)));
  };
}

/**
 * A person runs this themselves. It is theirs before the run is made, because
 * a run of work that was stopped is refused otherwise, and isn't if the run
 * can't be started after all.
 */
export async function runAsPerson<T>(ids: string[], run: () => Promise<T>): Promise<T> {
  const undo = await personTookOver(ids);
  // A stopped team of its own may start things again: a person asked for it.
  const stopped = ids.length
    ? await db
        .select({ id: agentTeams.id, at: agentTeams.stopRequestedAt })
        .from(agentTeams)
        .where(and(inArray(agentTeams.rootId, ids), isNotNull(agentTeams.stopRequestedAt)))
    : [];
  const result = await run().catch(async (err) => {
    await undo();
    throw err;
  });
  for (const t of stopped)
    await db
      .update(agentTeams)
      .set({ stopRequestedAt: null })
      .where(and(eq(agentTeams.id, t.id), eq(agentTeams.stopRequestedAt, t.at!)));
  return result;
}

/**
 * A person changes this themselves. `approves` when the change switches it on
 * or saves all of it; nothing is approved when `edit` fails or finds nothing.
 */
export async function editAsPerson<T>(
  id: string,
  approves: boolean,
  edit: () => Promise<T>,
): Promise<T> {
  // Said before it is written, so an agent changing it at the same time finds out.
  const now = new Date();
  const marked = await db
    .update(agentTeamMembers)
    .set({ personEditedAt: now })
    .where(and(about([id]), isNull(agentTeamMembers.personEditedAt)))
    .returning({ id: agentTeamMembers.id });
  const undo = () =>
    marked.length &&
    db
      .update(agentTeamMembers)
      .set({ personEditedAt: null })
      .where(
        and(
          inArray(
            agentTeamMembers.id,
            marked.map((m) => m.id),
          ),
          eq(agentTeamMembers.personEditedAt, now),
        ),
      );
  const result = await edit().catch(async (err) => {
    await undo();
    throw err;
  });
  if (!result) {
    await undo();
    return result;
  }
  if (approves) {
    await personTookOver([id]);
    // When it wakes is a person's choice again.
    await db
      .update(persistentAgents)
      .set({ selfScheduledAt: null })
      .where(and(eq(persistentAgents.id, id), isNotNull(persistentAgents.selfScheduledAt)));
  }
  return result;
}
