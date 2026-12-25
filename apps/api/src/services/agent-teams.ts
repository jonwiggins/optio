/**
 * Agent teams (docs/agent-teams.md): every piece of work an agent starts
 * through the controller is recorded under whoever started it, admitted
 * against the team's limits, and ended when it should be.
 *
 * - The record (`agent_team_members`) is written before the work exists, with
 *   the id the work will get, in the transaction that counts the team. The
 *   team's row is the lock, so parallel calls can't pass a limit together,
 *   and a Stop that lands in between is seen by whoever is creating.
 * - Who started what comes from the run credential the server authenticated
 *   (`ControllerPrincipal.run`), never from a tool's arguments.
 * - Everything after that is idempotent: each step claims a row with a
 *   compare-and-swap, so any number of API instances may sweep at once.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  TEAM_MAX_EXPIRY_HOURS,
  parseIntEnv,
  type TeamChildKind,
  type TeamEndReason,
  type TeamLimitSettings,
  type TeamMemberLifetime,
  type TeamReportKind,
} from "@optio/shared";
import { db } from "../db/client.js";
import {
  agentTeamMembers,
  agentTeamReports,
  agentTeams,
  interactiveSessions,
  persistentAgentTurns,
  persistentAgents,
  sessionChatEvents,
  sessionChatTurns,
  workRuns,
} from "../db/schema.js";
import { logger } from "../logger.js";
import { ControllerError } from "./controller-access.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import { startedByPerson } from "./turn-origin.js";
import { childStates, endChild, type ChildState } from "./agent-team-children.js";

export type Team = typeof agentTeams.$inferSelect;
export type Member = typeof agentTeamMembers.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Work whose creation hasn't been confirmed after this long never will be. */
const CREATE_TIMEOUT_MS = 10 * 60_000;
/** Another instance may take over an ending that hasn't finished by then. */
const ENDING_LEASE_MS = 60_000;
/** An agent that reported it is done gets this long to finish its turn. */
const DONE_GRACE_MS = 2 * 60_000;
const REQUEST_MAX_CHARS = 8_000;
export const REPORT_MAX_CHARS = 4_000;
const MAX_REPORTS_PER_MEMBER = 50;
/** With no person around, an agent's next team after this long is a new one, with a new budget. */
const TEAM_IDLE_RESET_MS = 24 * 60 * 60_000;

export const isOpen = (m: Pick<Member, "endedAt">) => !m.endedAt;
const openMember = isNull(agentTeamMembers.endedAt);

// ── Who is asking ───────────────────────────────────────────────────────────

/** The conversation, agent or run behind a controller call, as the server authenticated it. */
export interface TeamCaller {
  kind: "session" | "agent" | "run";
  id: string;
  /** Its own membership, when an agent started it too. */
  member: Member | null;
  /** When the calling turn or run began: a Stop after that is meant for it. */
  since: Date;
  /** A session turn that a person started. */
  byPerson: boolean;
  /** What a person (or, for a run, its prompt) asked for, word for word. */
  request: string;
}

/** The membership of a conversation, agent or run; a run also belongs to its definition's. */
export async function memberFor(ids: (string | null | undefined)[]): Promise<Member | null> {
  const wanted = ids.filter((id): id is string => !!id);
  if (!wanted.length) return null;
  const rows = await db
    .select()
    .from(agentTeamMembers)
    .where(or(inArray(agentTeamMembers.childId, wanted), inArray(agentTeamMembers.runId, wanted)));
  const rank = (m: Member) =>
    Math.min(
      ...[m.childId, m.runId].map((id) => (id && wanted.includes(id) ? wanted.indexOf(id) : 99)),
    );
  return rows.sort((a, b) => rank(a) - rank(b) || +b.createdAt - +a.createdAt)[0] ?? null;
}

/** The membership behind a controller grant's run, if it still counts. */
export async function openMemberForRun(
  kind: "work-run" | "turn" | "session-turn",
  id: string,
): Promise<Member | null> {
  let ids: (string | null)[] = [id];
  if (kind === "turn") {
    const [turn] = await db
      .select({ agentId: persistentAgentTurns.agentId })
      .from(persistentAgentTurns)
      .where(eq(persistentAgentTurns.id, id));
    ids = [turn?.agentId ?? null];
  } else if (kind === "session-turn") {
    const [turn] = await db
      .select({ sessionId: sessionChatTurns.sessionId })
      .from(sessionChatTurns)
      .where(eq(sessionChatTurns.id, id));
    ids = [turn?.sessionId ?? null];
  } else {
    const [run] = await db
      .select({ workId: workRuns.workId })
      .from(workRuns)
      .where(eq(workRuns.id, id));
    ids = [id, run?.workId ?? null];
  }
  const member = await memberFor(ids);
  return member && isOpen(member) ? member : null;
}

export async function callerOf(p: ControllerPrincipal): Promise<TeamCaller | null> {
  const run = p.run;
  if (!run) return null;
  if (run.sessionId) {
    const [turn] = await db.select().from(sessionChatTurns).where(eq(sessionChatTurns.id, run.id));
    return {
      kind: "session",
      id: run.sessionId,
      member: await memberFor([run.sessionId]),
      since: turn?.startedAt ?? new Date(0),
      byPerson: startedByPerson(turn?.origin),
      request: await sessionRequest(run.sessionId),
    };
  }
  if (run.agentId) {
    const [[turn], [agent]] = await Promise.all([
      db.select().from(persistentAgentTurns).where(eq(persistentAgentTurns.id, run.id)),
      db.select().from(persistentAgents).where(eq(persistentAgents.id, run.agentId)),
    ]);
    return {
      kind: "agent",
      id: run.agentId,
      member: await memberFor([run.agentId]),
      since: turn?.startedAt ?? turn?.createdAt ?? new Date(0),
      byPerson: false,
      request: (agent?.initialPrompt ?? "").slice(0, REQUEST_MAX_CHARS),
    };
  }
  const [row] = await db.select().from(workRuns).where(eq(workRuns.id, run.id));
  return {
    kind: "run",
    id: run.id,
    member: await memberFor([run.id, row?.workId]),
    since: row?.startedAt ?? row?.createdAt ?? new Date(0),
    byPerson: false,
    request: (row?.prompt ?? "").slice(0, REQUEST_MAX_CHARS),
  };
}

/** The person's latest messages in the conversation, word for word, oldest first. */
async function sessionRequest(sessionId: string): Promise<string> {
  const rows = await db
    .select({ content: sessionChatEvents.content })
    .from(sessionChatEvents)
    .where(
      and(
        eq(sessionChatEvents.sessionId, sessionId),
        eq(sessionChatEvents.logType, "user_message"),
        sql`COALESCE(${sessionChatEvents.metadata}->'frame'->>'origin', 'person') = 'person'`,
      ),
    )
    .orderBy(desc(sessionChatEvents.timestamp), desc(sessionChatEvents.seq))
    .limit(3);
  const kept: string[] = [];
  let left = REQUEST_MAX_CHARS;
  for (const { content } of rows) {
    // The newest message always goes, cut if it must be; an older one only whole.
    if (content.length > left && kept.length) break;
    kept.push(content.slice(0, left));
    left -= content.length;
    if (left <= 0) break;
  }
  return kept.reverse().join("\n\n");
}

// ── Limits ──────────────────────────────────────────────────────────────────

export async function teamLimits(workspaceId: string | null): Promise<TeamLimitSettings> {
  const { getSettings } = await import("./optio-settings-service.js");
  const s = await getSettings(workspaceId);
  return {
    teamMaxMembers: s.teamMaxMembers,
    teamMaxDepth: s.teamMaxDepth,
    teamMaxSpendUsd: s.teamMaxSpendUsd,
    teamDefaultExpiryHours: s.teamDefaultExpiryHours,
  };
}

export interface TeamSpend {
  /** Priced usage; a minimum while `unpriced` isn't 0. */
  usd: number;
  /** Usage records with tokens but no known price. */
  unpriced: number;
}

/**
 * What a team has cost, from the usage ledger: its members' work (and the
 * runs it started), plus the coordinator's own turns that its members'
 * reports started.
 */
export async function teamSpend(teamId: string, tx: Pick<Tx, "execute"> = db): Promise<TeamSpend> {
  const [row] = await tx.execute<{ usd: string | null; unpriced: string }>(sql`
    SELECT SUM(l.cost_usd) AS usd, COUNT(*) FILTER (WHERE l.cost_usd IS NULL) AS unpriced
    FROM usage_ledger l
    WHERE l.id IN (
      SELECT x.id FROM agent_team_members m JOIN usage_ledger x
        ON (x.work_id = m.child_id OR x.source_id = m.child_id OR x.source_id = m.run_id)
        WHERE m.team_id = ${teamId}::uuid AND x.occurred_at >= m.created_at
      UNION
      SELECT x.id FROM agent_teams t
        JOIN session_chat_turns c ON c.session_id = t.root_id AND c.origin = 'team' AND c.started_at >= t.created_at
        JOIN usage_ledger x ON x.source_id = c.id
        WHERE t.id = ${teamId}::uuid
    )`);
  return { usd: Number(row?.usd ?? 0), unpriced: Number(row?.unpriced ?? 0) };
}

export const spendText = (s: TeamSpend) =>
  `$${s.usd.toFixed(2)}${s.unpriced ? ` at least; ${s.unpriced} usage record${s.unpriced === 1 ? " has" : "s have"} no known price` : ""}`;

/**
 * Why a member's next run or turn has to wait: its team has spent its limit.
 * The wording matches usage-budget-service's holds, which clear by prefix.
 */
export async function teamSpendHold(ids: (string | null | undefined)[]): Promise<string | null> {
  const member = await memberFor(ids);
  if (!member || !isOpen(member)) return null;
  const [team] = await db.select().from(agentTeams).where(eq(agentTeams.id, member.teamId));
  if (!team) return null;
  const [limits, spend] = await Promise.all([teamLimits(team.workspaceId), teamSpend(team.id)]);
  return spend.usd >= limits.teamMaxSpendUsd
    ? `Usage budget reached: this agent team has spent ${spendText(spend)} of its $${limits.teamMaxSpendUsd} limit. A workspace admin can raise it in Settings.`
    : null;
}

// ── Admission ───────────────────────────────────────────────────────────────

export interface NewMember {
  kind: TeamChildKind;
  name: string;
  role?: string | null;
  goal: string;
  acceptance?: string | null;
  runtime?: string | null;
  lifetime: TeamMemberLifetime;
  expiresInHours?: number;
  /** Creates the work under the ids the record already names. */
  create: (ids: {
    id: string;
    runId: string;
    memberId: string;
  }) => Promise<{ id?: string; runId?: string | null; result: unknown }>;
}

export type Started =
  { ok: true; member: Member; result: unknown } | { ok: false; member: Member; error: unknown };

/** The team open under this root, locked; made when there is none. */
async function lockTeam(
  tx: Tx,
  p: ControllerPrincipal,
  caller: TeamCaller,
  /** False to stay with a finished team instead of beginning a new one. */
  renew = true,
): Promise<Team> {
  if (caller.member) {
    const [team] = await tx
      .select()
      .from(agentTeams)
      .where(eq(agentTeams.id, caller.member.teamId))
      .for("update");
    return team;
  }
  const open = async () => {
    const [team] = await tx
      .insert(agentTeams)
      .values({
        rootKind: caller.kind,
        rootId: caller.id,
        workspaceId: p.actor.workspaceId,
        ownerUserId: p.actor.userId,
        originalRequest: caller.request || null,
      })
      // The no-op update takes the row's lock when the team is already there.
      .onConflictDoUpdate({
        target: agentTeams.rootId,
        targetWhere: isNull(agentTeams.closedAt),
        set: { rootId: caller.id },
      })
      .returning();
    return team;
  };
  const team = await open();
  // A stopped team stays the one a turn from before the Stop has to answer to.
  if (!renew || (team.stopRequestedAt && caller.since <= team.stopRequestedAt)) return team;
  // A finished team gives way to a new one, with its own budget, only when a
  // person asks for more, or when an agent on its own has let a day pass.
  // Its own report turns never reset what it may spend.
  const members = await tx
    .select({ endedAt: agentTeamMembers.endedAt })
    .from(agentTeamMembers)
    .where(eq(agentTeamMembers.teamId, team.id));
  if (!members.length || members.some((m) => !m.endedAt)) return team;
  const last = Math.max(...members.map((m) => +m.endedAt!));
  if (!caller.byPerson && Date.now() - last < TEAM_IDLE_RESET_MS) return team;
  await tx.update(agentTeams).set({ closedAt: new Date() }).where(eq(agentTeams.id, team.id));
  return open();
}

interface Rules {
  limits: TeamLimitSettings;
  /** The conversation at the top asks its person before each change. */
  confirms: boolean;
}

/** Read before the transaction: a query of its own inside one could wait on the pool forever. */
async function rulesFor(p: ControllerPrincipal, caller: TeamCaller): Promise<Rules> {
  const limits = await teamLimits(p.actor.workspaceId);
  if (!caller.member) return { limits, confirms: false };
  const [team] = await db.select().from(agentTeams).where(eq(agentTeams.id, caller.member.teamId));
  return { limits, confirms: team?.rootKind === "session" && (await sessionConfirms(team)) };
}

/** Every rule about starting something, checked with the team's row locked. */
async function admit(
  tx: Tx,
  caller: TeamCaller,
  team: Team,
  count: number,
  { limits, confirms }: Rules,
) {
  if (team.stopRequestedAt && caller.since <= team.stopRequestedAt)
    throw new ControllerError(
      409,
      "This team was stopped. Nothing new starts until you are asked again.",
    );
  let parent: Member | null = null;
  if (caller.member) {
    [parent] = await tx
      .select()
      .from(agentTeamMembers)
      .where(eq(agentTeamMembers.id, caller.member.id));
    if (!parent || parent.endedAt || parent.endReason)
      throw new ControllerError(
        409,
        "You have finished or been stopped, so you can't start more work.",
      );
    if (parent.expiresAt <= new Date())
      throw new ControllerError(409, "Your time is up, so you can't start more work.");
    if (confirms)
      throw new ControllerError(
        403,
        "Starting agents needs the person's approval, which only the conversation at the top of the team can ask for. Ask your coordinator with optio_report.",
      );
  }
  const depth = (parent?.depth ?? 0) + 1;
  if (depth > limits.teamMaxDepth)
    throw new ControllerError(
      409,
      `This team may be ${limits.teamMaxDepth} level${limits.teamMaxDepth === 1 ? "" : "s"} deep, so you can't start agents of your own. Ask your coordinator.`,
    );
  const [{ active }] = await tx
    .select({ active: sql<number>`COUNT(*)::int` })
    .from(agentTeamMembers)
    .where(and(eq(agentTeamMembers.teamId, team.id), openMember));
  if (active + count > limits.teamMaxMembers)
    throw new ControllerError(
      409,
      `This team has ${active} of ${limits.teamMaxMembers} members working, so ${count} more can't start. Stop or wait for some, or ask a workspace admin to raise the limit.`,
    );
  const spend = await teamSpend(team.id, tx);
  if (spend.usd >= limits.teamMaxSpendUsd)
    throw new ControllerError(
      409,
      `This team has spent ${spendText(spend)} of its $${limits.teamMaxSpendUsd} limit. Nothing new can start.`,
    );
  return { parent, depth, active, spend };
}

/** Whether the conversation at the top asks its person before each change. */
async function sessionConfirms(team: Team): Promise<boolean> {
  const [session] = await db
    .select({ assistant: interactiveSessions.assistant })
    .from(interactiveSessions)
    .where(eq(interactiveSessions.id, team.rootId));
  if (!session?.assistant) return true;
  const { getSettings } = await import("./optio-settings-service.js");
  return (await getSettings(team.workspaceId)).confirmWrites;
}

/** The checks alone, so a plan that can't start is refused before a person is asked. */
export async function checkAdmission(p: ControllerPrincipal, caller: TeamCaller, count: number) {
  await settleTeamOf(caller);
  const { usageBudgetHold } = await import("./usage-budget-service.js");
  const hold = await usageBudgetHold({
    workspaceId: p.actor.workspaceId,
    ownerUserId: p.actor.userId,
  });
  if (hold) throw new ControllerError(409, hold);
  const rules = await rulesFor(p, caller);
  class Checked extends Error {
    constructor(readonly value: { limits: TeamLimitSettings; spend: TeamSpend; active: number }) {
      super();
    }
  }
  try {
    // Rolled back: a refused or unapproved plan leaves no team behind.
    return await db.transaction(async (tx): Promise<Checked["value"]> => {
      const team = await lockTeam(tx, p, caller);
      const { active, spend } = await admit(tx, caller, team, count, rules);
      throw new Checked({ limits: rules.limits, spend, active });
    });
  } catch (err) {
    if (err instanceof Checked) return err.value;
    throw err;
  }
}

/** Members whose work has finished don't count: look before counting. */
async function settleTeamOf(caller: TeamCaller) {
  const [team] = caller.member
    ? [{ id: caller.member.teamId }]
    : await db
        .select({ id: agentTeams.id })
        .from(agentTeams)
        .where(and(eq(agentTeams.rootId, caller.id), isNull(agentTeams.closedAt)));
  if (team) await settleTeam(team.id);
}

/**
 * Starts work for an agent: records all of it at once, or refuses all of it,
 * then creates each piece under its recorded id. One that can't be created is
 * settled as failed and the rest go on.
 */
export async function startMembers(
  p: ControllerPrincipal,
  wanted: NewMember[],
): Promise<Started[]> {
  const caller = await callerOf(p);
  if (!caller) throw new ControllerError(403, "Only an agent's own run has a team");
  await checkAdmission(p, caller, wanted.length);
  const rules = await rulesFor(p, caller);
  const { limits } = rules;
  const members = await db.transaction(async (tx) => {
    const team = await lockTeam(tx, p, caller);
    const { parent, depth } = await admit(tx, caller, team, wanted.length, rules);
    if (!caller.member && caller.byPerson && caller.request)
      await tx
        .update(agentTeams)
        .set({ originalRequest: caller.request })
        .where(eq(agentTeams.id, team.id));
    return tx
      .insert(agentTeamMembers)
      .values(
        wanted.map((w, i) => {
          const hours = Math.min(
            w.expiresInHours ?? limits.teamDefaultExpiryHours,
            TEAM_MAX_EXPIRY_HOURS,
          );
          const expiresAt = new Date(Date.now() + hours * 3_600_000);
          return {
            teamId: team.id,
            // In the order they were asked for, wherever they are listed.
            createdAt: sql`now() + ${i} * interval '1 millisecond'`,
            parentMemberId: parent?.id ?? null,
            parentKind: caller.kind,
            parentId: caller.id,
            childKind: w.kind,
            childId: randomUUID(),
            runId: w.kind === "standalone" && w.lifetime === "finite" ? randomUUID() : null,
            name: w.name.slice(0, 200),
            role: w.role?.slice(0, 100) || null,
            goal: w.goal.slice(0, REQUEST_MAX_CHARS),
            acceptance: w.acceptance?.slice(0, REPORT_MAX_CHARS) || null,
            runtime: w.runtime ?? null,
            depth,
            lifetime: w.lifetime,
            // Nobody outlives whoever started them.
            expiresAt: parent && parent.expiresAt < expiresAt ? parent.expiresAt : expiresAt,
          };
        }),
      )
      .returning();
  });
  const started: Started[] = [];
  for (const [i, member] of members.entries()) started.push(await create(member, wanted[i]));
  return started;
}

async function create(member: Member, wanted: NewMember): Promise<Started> {
  try {
    const [still] = await db
      .select({ status: agentTeamMembers.status })
      .from(agentTeamMembers)
      .where(eq(agentTeamMembers.id, member.id));
    if (still?.status !== "creating") {
      await finalize(member.id, "stopped", "Stopped before it started.");
      throw new ControllerError(409, "The team was stopped before this member started.");
    }
    const made = await wanted.create({
      id: member.childId,
      runId: member.runId ?? randomUUID(),
      memberId: member.id,
    });
    if ((made.id && made.id !== member.childId) || made.runId !== undefined) {
      const named = await rename(member, made.id ?? member.childId, made.runId ?? member.runId);
      if (!named) return { ok: true, member, result: made.result };
      member = named;
    }
    // A Stop that came while the work was being created has nothing to end
    // yet, so whoever finishes creating it ends it.
    const [active] = await db
      .update(agentTeamMembers)
      .set({
        startedAt: new Date(),
        status: sql`CASE WHEN ${agentTeamMembers.status} = 'creating' THEN 'active' ELSE ${agentTeamMembers.status} END`,
      })
      .where(eq(agentTeamMembers.id, member.id))
      .returning();
    if (active.status !== "active") {
      await endMember(member.id);
      return {
        ok: false,
        member: active,
        error: new ControllerError(
          409,
          "The team was stopped while this member was being started, so it was ended.",
        ),
      };
    }
    return { ok: true, member: active, result: made.result };
  } catch (error) {
    const known = error instanceof ControllerError || (error as { status?: number })?.status;
    await finalize(
      member.id,
      "failed",
      `Couldn't be started: ${known && error instanceof Error ? error.message : "an internal error"}`,
      // The caller gets the error itself.
      { report: false },
    );
    return { ok: false, member, error };
  }
}

/** Work that already had an id (a resumed session that was open all along) keeps its first record. */
async function rename(member: Member, childId: string, runId: string | null) {
  try {
    const [row] = await db
      .update(agentTeamMembers)
      .set({ childId, runId })
      .where(eq(agentTeamMembers.id, member.id))
      .returning();
    return row;
  } catch {
    await db.delete(agentTeamMembers).where(eq(agentTeamMembers.id, member.id));
    return null;
  }
}

/** Running a finished member again needs the same room in the team as a new one. */
export async function readmit(p: ControllerPrincipal, workId: string): Promise<void> {
  const caller = await callerOf(p);
  if (!caller) return;
  const found = await memberFor([workId]);
  if (!found || isOpen(found)) return;
  await checkAdmission(p, caller, 1);
  const rules = await rulesFor(p, caller);
  await db.transaction(async (tx) => {
    const team = await lockTeam(tx, p, caller, false);
    await admit(tx, caller, team, 1, rules);
    await tx
      .update(agentTeamMembers)
      .set({
        // Whoever starts it again is the one it now answers to.
        ...(team.id === found.teamId
          ? {}
          : {
              teamId: team.id,
              parentMemberId: caller.member?.id ?? null,
              parentKind: caller.kind,
              parentId: caller.id,
              depth: (caller.member?.depth ?? 0) + 1,
              createdAt: new Date(),
            }),
        status: "active",
        endReason: null,
        endedAt: null,
        endingUntil: null,
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + rules.limits.teamDefaultExpiryHours * 3_600_000),
      })
      .where(and(eq(agentTeamMembers.id, found.id), sql`${agentTeamMembers.endedAt} IS NOT NULL`));
  });
}

// ── Reports ─────────────────────────────────────────────────────────────────

const clip = (s: string, max = REPORT_MAX_CHARS) =>
  s.length > max ? `${s.slice(0, max)} [cut]` : s;

async function insertReport(
  tx: Pick<Tx, "insert">,
  member: Member,
  kind: TeamReportKind,
  body: string,
  wakes = true,
) {
  await tx
    .insert(agentTeamReports)
    .values({ teamId: member.teamId, memberId: member.id, kind, body: clip(body), wakes });
}

/** A member's own word, through `optio_report`. */
export async function reportFrom(
  memberId: string,
  kind: "done" | "question" | "blocked" | "progress",
  body: string,
): Promise<{ note: string }> {
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select()
      .from(agentTeamMembers)
      .where(eq(agentTeamMembers.id, memberId));
    if (found)
      await tx.select().from(agentTeams).where(eq(agentTeams.id, found.teamId)).for("update");
    const [member] = await tx
      .select()
      .from(agentTeamMembers)
      .where(eq(agentTeamMembers.id, memberId));
    if (!member || member.endedAt || member.endReason)
      throw new ControllerError(
        409,
        "Your part in this team has ended, so there is nobody to report to.",
      );
    const [{ sent }] = await tx
      .select({ sent: sql<number>`COUNT(*)::int` })
      .from(agentTeamReports)
      .where(eq(agentTeamReports.memberId, memberId));
    // The last word always gets through.
    if (kind !== "done" && sent >= MAX_REPORTS_PER_MEMBER)
      throw new ControllerError(429, "You have sent too many reports. Finish, then report done.");
    const archives = kind === "done" && member.lifetime === "persistent";
    await tx
      .update(agentTeamMembers)
      .set({
        result: clip(body),
        ...(archives
          ? { endReason: "done" as const, endingUntil: new Date(Date.now() + DONE_GRACE_MS) }
          : {}),
      })
      .where(eq(agentTeamMembers.id, memberId));
    // "Done" is told once the work has really ended, with what it left behind.
    if (kind !== "done") await insertReport(tx, member, kind, body, kind !== "progress");
    return {
      note:
        kind !== "done"
          ? "Saved. Your coordinator gets it with its next update. Answers arrive in your inbox."
          : archives
            ? "Saved. Finish this turn now; you will then be archived."
            : "Saved. Your coordinator gets it when this run ends, so finish now.",
    };
  });
}

// ── Endings ─────────────────────────────────────────────────────────────────

type EndStatus = "done" | "failed" | "stopped" | "expired" | "released";

/** Records an ending, once, together with what its starter is told. */
async function finalize(
  memberId: string,
  status: EndStatus,
  text: string | null,
  opts: { report?: boolean; wakes?: boolean } = {},
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select()
      .from(agentTeamMembers)
      .where(eq(agentTeamMembers.id, memberId));
    if (!found) return false;
    await tx.select().from(agentTeams).where(eq(agentTeams.id, found.teamId)).for("update");
    const [member] = await tx
      .update(agentTeamMembers)
      .set({ status, endedAt: new Date(), ...(text ? { result: clip(text) } : {}) })
      .where(and(eq(agentTeamMembers.id, memberId), openMember))
      .returning();
    if (!member) return false;
    if (status !== "released" && opts.report !== false)
      await insertReport(
        tx,
        member,
        status,
        text ?? member.result ?? "No result was given.",
        opts.wakes,
      );
    return true;
  });
}

/** What a finished member leaves its coordinator: its own report, else what the run recorded. */
const outcome = (m: Member, s: ChildState) =>
  [m.result, m.result && s.result === m.result ? null : m.result ? s.link : (s.result ?? s.link)]
    .filter(Boolean)
    .join("\n") || null;

/** Settles members whose work has ended by itself, and notes the ones that are stuck. */
async function settleTeam(teamId: string): Promise<void> {
  const members = await db
    .select()
    .from(agentTeamMembers)
    .where(and(eq(agentTeamMembers.teamId, teamId), openMember));
  const states = await childStates(members);
  for (const m of members) {
    const s = states.get(m.id)!;
    if (m.status === "stopping" || m.endReason) continue;
    if (s.missing) {
      if (m.status === "creating" && Date.now() - +m.createdAt < CREATE_TIMEOUT_MS) continue;
      await finalize(
        m.id,
        "failed",
        m.status === "creating" ? "It never started." : "Its work was deleted.",
      );
    } else if (s.ended && m.childKind === "persistent-agent") {
      // Someone archived it: end it the same way, which looks for its code first.
      await db
        .update(agentTeamMembers)
        .set({ status: "stopping", endReason: "stopped" })
        .where(and(eq(agentTeamMembers.id, m.id), eq(agentTeamMembers.status, "active")));
    } else if (s.ended) {
      // Its creator hasn't confirmed it yet; it will be looked at again.
      if (m.status === "creating" && Date.now() - +m.createdAt < CREATE_TIMEOUT_MS) continue;
      await finalize(m.id, s.ended, outcome(m, s), { wakes: m.lifetime !== "kept" });
    } else if ((s.blockedOn ?? null) !== m.lastNotice) {
      await db.transaction(async (tx) => {
        const [noted] = await tx
          .update(agentTeamMembers)
          .set({ lastNotice: s.blockedOn })
          .where(
            and(
              eq(agentTeamMembers.id, m.id),
              openMember,
              sql`${agentTeamMembers.lastNotice} IS NOT DISTINCT FROM ${m.lastNotice}`,
            ),
          )
          .returning();
        if (noted && s.blockedOn)
          await insertReport(tx, noted, "blocked", s.blockedOn, s.needsHelp);
      });
    }
  }
}

/**
 * Ends one member's work and records it. Safe to call from anywhere, any
 * number of times: the claim keeps two instances from doing it at once, and
 * the record is written once. False while the work hasn't stopped yet; the
 * sweep comes back to it.
 */
async function endMember(memberId: string): Promise<boolean> {
  const [claimed] = await db
    .update(agentTeamMembers)
    .set({ endingUntil: new Date(Date.now() + ENDING_LEASE_MS) })
    .where(
      and(
        eq(agentTeamMembers.id, memberId),
        openMember,
        eq(agentTeamMembers.status, "stopping"),
        or(isNull(agentTeamMembers.endingUntil), sql`${agentTeamMembers.endingUntil} < now()`),
      ),
    )
    .returning();
  if (!claimed) return false;
  try {
    const state = (await childStates([claimed])).get(claimed.id)!;
    const reason: TeamEndReason = claimed.endReason ?? "stopped";
    if (state.missing) {
      // Still being created by someone, who will find it stopped.
      if (!claimed.startedAt && Date.now() - +claimed.createdAt < CREATE_TIMEOUT_MS) return false;
      return finalize(
        claimed.id,
        reason === "expired" ? "expired" : "stopped",
        "Stopped before it started.",
        { wakes: false },
      );
    }
    // An archived agent still has its pod, and maybe code in it, to look at.
    if (state.ended && claimed.childKind !== "persistent-agent")
      return finalize(claimed.id, state.ended, outcome(claimed, state));
    const { finished, note } = await endChild(claimed, reason);
    if (!finished) return false;
    const status: EndStatus =
      reason === "done" ? "done" : reason === "expired" ? "expired" : "stopped";
    const why =
      reason === "expired"
        ? "Its time ran out."
        : reason === "root_ended"
          ? "The conversation or agent that started it ended."
          : reason === "stopped"
            ? "It was stopped."
            : null;
    const text = [why, claimed.result, note].filter(Boolean).join("\n") || null;
    return finalize(claimed.id, status, text, { wakes: reason === "done" || reason === "expired" });
  } finally {
    await db
      .update(agentTeamMembers)
      .set({ endingUntil: null })
      .where(and(eq(agentTeamMembers.id, claimed.id), openMember));
  }
}

/** Marks members to be ended, with the team locked, so nothing slips in between. */
async function markStopping(tx: Tx, members: Member[], reason: TeamEndReason): Promise<Member[]> {
  if (!members.length) return [];
  return tx
    .update(agentTeamMembers)
    .set({ status: "stopping", endReason: reason, endingUntil: null })
    .where(
      and(
        inArray(
          agentTeamMembers.id,
          members.map((m) => m.id),
        ),
        openMember,
      ),
    )
    .returning();
}

/** The member and everything below it, from all the members of its team. */
export function withDescendants(all: Member[], id: string): Member[] {
  const found = all.filter((m) => m.id === id);
  for (const m of found) found.push(...all.filter((c) => c.parentMemberId === m.id));
  return found;
}

const deepestFirst = (a: Member, b: Member) => b.depth - a.depth || +b.createdAt - +a.createdAt;

async function endAll(members: Member[]) {
  for (const m of [...members].sort(deepestFirst))
    await endMember(m.id).catch((err) =>
      logger.warn({ err, memberId: m.id }, "Team member couldn't be ended yet"),
    );
}

/**
 * Stops a team, or one member with everything below it. Whatever is being
 * created at this moment is marked too, and ended by whoever is creating it.
 */
export async function stopTeam(
  teamId: string,
  opts: { memberId?: string; byPerson?: boolean } = {},
): Promise<{ stopping: string[] }> {
  const marked = await db.transaction(async (tx) => {
    const [team] = await tx
      .select()
      .from(agentTeams)
      .where(eq(agentTeams.id, teamId))
      .for("update");
    if (!team) return [];
    if (!opts.memberId && opts.byPerson)
      await tx
        .update(agentTeams)
        .set({ stopRequestedAt: new Date() })
        .where(eq(agentTeams.id, teamId));
    const all = await tx.select().from(agentTeamMembers).where(eq(agentTeamMembers.teamId, teamId));
    const chosen = opts.memberId ? withDescendants(all, opts.memberId) : all;
    return markStopping(tx, chosen.filter(isOpen), "stopped");
  });
  await endAll(marked);
  return { stopping: marked.map((m) => m.id) };
}

// ── The sweep ───────────────────────────────────────────────────────────────

/** Whether the conversation, agent or run at the top is over. */
async function rootEnded(team: Team): Promise<boolean> {
  if (team.rootKind === "session") {
    const [s] = await db
      .select({ state: interactiveSessions.state })
      .from(interactiveSessions)
      .where(eq(interactiveSessions.id, team.rootId));
    return !s || s.state === "ended";
  }
  if (team.rootKind === "agent") {
    const [a] = await db
      .select({ state: persistentAgents.state })
      .from(persistentAgents)
      .where(eq(persistentAgents.id, team.rootId));
    return !a || a.state === "archived";
  }
  const [r] = await db
    .select({ state: workRuns.state })
    .from(workRuns)
    .where(eq(workRuns.id, team.rootId));
  return !r || ["completed", "failed", "cancelled", "pr_opened"].includes(r.state);
}

/** One team's turn of the sweep. Any instance may do it, at the same time as any other. */
export async function sweepTeam(teamId: string): Promise<void> {
  const [team] = await db.select().from(agentTeams).where(eq(agentTeams.id, teamId));
  if (!team) return;
  await settleTeam(teamId);
  const over = await rootEnded(team);
  const open = await db
    .select()
    .from(agentTeamMembers)
    .where(and(eq(agentTeamMembers.teamId, teamId), openMember))
    .orderBy(asc(agentTeamMembers.createdAt));
  const now = new Date();
  // Work the person asked for outlives the team; it just stops being part of it.
  for (const m of open)
    if (m.lifetime === "kept" && m.status === "active" && (over || m.expiresAt <= now))
      await finalize(m.id, "released", null);

  const reported = open.filter((m) => m.status === "active" && m.endReason === "done");
  const idle = await childStates(reported);
  const mark = async (members: Member[], reason: TeamEndReason) => {
    if (!members.length) return;
    await db.transaction(async (tx) => {
      await tx.select().from(agentTeams).where(eq(agentTeams.id, teamId)).for("update");
      const all = await tx
        .select()
        .from(agentTeamMembers)
        .where(eq(agentTeamMembers.teamId, teamId));
      for (const m of members) {
        // Whoever finished leaves its own team running; anyone cut short doesn't.
        const chosen =
          reason === "done" ? all.filter((x) => x.id === m.id) : withDescendants(all, m.id);
        await markStopping(
          tx,
          chosen.filter((x) => isOpen(x) && x.status !== "stopping"),
          reason,
        );
      }
    });
  };
  await mark(
    reported.filter((m) => !idle.get(m.id)?.busy || !m.endingUntil || m.endingUntil <= now),
    "done",
  );
  const cut = open.filter((m) => m.status !== "stopping" && m.lifetime !== "kept" && !m.endReason);
  await mark(
    cut.filter((m) => m.expiresAt <= now),
    "expired",
  );
  if (over)
    await mark(
      cut.filter((m) => m.lifetime === "persistent" && m.expiresAt > now),
      "root_ended",
    );
  await endAll(
    await db
      .select()
      .from(agentTeamMembers)
      .where(
        and(
          eq(agentTeamMembers.teamId, teamId),
          openMember,
          eq(agentTeamMembers.status, "stopping"),
        ),
      ),
  );
  const { deliverReports } = await import("./agent-team-delivery.js");
  await deliverReports(teamId);
}

/** Teams with anything left to do: a member still open, or a report not handed over. */
export async function sweepTeams(): Promise<number> {
  const rows = await db.execute<{ id: string }>(sql`
    SELECT t.id FROM agent_teams t
    WHERE EXISTS (SELECT 1 FROM agent_team_members m WHERE m.team_id = t.id AND m.ended_at IS NULL)
       OR EXISTS (SELECT 1 FROM agent_team_reports r WHERE r.team_id = t.id AND r.delivered_at IS NULL)
    ORDER BY t.created_at LIMIT ${parseIntEnv("OPTIO_TEAM_SWEEP_BATCH", 500)}`);
  for (const { id } of rows)
    await sweepTeam(id).catch((err) => logger.warn({ err, teamId: id }, "Agent team sweep failed"));
  return rows.length;
}
