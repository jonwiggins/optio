/**
 * What a person does themselves to work an agent started or changed
 * (docs/agent-teams.md). Running it, switching it on or saving all of it makes
 * it theirs, once that has worked. Pausing it, or changing one thing about it,
 * approves nothing.
 *
 * An agent acting on its own only borrows a person's work. How it was before
 * is kept with the team's record, follows what the person changes meanwhile,
 * and comes back when the agent's part ends (`restoreWork`).
 */
import { and, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  agentTeamMembers,
  agentTeams,
  promptTemplates,
  workDefinitions,
  workflowTriggers,
  type WorkBefore,
} from "../db/schema.js";
import { computeNextFire } from "../utils/cron.js";
import { autoMergeConfirmationOf, saveAutoMergeConfirmation } from "./work-definition-service.js";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Member = typeof agentTeamMembers.$inferSelect;
type Definition = typeof workDefinitions.$inferSelect;
export type { WorkBefore };

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** What an edit can change: not who it belongs to, nor what the database keeps for itself. */
function editable(d: Definition): Record<string, unknown> {
  const {
    id: _id,
    kind: _kind,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    createdBy: _createdBy,
    workspaceId: _workspaceId,
    ownerUserId: _ownerUserId,
    ...rest
  } = d;
  return rest;
}

/** A definition (or a review, which only has triggers) as it is now. */
export async function workAsItIs(id: string, tx: Pick<Tx, "select"> = db): Promise<WorkBefore> {
  const [definition] = await tx.select().from(workDefinitions).where(eq(workDefinitions.id, id));
  const triggers = await tx
    .select({
      id: workflowTriggers.id,
      config: workflowTriggers.config,
      paramMapping: workflowTriggers.paramMapping,
      enabled: workflowTriggers.enabled,
    })
    .from(workflowTriggers)
    .where(eq(workflowTriggers.targetId, id));
  if (!definition) return { definition: null, merging: null, triggers };
  const merging = await autoMergeConfirmationOf(id, tx);
  return {
    definition: editable(definition),
    merging: merging.autoMergeConfirmedAt
      ? { at: merging.autoMergeConfirmedAt.toISOString(), by: merging.autoMergeConfirmedBy }
      : null,
    triggers,
  };
}

/**
 * Puts back how work was before an agent changed it by itself. Triggers the
 * agent added are switched off, not deleted.
 */
export async function restoreWork(tx: Tx, id: string, before: WorkBefore): Promise<void> {
  if (before.definition) {
    const [now] = await tx.select().from(workDefinitions).where(eq(workDefinitions.id, id));
    if (!now) return;
    const back = { ...before.definition } as Partial<Definition>;
    if (back.promptTemplateId && back.promptTemplateId !== now.promptTemplateId) {
      const [prompt] = await tx
        .select({ id: promptTemplates.id })
        .from(promptTemplates)
        .where(eq(promptTemplates.id, back.promptTemplateId));
      if (!prompt) back.promptTemplateId = null;
    }
    if (back.name !== now.name) {
      const [taken] = await tx
        .select({ id: workDefinitions.id })
        .from(workDefinitions)
        .where(
          and(
            eq(workDefinitions.kind, now.kind),
            now.workspaceId
              ? eq(workDefinitions.workspaceId, now.workspaceId)
              : isNull(workDefinitions.workspaceId),
            eq(workDefinitions.name, back.name!),
            ne(workDefinitions.id, id),
          ),
        )
        .limit(1);
      if (taken) delete back.name;
    }
    await tx
      .update(workDefinitions)
      .set({ ...back, updatedAt: new Date() })
      .where(eq(workDefinitions.id, id));
    await saveAutoMergeConfirmation(
      id,
      before.merging && {
        autoMergeConfirmedAt: new Date(before.merging.at),
        autoMergeConfirmedBy: before.merging.by,
      },
      tx,
    );
  }
  const current = await tx.select().from(workflowTriggers).where(eq(workflowTriggers.targetId, id));
  for (const t of current) {
    const was = before.triggers.find((b) => b.id === t.id);
    const config = was ? was.config : t.config;
    const paramMapping = was ? was.paramMapping : t.paramMapping;
    const enabled = was?.enabled ?? false;
    if (enabled === t.enabled && same(config, t.config) && same(paramMapping, t.paramMapping))
      continue;
    const cron = config?.cronExpression;
    await tx
      .update(workflowTriggers)
      .set({
        config,
        paramMapping,
        enabled,
        nextFireAt:
          t.type === "schedule" && enabled && typeof cron === "string"
            ? computeNextFire(cron, config?.timezone as string | undefined)
            : null,
        updatedAt: new Date(),
      })
      .where(eq(workflowTriggers.id, t.id));
  }
}

// ── A person's own acts ─────────────────────────────────────────────────────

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
          prior: null,
          ...(m.lifetime === "scheduled" && !m.endedAt ? { lifetime: "kept" as const } : {}),
        })
        .where(eq(agentTeamMembers.id, m.id));
    return rows;
  });
  return async () => {
    for (const m of taken)
      await db
        .update(agentTeamMembers)
        .set({ approvedAt: null, prior: m.prior, lifetime: m.lifetime })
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
 * Any other change is remembered as theirs, so it is still there after an
 * agent's own changes have been put back.
 */
export async function editAsPerson<T>(
  id: string,
  approves: boolean,
  edit: () => Promise<T>,
): Promise<T> {
  const borrowed = and(
    eq(agentTeamMembers.childId, id),
    isNull(agentTeamMembers.endedAt),
    isNotNull(agentTeamMembers.prior),
  );
  const [member] = await db.select().from(agentTeamMembers).where(borrowed);
  const before = member && !approves ? await workAsItIs(id) : null;
  const result = await edit();
  if (!result) return result;
  if (approves) {
    await personTookOver([id]);
    return result;
  }
  if (before) {
    const after = await workAsItIs(id);
    await db.transaction(async (tx) => {
      const [m] = await tx.select().from(agentTeamMembers).where(borrowed).for("update");
      if (m)
        await tx
          .update(agentTeamMembers)
          .set({ prior: carry(m, before, after) })
          .where(borrowed);
    });
  }
  return result;
}

/** How it was before the agent, with what a person has just changed. */
function carry(m: Member, before: WorkBefore, after: WorkBefore): WorkBefore {
  const prior = m.prior!;
  const definition = prior.definition && { ...prior.definition };
  if (definition)
    for (const [key, value] of Object.entries(after.definition ?? {}))
      if (!same(value, before.definition?.[key])) definition[key] = value;
  const triggers = prior.triggers.filter((t) => after.triggers.some((a) => a.id === t.id));
  for (const t of after.triggers) {
    const was = before.triggers.find((b) => b.id === t.id);
    const at = triggers.findIndex((x) => x.id === t.id);
    // One the agent added stays the agent's, whatever else changed about it.
    if (was && (at < 0 || same(was, t))) continue;
    if (at < 0) triggers.push(t);
    else triggers[at] = t;
  }
  return {
    definition,
    merging: same(before.merging, after.merging) ? prior.merging : after.merging,
    triggers,
  };
}
