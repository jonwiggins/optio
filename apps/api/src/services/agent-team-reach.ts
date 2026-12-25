/**
 * How far a team member's own tools reach: the work it started, directly or
 * below, and nobody else's. It may also message the rest of its team. Whoever
 * isn't a member (the person's conversation, an agent a person started) is
 * held only by the ordinary owner and workspace rules.
 */
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  agentTeamMembers,
  localTerminals,
  persistentAgentTurns,
  persistentAgents,
  prReviewRuns,
  sessionChatTurns,
  workDefinitions,
  workRuns,
} from "../db/schema.js";
import { ControllerError, requireChange } from "./controller-access.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import { callerOf, memberFor, scheduleNote, withDescendants, type Member } from "./agent-teams.js";

const OUTSIDE =
  "You are part of an agent team, so you can only act on work you started. For anything else, tell your coordinator with optio_report.";

/** The members below this one. A run also has what earlier runs of its definition started. */
async function below(me: Member, workId: string | null): Promise<Member[]> {
  const all = await db
    .select()
    .from(agentTeamMembers)
    .where(eq(agentTeamMembers.teamId, me.teamId));
  const definition =
    me.childKind === "run" && workId
      ? all.find((m) => m.id === me.parentMemberId && m.childId === workId)
      : undefined;
  const from = [me, ...(definition ? all.filter((m) => m.parentMemberId === definition.id) : [])];
  return from
    .flatMap((m) => withDescendants(all, m.id))
    .filter((m) => !from.some((f) => f.id === m.id));
}

/** Refuses a member acting on work outside its reach. `ids` name one piece of work. */
export async function requireReach(p: ControllerPrincipal, ids: (string | null)[]): Promise<void> {
  if (!p.run) return;
  const me = (await callerOf(p))?.member;
  if (!me) return;
  const target = await memberFor(ids);
  const [run] = await db
    .select({ workId: workRuns.workId })
    .from(workRuns)
    .where(eq(workRuns.id, p.run.id));
  if (!target || !(await below(me, run?.workId ?? null)).some((m) => m.id === target.id))
    throw new ControllerError(403, OUTSIDE);
}

/** `requireChange`, and within the caller's reach when it is a team member. */
export async function mayChange(
  p: ControllerPrincipal,
  row: Parameters<typeof requireChange>[1] & { id: string },
): Promise<void> {
  requireChange(p, row);
  await requireReach(p, [row.id]);
}

/** Of these agents and runs, the ones this one may message: a member only reaches its own team. */
export async function reachableBy(fromIds: (string | null)[], to: string[]): Promise<Set<string>> {
  const me = await memberFor(fromIds);
  if (!me) return new Set(to);
  const team = await Promise.all(to.map((id) => memberFor([id])));
  return new Set(to.filter((_, i) => team[i]?.teamId === me.teamId));
}
export const OUTSIDE_TEAM_MESSAGE =
  "You are part of an agent team, so you can only message its members. Your coordinator hears you through optio_report.";

/**
 * Whether this work, run, turn, review or terminal was a team member's: what
 * it wrote is an agent's word. A run on a machine is read through its
 * terminal, which only points at it.
 */
export async function isMembersWork(id: string): Promise<boolean> {
  const [[terminal], [turn], [review]] = await Promise.all([
    db
      .select({
        job: localTerminals.workflowRunId,
        task: localTerminals.taskId,
        automation: localTerminals.blueprintId,
      })
      .from(localTerminals)
      .where(eq(localTerminals.id, id)),
    db
      .select({ on: persistentAgentTurns.agentId })
      .from(persistentAgentTurns)
      .where(eq(persistentAgentTurns.id, id)),
    db.select({ on: prReviewRuns.prReviewId }).from(prReviewRuns).where(eq(prReviewRuns.id, id)),
  ]);
  const runIds = [id, terminal?.job, terminal?.task].filter((x): x is string => !!x);
  const runs = await db
    .select({ work: workRuns.workId, parent: workRuns.parentTaskId })
    .from(workRuns)
    .where(inArray(workRuns.id, runIds));
  const all = [
    ...runIds,
    ...runs.flatMap((r) => [r.work, r.parent]),
    terminal?.automation,
    turn?.on,
    review?.on,
  ];
  return !!(await memberFor(all, { past: true }));
}

/** This turn has read a member's words, so its later writes ask the person first. */
export async function noteMemberText(p: ControllerPrincipal): Promise<void> {
  if (p.run?.kind !== "session-turn") return;
  await db
    .update(sessionChatTurns)
    .set({ readMemberTextAt: new Date() })
    .where(eq(sessionChatTurns.id, p.run.id));
}

/** Work that goes on by itself, about to be changed: named by its id, or by the prompt it uses. */
export type Lasting = { workId: string } | { promptId: string };

/**
 * Whether a person is asked first even where approval cards are off, and what
 * the card says besides the change: the work came from a team, so this makes
 * it spend outside the team's limit, or what it starts by itself could use
 * Optio's tools to start more.
 */
export async function asksAnyway(what: Lasting): Promise<{ ask: boolean; note: string | null }> {
  const note = "workId" in what ? await scheduleNote(what.workId) : null;
  return { note, ask: !!note || (await leavesManagers(what)) };
}

async function leavesManagers(what: Lasting): Promise<boolean> {
  const uses = (table: typeof workDefinitions | typeof persistentAgents) =>
    "workId" in what ? eq(table.id, what.workId) : eq(table.promptTemplateId, what.promptId);
  const rows = [
    ...(await db
      .select({ settings: workDefinitions.settings })
      .from(workDefinitions)
      .where(uses(workDefinitions))),
    ...(await db
      .select({ settings: persistentAgents.settings })
      .from(persistentAgents)
      .where(uses(persistentAgents))),
  ];
  return rows.some((r) => r.settings?.controllerAccess === "manage");
}

/** An agent on its own may not rewrite the instructions of work it didn't start. */
export async function requireOwnPrompt(p: ControllerPrincipal, promptId: string): Promise<void> {
  if (!p.run || p.run.sessionId) return;
  if ((await callerOf(p))?.member) throw new ControllerError(403, OUTSIDE);
  const [[work], [agent]] = await Promise.all([
    db
      .select({ id: workDefinitions.id })
      .from(workDefinitions)
      .where(eq(workDefinitions.promptTemplateId, promptId))
      .limit(1),
    db
      .select({ id: persistentAgents.id })
      .from(persistentAgents)
      .where(eq(persistentAgents.promptTemplateId, promptId))
      .limit(1),
  ]);
  if (work || agent)
    throw new ControllerError(
      403,
      "Saved work uses this prompt, so changing it would change that work. Save a new prompt instead, or ask a person.",
    );
}
