/**
 * What a person does themselves to work an agent started (docs/agent-teams.md).
 * Running it, switching it on or saving all of it makes it theirs, once that
 * has worked. Pausing it, or changing one thing about it, approves nothing.
 * After any of these an agent acting on its own can't change it any more.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentTeamMembers, agentTeams, persistentAgents, workRuns } from "../db/schema.js";
import { RUN_CANCELLED } from "../utils/run-cancelled.js";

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
 * A person's act on this has worked: their Stop is lifted, and a takeover that
 * somebody else's act at the same time made, and may still take back, stands.
 */
async function settled(ids: string[], cancels: Map<string, Date>) {
  await cancelsLifted(cancels);
  await db
    .update(agentTeamMembers)
    .set({
      stoppedByPerson: false,
      // No longer the time that act would look for.
      approvedAt: sql`${agentTeamMembers.approvedAt} + interval '1 microsecond'`,
    })
    .where(about(ids));
}

/** When a person cancelled each of these runs, for those one did. */
export async function cancelMarks(ids: string[]): Promise<Map<string, Date>> {
  const rows = await db
    .select({ id: workRuns.id, at: workRuns.stoppedByPersonAt })
    .from(workRuns)
    .where(and(inArray(workRuns.id, ids), isNotNull(workRuns.stoppedByPersonAt)));
  return new Map(rows.map((r) => [r.id, r.at!]));
}

/** These runs were started again since those cancels. A newer one stands. */
export async function cancelsLifted(marks: Map<string, Date>): Promise<void> {
  for (const [id, at] of marks)
    await db
      .update(workRuns)
      .set({ stoppedByPersonAt: null })
      .where(and(eq(workRuns.id, id), eq(workRuns.stoppedByPersonAt, at)));
}

/** A person cancels a run themselves: like a Stop, the last word for every agent. */
export async function cancelAsPerson<T>(ids: string[], cancel: () => Promise<T>): Promise<T> {
  if (!ids.length) return cancel();
  // Said first, so no agent starts it again in between.
  const at = new Date();
  const before = await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: workRuns.id, at: workRuns.stoppedByPersonAt })
      .from(workRuns)
      .where(inArray(workRuns.id, ids))
      .for("update");
    await tx.update(workRuns).set({ stoppedByPersonAt: at }).where(inArray(workRuns.id, ids));
    return rows;
  });
  return cancel().catch(async (err) => {
    for (const r of before)
      await db
        .update(workRuns)
        .set({ stoppedByPersonAt: r.at })
        .where(
          and(
            eq(workRuns.id, r.id),
            eq(workRuns.stoppedByPersonAt, at),
            // Cancelled already, by an agent maybe: their word on it counts all the same.
            // A cancelled Job run is stored as failed (`cancelWorkflowRun`).
            sql`NOT (${workRuns.state} = 'cancelled' OR (${workRuns.state} = 'failed'
              AND ${workRuns.errorMessage} IS NOT DISTINCT FROM ${RUN_CANCELLED}))`,
          ),
        );
    throw err;
  });
}

/**
 * A person runs this themselves. It is theirs before the run is made, because
 * a run of work that was stopped is refused otherwise, and isn't if the run
 * can't be started after all.
 */
export async function runAsPerson<T>(ids: string[], run: () => Promise<T>): Promise<T> {
  const cancels = await cancelMarks(ids);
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
  if (ids.length) await settled(ids, cancels);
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
  // The mark is this edit's own: another person's may be saved at the same time.
  const mark = randomUUID();
  const { personEdits, personEditedAt } = agentTeamMembers;
  const marked = await db
    .update(agentTeamMembers)
    .set({ personEdits: sql`array_append(${personEdits}, ${mark}::uuid)` })
    .where(about([id]))
    .returning({ id: agentTeamMembers.id });
  const unmark = async (saved: boolean) => {
    if (!marked.length) return;
    await db
      .update(agentTeamMembers)
      .set({
        personEdits: sql`array_remove(${personEdits}, ${mark}::uuid)`,
        ...(saved ? { personEditedAt: sql`COALESCE(${personEditedAt}, now())` } : {}),
      })
      .where(sql`${mark}::uuid = ANY(${personEdits})`);
  };
  const cancels = await cancelMarks([id]);
  const result = await edit().catch(async (err) => {
    await unmark(false);
    throw err;
  });
  await unmark(!!result);
  if (!result) return result;
  if (approves) {
    await personTookOver([id]);
    await settled([id], cancels);
    // When it wakes is a person's choice again.
    await db
      .update(persistentAgents)
      .set({ selfScheduledAt: null })
      .where(and(eq(persistentAgents.id, id), isNotNull(persistentAgents.selfScheduledAt)));
  }
  return result;
}
