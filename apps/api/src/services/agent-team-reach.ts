/**
 * How far a team member's own tools reach: the work it started, directly or
 * below, and nobody else's. It may also message the rest of its team. Whoever
 * isn't a member (the person's conversation, an agent a person started) is
 * held only by the ordinary owner and workspace rules.
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  agentTeamMembers,
  agentTeams,
  interactiveSessions,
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
import {
  callerOf,
  isAPersons,
  isCallersTeam,
  memberFor,
  scheduleNote,
  withDescendants,
  type Member,
} from "./agent-teams.js";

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

type Row = Parameters<typeof requireChange>[1] & { id: string };

/** To run it as it is: `requireChange`, and within the caller's reach when it is a team member. */
export async function mayRun(p: ControllerPrincipal, row: Row): Promise<void> {
  requireChange(p, row);
  await requireReach(p, [row.id]);
}

const THEIRS =
  "This is a person's work: your team has no record of making it (work from before teams were recorded counts as a person's), or a person has saved or changed it since. You can read it and run it as it is. For anything else start work of your own, or ask the person to change it.";

/**
 * To change it in any way. An agent acting on its own may only change what its
 * own team made and no person has touched since. A person's conversation acts
 * for them, on their approval (controller-mcp.ts).
 */
export async function mayChange(p: ControllerPrincipal, row: Row): Promise<void> {
  await mayRun(p, row);
  if ((await actsAlone(p)) && !(await madeByTeamOf(p, row.id)))
    throw new ControllerError(403, THEIRS);
}

/** Every agent but the conversation a person leads. */
export async function actsAlone(p: ControllerPrincipal): Promise<boolean> {
  if (!p.run) return false;
  return !p.run.sessionId || !!(await callerOf(p))?.member;
}

/** Whether the caller's team made this work, or this run, and no person has made it theirs. */
async function madeByTeamOf(p: ControllerPrincipal, id: string): Promise<boolean> {
  return !(await isAPersons(id)) && inTeamOf(p, id);
}

/** Whether every record of this work is of the caller's team (`isCallersTeam`). */
async function inTeamOf(p: ControllerPrincipal, id: string): Promise<boolean> {
  const caller = await callerOf(p);
  const rows = await db
    .select({ team: agentTeams, stoppedByPerson: agentTeamMembers.stoppedByPerson })
    .from(agentTeamMembers)
    .innerJoin(agentTeams, eq(agentTeams.id, agentTeamMembers.teamId))
    .where(or(eq(agentTeamMembers.childId, id), eq(agentTeamMembers.runId, id)));
  if (!caller || !rows.length) return false;
  for (const { team, stoppedByPerson } of rows) {
    if (!(await isCallersTeam(caller, team))) return false;
    // Another run made it, and a person's Stop is the last word on that.
    if (stoppedByPerson && !caller.member && team.rootId !== caller.id) return false;
  }
  return true;
}

/** To end a run: one the caller's team made, or is running for a person. */
export async function mayEnd(p: ControllerPrincipal, row: Row): Promise<void> {
  await mayRun(p, row);
  if (!(await actsAlone(p)) || (await madeByTeamOf(p, row.id))) return;
  const m = await memberFor([row.id]);
  if (!m || m.endedAt || !(await inTeamOf(p, row.id))) throw new ControllerError(403, THEIRS);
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
 * terminal, which only points at it. A conversation that goes on elsewhere, in
 * a resumed terminal or moved to a pod, still shows what was said before.
 */
export async function isMembersWork(id: string): Promise<boolean> {
  const moved = await db
    .select({ id: localTerminals.id })
    .from(interactiveSessions)
    .innerJoin(
      localTerminals,
      and(
        sql`${localTerminals.hostId}::text = ${interactiveSessions.movedFrom}->>'hostId'`,
        sql`${localTerminals.agentSessionId} = ${interactiveSessions.movedFrom}->>'sessionId'`,
      ),
    )
    .where(eq(interactiveSessions.id, id));
  for (const original of moved) if (await isMembersWork(original.id)) return true;
  const [[terminal], [turn], [review]] = await Promise.all([
    db
      .select({
        job: localTerminals.workflowRunId,
        task: localTerminals.taskId,
        automation: localTerminals.blueprintId,
        resumed: localTerminals.resumedFromTerminalId,
      })
      .from(localTerminals)
      .where(eq(localTerminals.id, id)),
    db
      .select({ on: persistentAgentTurns.agentId })
      .from(persistentAgentTurns)
      .where(eq(persistentAgentTurns.id, id)),
    db.select({ on: prReviewRuns.prReviewId }).from(prReviewRuns).where(eq(prReviewRuns.id, id)),
  ]);
  if (terminal?.resumed && (await isMembersWork(terminal.resumed))) return true;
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
  if (!(await actsAlone(p))) return;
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
