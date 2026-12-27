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
 * - Creating is only half of it. Whatever makes work run (a trigger, a
 *   schedule, a retry, a resume, a person's click) passes `admitRun` in the
 *   transaction that writes the run, and `teamHold` before the run starts, so
 *   a limit or a Stop holds for runs no tool asked for. A run's credential is
 *   checked against its membership on every call (`standingOf`).
 * - Everything after that is idempotent: each step claims a row with a
 *   compare-and-swap, so any number of API instances may sweep at once.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, max, min, ne, or, sql } from "drizzle-orm";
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
import { transact, type Transact, type Tx } from "../db/transact.js";
import {
  agentTeamMembers,
  agentTeamReports,
  agentTeams,
  interactiveSessions,
  persistentAgentMessages,
  persistentAgentTurns,
  persistentAgents,
  sessionChatEvents,
  sessionChatTurns,
  workRuns,
} from "../db/schema.js";
import { logger } from "../logger.js";
import { errorMessage } from "../utils/log-errors.js";
import { ControllerError, TeamRefusal } from "./controller-access.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import { lockSessionText, textDeleted } from "./session-text-lock.js";
import { startedByPerson } from "./turn-origin.js";
import { childStates, endChild, runEnded, type ChildState } from "./agent-team-children.js";
import {
  cancelMarks,
  cancelsLifted,
  editAsPerson,
  personTookOver,
  runAsPerson,
} from "./agent-team-person.js";

export type Team = typeof agentTeams.$inferSelect;
export type Member = typeof agentTeamMembers.$inferSelect;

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
/** Holds from here clear by this prefix, like a budget's (usage-budget-service.ts). */
const TEAM_HOLD_PREFIX = "Agent team:";
/** Kinds that start runs by themselves; each run is recorded as well. */
const DEFINITIONS: TeamChildKind[] = ["standalone", "repo-blueprint", "local-blueprint"];
/** Goes on by itself: a definition, or a review with a schedule (its runs name the review instead). */
export const goesOn = (m: Pick<Member, "childKind" | "runId">) =>
  !m.runId && (DEFINITIONS.includes(m.childKind) || m.childKind === "pr-review");
/**
 * Out of its team for good and a person's own work again: let go with a
 * person's approval, taken over by a person after it ended, or theirs all
 * along and back as it was.
 */
const independent = (m: Member) => !!m.endedAt && !!m.approvedAt;

// ── Who is asking ───────────────────────────────────────────────────────────

/** The conversation, agent or run behind a controller call, as the server authenticated it. */
export interface TeamCaller {
  kind: "session" | "agent" | "run";
  id: string;
  /** Its own membership, when an agent started it too. */
  member: Member | null;
  /** A session turn that a person started. */
  byPerson: boolean;
  /**
   * When somebody last asked for work: when the person sent the latest message
   * a turn has taken up, or what woke an agent arrived. Not when that turn
   * began: a message can wait in the queue through a Stop.
   */
  askedAt: Date;
  /** What a person (or, for a run, its prompt) asked for, word for word. */
  request: string;
}

/**
 * The membership of a conversation, agent or run; a run also belongs to its
 * definition's. Null for work that has become a person's own again, unless
 * `past` asks for the record anyway.
 */
export async function memberFor(
  ids: (string | null | undefined)[],
  { past = false } = {},
): Promise<Member | null> {
  const wanted = ids.filter((id): id is string => !!id);
  if (!wanted.length) return null;
  const found = closest(await recordsOf(wanted), wanted);
  return found && (past || !independent(found)) ? found : null;
}

/**
 * Whether this work, run or review is a person's: no agent team has a record
 * of making it, or a person has saved, enabled, edited or approved it since.
 */
export async function isAPersons(id: string): Promise<boolean> {
  return persons(await recordsOf([id]));
}

const persons = (rows: Member[]) => {
  // Asking for another run of a review leaves records of it too, so the first one says who made it.
  const [first] = [...rows].sort((a, b) => +a.createdAt - +b.createdAt);
  return (
    !first ||
    first.takenOn ||
    rows.some((m) => m.approvedAt || m.personEditedAt || m.personEdits.length)
  );
};

const recordsOf = (ids: string[]) => db.select().from(agentTeamMembers).where(namedBy(ids));
const namedBy = (ids: string[]) =>
  or(inArray(agentTeamMembers.childId, ids), inArray(agentTeamMembers.runId, ids));

/**
 * Checked again in the transaction that writes an agent's change. It holds the
 * work's records, which a person's save marks before it writes
 * (`editAsPerson`): either the agent's change is refused, or the person's save
 * waits for it and lands on top.
 */
async function requireUntouched(tx: Tx, id: string): Promise<void> {
  if (
    persons(
      await tx
        .select()
        .from(agentTeamMembers)
        .where(namedBy([id]))
        .for("update"),
    )
  )
    throw new ControllerError(
      409,
      "A person changed this at the same time, so your change wasn't made. Look at it again.",
    );
}

/** For an agent's change to what its team made. */
export const unlessTouched =
  (id: string): Transact =>
  (write) =>
    transact(async (tx) => {
      await requireUntouched(tx, id);
      return write(tx);
    });

/** The record of the first id that has one, the work's own before one run's, the newest before older ones. */
function closest(rows: Member[], ids: string[]): Member | undefined {
  const rank = (m: Member) =>
    Math.min(
      ...[m.childId, m.runId].map((id, i) =>
        id && ids.includes(id) ? ids.indexOf(id) * 2 + i : 99,
      ),
    );
  return [...rows].sort((a, b) => rank(a) - rank(b) || +b.createdAt - +a.createdAt)[0];
}

/**
 * The membership a run answers to: its own, or that of the work that starts
 * it by itself. A review's other runs are not that. They only count when the
 * review was an agent's in the first place and its part was ended, so nothing
 * runs it again until a person does.
 */
async function memberBehind(ids: (string | null | undefined)[]): Promise<Member | null> {
  const wanted = ids.filter((id): id is string => !!id);
  if (!wanted.length) return null;
  const rows = await recordsOf(wanted);
  const others = rows
    .filter((m) => m.childKind === "pr-review" && !wanted.includes(m.childId))
    .sort((a, b) => +a.createdAt - +b.createdAt);
  const own = closest(
    rows.filter((m) => !others.includes(m)),
    wanted,
  );
  if (own) return independent(own) ? null : own;
  const last = others.at(-1);
  if (!last || !["stopping", "stopped", "expired"].includes(last.status) || independent(last))
    return null;
  // Only a review an agent made, not one it asked for another run of.
  return others[0].takenOn ? null : last;
}

type GrantKind = "work-run" | "turn" | "session-turn";

/** The membership behind a controller grant's run. */
async function memberForGrant(kind: GrantKind, id: string): Promise<Member | null> {
  if (kind === "turn") {
    const [turn] = await db
      .select({ agentId: persistentAgentTurns.agentId })
      .from(persistentAgentTurns)
      .where(eq(persistentAgentTurns.id, id));
    return memberFor([turn?.agentId]);
  }
  if (kind === "session-turn") {
    const [turn] = await db
      .select({ sessionId: sessionChatTurns.sessionId })
      .from(sessionChatTurns)
      .where(eq(sessionChatTurns.id, id));
    return memberFor([turn?.sessionId]);
  }
  const [run] = await db
    .select({ workId: workRuns.workId, parentTaskId: workRuns.parentTaskId })
    .from(workRuns)
    .where(eq(workRuns.id, id));
  return memberFor([id, run?.workId, run?.parentTaskId]);
}

/** The same, if it is still open. */
export async function openMemberForRun(kind: GrantKind, id: string): Promise<Member | null> {
  const member = await memberForGrant(kind, id);
  return member && isOpen(member) ? member : null;
}

/**
 * What a run's credential is good for, looked up on every call:
 * - `none`: no agent started it, so its own access applies.
 * - `active`: a working member.
 * - `finishing`: being ended, or past its time. It can say its last word.
 * - `released`: left its team without a person's approval. It may look, not act.
 * - `over`: its part has ended.
 */
export async function standingOf(
  kind: GrantKind,
  id: string,
): Promise<{
  standing: "none" | "active" | "finishing" | "released" | "over";
  member: Member | null;
}> {
  const member = await memberForGrant(kind, id);
  if (!member) return { standing: "none", member };
  if (!isOpen(member))
    return { standing: member.status === "released" ? "released" : "over", member };
  return { standing: refusalOf(member) ? "finishing" : "active", member };
}

/** Why an open member may run nothing more, whoever asks. */
function refusalOf(m: Member): string | null {
  if (m.endReason === "done") return "it reported that it is done";
  // A Stop marks every open member in one transaction, so its own row says it.
  if (m.status === "stopping" || m.endReason) return "it was stopped";
  if (m.expiresAt <= new Date()) return "its time ran out";
  return null;
}

export async function callerOf(p: ControllerPrincipal): Promise<TeamCaller | null> {
  const run = p.run;
  if (!run) return null;
  if (run.sessionId) {
    const [[turn], [asked]] = await Promise.all([
      db.select().from(sessionChatTurns).where(eq(sessionChatTurns.id, run.id)),
      db
        .select({ at: max(sessionChatTurns.sentAt) })
        .from(sessionChatTurns)
        .where(
          and(
            eq(sessionChatTurns.sessionId, run.sessionId),
            eq(sessionChatTurns.origin, "person"),
            ne(sessionChatTurns.state, "queued"),
          ),
        ),
    ]);
    return {
      kind: "session",
      id: run.sessionId,
      member: await memberFor([run.sessionId]),
      byPerson: startedByPerson(turn?.origin),
      askedAt: asked?.at ?? new Date(0),
      request: await sessionRequest(run.sessionId),
    };
  }
  if (run.agentId) {
    const [[agent], [asked], [first]] = await Promise.all([
      db.select().from(persistentAgents).where(eq(persistentAgents.id, run.agentId)),
      db
        .select({ at: max(persistentAgentMessages.receivedAt) })
        .from(persistentAgentMessages)
        .where(
          and(
            eq(persistentAgentMessages.agentId, run.agentId),
            // Its team's reports arrive as an agent's message: nobody asked.
            ne(persistentAgentMessages.senderType, "agent"),
            isNotNull(persistentAgentMessages.turnId),
          ),
        ),
      // Its first turn runs on its own prompt, without a message.
      db
        .select({ at: min(persistentAgentTurns.createdAt) })
        .from(persistentAgentTurns)
        .where(eq(persistentAgentTurns.agentId, run.agentId)),
    ]);
    return {
      kind: "agent",
      id: run.agentId,
      member: await memberFor([run.agentId]),
      byPerson: false,
      askedAt: asked?.at ?? first?.at ?? new Date(0),
      request: (agent?.initialPrompt ?? "").slice(0, REQUEST_MAX_CHARS),
    };
  }
  const [row] = await db.select().from(workRuns).where(eq(workRuns.id, run.id));
  return {
    kind: "run",
    id: run.id,
    member: await memberFor([run.id, row?.workId, row?.parentTaskId]),
    byPerson: false,
    // Trying it again isn't asking again, unless a person does (`runAsPerson`).
    askedAt: row?.createdAt ?? new Date(0),
    request: (row?.prompt ?? "").slice(0, REQUEST_MAX_CHARS),
  };
}

/**
 * Whether this team is the caller's: it leads it or is in it, or another run of
 * the same Job or scheduled Task leads it. Each run leads a team of its own, so
 * a run may look after what an earlier one made.
 */
export async function isCallersTeam(
  caller: TeamCaller,
  team: Pick<Team, "id" | "rootId" | "rootKind">,
  tx: Pick<Tx, "select"> = db,
): Promise<boolean> {
  if (caller.member) return team.id === caller.member.teamId;
  if (team.rootId === caller.id) return true;
  if (caller.kind !== "run" || team.rootKind !== "run") return false;
  const runs = await tx
    .select({ workId: workRuns.workId })
    .from(workRuns)
    .where(inArray(workRuns.id, [caller.id, team.rootId]));
  return runs.length === 2 && !!runs[0].workId && runs[0].workId === runs[1].workId;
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
        // Copied from a machine's transcript (session-move-service.ts): who wrote it there isn't known.
        sql`${sessionChatEvents.metadata}->>'movedFrom' IS DISTINCT FROM 'true'`,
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

/** Usage a member's work caused while it belonged to the team. */
export const memberUsage = sql`(l.work_id = m.child_id OR l.source_id = m.child_id OR l.source_id = m.run_id)
  AND l.occurred_at >= m.created_at
  AND l.occurred_at <= COALESCE(
    CASE WHEN m.status = 'released' THEN m.ended_at WHEN m.ended_at IS NOT NULL THEN m.approved_at END,
    'infinity')`;

/** No person started it, so nobody would raise a total it had reached. */
const rolling = (team: Pick<Team, "rootKind">) => team.rootKind !== "session";

/**
 * What counts towards a team's limit, from the usage ledger: its members'
 * work (and the runs it started), plus the coordinator's own turns that its
 * members' reports started, and an agent's own turns since it put itself on a
 * schedule. For a team a person's conversation leads that is
 * everything so far; for one led by an agent or a run on its own, the last
 * 24 hours, so a long-lived dispatcher slows down instead of stopping for good.
 */
export async function teamSpend(teamId: string, tx: Pick<Tx, "execute"> = db): Promise<TeamSpend> {
  const [row] = await tx.execute<{ usd: string | null; unpriced: string }>(sql`
    SELECT SUM(l.cost_usd) AS usd, COUNT(*) FILTER (WHERE l.cost_usd IS NULL) AS unpriced
    FROM usage_ledger l
    WHERE l.id IN (
      SELECT l.id FROM agent_team_members m JOIN usage_ledger l ON ${memberUsage}
        WHERE m.team_id = ${teamId}::uuid
      UNION
      SELECT l.id FROM agent_teams t
        JOIN session_chat_turns c ON c.session_id = t.root_id AND c.origin = 'team' AND c.started_at >= t.created_at
        JOIN usage_ledger l ON l.source_id = c.id
        WHERE t.id = ${teamId}::uuid
      UNION
      SELECT l.id FROM agent_teams t
        JOIN persistent_agents a ON a.id = t.root_id
        JOIN usage_ledger l ON l.work_id = a.id AND l.occurred_at >= a.self_scheduled_at
        WHERE t.id = ${teamId}::uuid
    ) AND ((SELECT root_kind FROM agent_teams WHERE id = ${teamId}::uuid) = 'session'
      OR l.occurred_at > now() - interval '24 hours')`);
  return { usd: Number(row?.usd ?? 0), unpriced: Number(row?.unpriced ?? 0) };
}

export const spendText = (s: TeamSpend) =>
  `$${s.usd.toFixed(2)}${s.unpriced ? ` at least; ${s.unpriced} usage record${s.unpriced === 1 ? " has" : "s have"} no known price` : ""}`;

const overLimit = (team: Team, spend: TeamSpend, limits: TeamLimitSettings) =>
  spend.usd >= limits.teamMaxSpendUsd
    ? `agent team has spent ${spendText(spend)} of its $${limits.teamMaxSpendUsd} limit${rolling(team) ? " for 24 hours" : ""}.`
    : null;

/** Open members that take a place. A definition with runs under way is counted by its runs. */
export async function working(tx: Pick<Tx, "execute">, teamId: string): Promise<number> {
  const [row] = await tx.execute<{ n: number }>(sql`
    SELECT COUNT(*)::int AS n FROM agent_team_members m
    WHERE m.team_id = ${teamId}::uuid AND m.ended_at IS NULL
      AND NOT (m.child_kind IN ('standalone', 'repo-blueprint', 'local-blueprint', 'pr-review') AND m.run_id IS NULL
        AND EXISTS (SELECT 1 FROM agent_team_members r
          WHERE r.parent_member_id = m.id AND r.child_kind IN ('run', 'pr-review') AND r.ended_at IS NULL))`);
  return row.n;
}
const fullTeam = (active: number, count: number, limit: number) =>
  `This team has ${active} of ${limit} members working, so ${count} more can't start. Stop or wait for some, or ask a workspace admin to raise the limit.`;

async function lockedTeam(tx: Tx, teamId: string): Promise<Team> {
  const [team] = await tx.select().from(agentTeams).where(eq(agentTeams.id, teamId)).for("update");
  return team;
}
/**
 * Whether the person deleted the chat text of the conversation at the top
 * (session-text-service.ts). The team keeps no text from then on, not even of
 * a member that is started again. Ask with the team's row locked: deleting
 * takes that lock too.
 */
async function keepsNoText(tx: Tx, team: Pick<Team, "rootKind" | "rootId">): Promise<boolean> {
  if (team.rootKind !== "session") return false;
  const [root] = await tx
    .select({ deleted: textDeleted() })
    .from(interactiveSessions)
    .where(eq(interactiveSessions.id, team.rootId));
  return !!root?.deleted;
}
const TEAM_TEXT_DELETED =
  "The conversation at the top of this team has ended and its text was deleted, so nothing new can start in it.";
const reload = async (tx: Tx, id: string): Promise<Member> =>
  (await tx.select().from(agentTeamMembers).where(eq(agentTeamMembers.id, id)))[0];

// ── Runs ────────────────────────────────────────────────────────────────────

/**
 * The check every run passes as it is created, whatever started it. Null when
 * no agent's team has anything to do with it. Otherwise call the result inside
 * the transaction that writes the run: it takes the team's lock, checks that
 * the member still counts, its time, the team's spend and its places, and
 * records a run that a definition of the team started as a member of its own.
 */
export async function admitRun(run: {
  id: string;
  workId?: string | null;
}): Promise<((tx: Tx) => Promise<void>) | null> {
  const found = await memberBehind([run.id, run.workId]);
  if (!found) return null;
  const [owner] = await db.select().from(agentTeams).where(eq(agentTeams.id, found.teamId));
  // Read first: a query of its own inside the transaction could wait on the pool forever.
  const limits = await teamLimits(owner.workspaceId);
  const led = `(agent team led by "${await leadName(owner)}")`;
  return async (tx) => {
    const team = await lockedTeam(tx, found.teamId);
    const m = await reload(tx, found.id);
    if (!m || independent(m) || m.status === "released") return;
    const why = isOpen(m) ? refusalOf(m) : "its part in the team has ended";
    if (why)
      throw new TeamRefusal(
        `${m.name} can't run: ${why} ${led}. A person can take it over in Optio by switching it on or running it again.`,
      );
    const spent = overLimit(team, await teamSpend(team.id, tx), limits);
    if (spent) throw new TeamRefusal(`This ${spent} Nothing new can start ${led}.`);
    if (m.childId === run.id || m.runId === run.id) return;
    await tx.insert(agentTeamMembers).values({
      teamId: team.id,
      parentMemberId: m.id,
      parentKind: m.parentKind,
      parentId: m.parentId,
      ...(m.childKind === "pr-review"
        ? { childKind: m.childKind, runId: run.workId }
        : { childKind: "run" as const }),
      childId: run.id,
      name: m.name,
      role: m.role,
      goal: m.goal,
      acceptance: m.acceptance,
      runtime: m.runtime,
      depth: m.depth,
      // What the person keeps isn't cut short when the team ends, and neither are its runs.
      lifetime: m.lifetime === "kept" && m.approvedAt ? "kept" : "finite",
      approvedAt: m.approvedAt,
      status: "active",
      startedAt: new Date(),
      expiresAt: m.expiresAt,
    });
    const active = await working(tx, team.id);
    if (active > limits.teamMaxMembers)
      throw new TeamRefusal(`${fullTeam(active - 1, 1, limits.teamMaxMembers)} ${led}`);
  };
}

/** The conversation, agent or run at the top, by name. */
async function leadName(team: Team): Promise<string> {
  const table = { session: interactiveSessions, agent: persistentAgents, run: workRuns } as const;
  const [row] =
    team.rootKind === "agent"
      ? await db
          .select({ name: table.agent.name })
          .from(table.agent)
          .where(eq(table.agent.id, team.rootId))
      : await db
          .select({ name: table[team.rootKind].title })
          .from(table[team.rootKind])
          .where(eq(table[team.rootKind].id, team.rootId));
  return row?.name ?? "an agent that is gone";
}

/**
 * Why a run or turn that is about to start has to wait; asked by every worker
 * before it claims one. A member that had finished and is started again (its
 * pull request needs work) goes back into the team here, if there is room.
 */
export async function teamHold(ids: (string | null | undefined)[]): Promise<string | null> {
  const found = await memberBehind(ids);
  if (!found || found.status === "released") return null;
  const [owner] = await db.select().from(agentTeams).where(eq(agentTeams.id, found.teamId));
  const limits = await teamLimits(owner.workspaceId);
  return db.transaction(async (tx) => {
    const team = await lockedTeam(tx, found.teamId);
    const m = await reload(tx, found.id);
    if (!m || independent(m)) return null;
    const again = !isOpen(m);
    const why = !again
      ? refusalOf(m)
      : m.status === "stopped"
        ? "it was stopped"
        : m.status === "expired" || m.expiresAt <= new Date()
          ? "its time ran out"
          : null;
    if (why)
      return `${TEAM_HOLD_PREFIX} an agent started this work and ${why}. A person can take it over by running it again.`;
    const spent = overLimit(team, await teamSpend(team.id, tx), limits);
    if (spent)
      return `Usage budget reached: this ${spent} A workspace admin can raise it in Settings.`;
    if (!again) return null;
    const active = await working(tx, team.id);
    if (active + 1 > limits.teamMaxMembers)
      return `${TEAM_HOLD_PREFIX} all ${limits.teamMaxMembers} places are taken. It starts when one is free.`;
    await tx
      .update(agentTeamMembers)
      .set({ status: "active", endReason: null, endedAt: null, endingUntil: null, result: null })
      .where(eq(agentTeamMembers.id, m.id));
    return null;
  });
}

/**
 * The same for an agent whose schedule or trigger an agent set, itself or
 * another: until a person saves when it wakes, its own turns are held to the
 * rolling limit, whether or not it is still in a team or leads one.
 */
export async function ownScheduleHold(agentId: string): Promise<string | null> {
  const [agent] = await db
    .select({ since: persistentAgents.selfScheduledAt, workspaceId: persistentAgents.workspaceId })
    .from(persistentAgents)
    .where(eq(persistentAgents.id, agentId));
  if (!agent?.since) return null;
  const [team] = await db
    .select()
    .from(agentTeams)
    .where(and(eq(agentTeams.rootId, agentId), isNull(agentTeams.closedAt)));
  const spend = team ? await teamSpend(team.id) : await ownSpend(agentId);
  const { teamMaxSpendUsd: limit } = await teamLimits(agent.workspaceId);
  return spend.usd >= limit
    ? `Usage budget reached: an agent set when this one wakes, and it has spent ${spendText(spend)} of its $${limit} limit for 24 hours. It goes on when there is room again, or when a person saves its schedule.`
    : null;
}

/** An agent's own turns in the last 24 hours, since an agent set when it wakes. */
async function ownSpend(agentId: string): Promise<TeamSpend> {
  const [row] = await db.execute<{ usd: string | null; unpriced: string }>(sql`
    SELECT SUM(l.cost_usd) AS usd, COUNT(*) FILTER (WHERE l.cost_usd IS NULL) AS unpriced
    FROM usage_ledger l JOIN persistent_agents a ON a.id = l.work_id
    WHERE a.id = ${agentId}::uuid
      AND l.occurred_at >= GREATEST(a.self_scheduled_at, now() - interval '24 hours')`);
  return { usd: Number(row?.usd ?? 0), unpriced: Number(row?.unpriced ?? 0) };
}

/**
 * An agent sets when it, or another agent its team made, wakes. That stays
 * noted when the agent leaves its team, for `ownScheduleHold`.
 */
export async function scheduleAgent<T>(
  p: ControllerPrincipal,
  agentId: string,
  make: (transact: Transact) => Promise<T>,
): Promise<T> {
  const itself = p.run?.agentId === agentId;
  const caller = (await callerOf(p))!;
  if (!caller.member) await checkAdmission(p, caller, 0);
  const within = itself ? transact : unlessTouched(agentId);
  return make((write) =>
    within(async (tx) => {
      await tx
        .update(persistentAgents)
        .set({ selfScheduledAt: sql`COALESCE(${persistentAgents.selfScheduledAt}, now())` })
        .where(eq(persistentAgents.id, agentId));
      return write(tx);
    }),
  );
}

/** The same for a turn of a conversation. Its person writing to one that has ended takes it over. */
export async function sessionTeamHold(sessionId: string, origin: string): Promise<string | null> {
  if (startedByPerson(origin)) await personTookOver([sessionId]);
  return teamHold([sessionId]);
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
  /** A person approved it as something that goes on by itself. */
  approved?: boolean;
  /** A run of a person's own work: it goes back to them when its part here ends. */
  theirs?: boolean;
  /** Work that exists already, and is started again. */
  again?: string;
  /** Creates the work under the ids the record already names. */
  create: (ids: {
    id: string;
    runId: string;
    memberId: string;
  }) => Promise<{ id?: string; runId?: string | null; theirs?: boolean; result: unknown }>;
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
    const team = await lockedTeam(tx, caller.member.teamId);
    if (await keepsNoText(tx, team)) throw new ControllerError(409, TEAM_TEXT_DELETED);
    return team;
  }
  // Before the team's row, the order deleting takes them in.
  if (caller.kind === "session" && (await lockSessionText(tx, caller.id)))
    throw new ControllerError(409, TEAM_TEXT_DELETED);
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
  // A stopped team is the one to answer to until somebody asks for more.
  if (!renew || stoppedFor(team, caller)) return team;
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

const NEEDS_LEAD =
  "Starting agents needs the person's approval, which only the conversation at the top of the team can ask for. Ask your coordinator with optio_report.";

const stoppedFor = (team: Team, caller: TeamCaller) =>
  !!team.stopRequestedAt && caller.askedAt <= team.stopRequestedAt;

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
  if (!caller.member && stoppedFor(team, caller))
    throw new ControllerError(
      409,
      "This team was stopped. Nothing new starts until the person asks again.",
    );
  let parent: Member | null = null;
  if (caller.member) {
    [parent] = await tx
      .select()
      .from(agentTeamMembers)
      .where(eq(agentTeamMembers.id, caller.member.id));
    if (!parent || parent.endedAt || refusalOf(parent))
      throw new ControllerError(
        409,
        "You have finished, been stopped or run out of time, so you can't start more work.",
      );
    if (confirms) throw new ControllerError(403, NEEDS_LEAD);
  }
  const depth = (parent?.depth ?? 0) + 1;
  if (depth > limits.teamMaxDepth)
    throw new ControllerError(
      409,
      `This team may be ${limits.teamMaxDepth} level${limits.teamMaxDepth === 1 ? "" : "s"} deep, so you can't start agents of your own. Ask your coordinator.`,
    );
  const active = await working(tx, team.id);
  if (count && active + count > limits.teamMaxMembers)
    throw new ControllerError(409, fullTeam(active, count, limits.teamMaxMembers));
  const spend = await teamSpend(team.id, tx);
  const spent = overLimit(team, spend, limits);
  if (spent) throw new ControllerError(409, `This ${spent} Nothing new can start.`);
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
  await refuseStopped(caller, ...wanted.flatMap((w) => w.again ?? []));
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
            approvedAt: w.approved ? new Date() : null,
            takenOn: w.theirs ?? false,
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
    if (made.theirs)
      await db
        .update(agentTeamMembers)
        .set({ takenOn: true })
        .where(eq(agentTeamMembers.id, member.id));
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
    // Stopped while it was being created, before its run existed.
    const [stopping] = await db
      .update(agentTeamMembers)
      .set({ startedAt: new Date() })
      .where(and(eq(agentTeamMembers.id, member.id), eq(agentTeamMembers.status, "stopping")))
      .returning();
    if (stopping) {
      await endMember(member.id);
      return { ok: false, member: stopping, error };
    }
    const known = error instanceof ControllerError || (error as { status?: number })?.status;
    await finalize(
      member.id,
      "failed",
      `Couldn't be started: ${known ? errorMessage(error) : "an internal error"}`,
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

/** Work that exists already, about to be changed or run again by an agent. */
export interface ExistingWork {
  id: string;
  kind: TeamChildKind;
  name: string;
  goal: string;
  runtime?: string | null;
}

/** What a person started, or let go with their approval, isn't an agent team's. */
const teamsOwn = (m: Member | null) =>
  m && !independent(m) && (isOpen(m) || m.status !== "released") ? m : null;

const leadsOrIsIn = async (caller: TeamCaller, teamId: string): Promise<boolean> => {
  if (caller.member) return teamId === caller.member.teamId;
  const [team] = await db.select().from(agentTeams).where(eq(agentTeams.id, teamId));
  return team?.rootId === caller.id;
};

/**
 * Changes what saved work does by itself. A person's token, and a conversation
 * with work that isn't its agents', act as the person. Anyone else has been
 * let through by `mayChange`, so this is work a team made: the change is held
 * to the team's rules in the transaction that writes it, so neither a person's
 * save nor the team's end can be overtaken.
 * `approved`: a person approved exactly this on a card.
 */
export async function changeWork<T>(
  p: ControllerPrincipal,
  work: ExistingWork,
  approved: boolean,
  make: (transact: Transact) => Promise<T>,
): Promise<T> {
  const caller = await callerOf(p);
  if (!caller) return editAsPerson(work.id, true, () => make(transact));
  const forPerson = caller.kind === "session" && !caller.member;
  const found = await memberFor([work.id], { past: true });
  // A review's record of one run says nothing about what it does by itself.
  const m = teamsOwn(found && found.childKind === "pr-review" && !goesOn(found) ? null : found);
  if (forPerson && !m) return editAsPerson(work.id, approved, () => make(transact));
  const cant = () =>
    new ControllerError(409, `${work.name} can't be changed now: its part in the team has ended.`);
  if (!m || !isOpen(m)) await checkAdmission(p, caller, 0);
  else if (refusalOf(m)) throw cant();
  if (m && !isOpen(m) && stoppedSince(m, caller)) throw new ControllerError(409, STOPPED);
  const rules = await rulesFor(p, caller);
  if (rules.confirms) throw new ControllerError(403, NEEDS_LEAD);
  // Only what the person's conversation leads outlives the team.
  const lifetime: TeamMemberLifetime = forPerson ? "kept" : "scheduled";
  const approvedAt = approved ? new Date() : null;
  // What an earlier run of the same Job made comes under this run's limits.
  const moves = !!m && !forPerson && !(await leadsOrIsIn(caller, m.teamId));
  const checked: Transact = (write) =>
    transact(async (tx) => {
      const stays = m && isOpen(m) && !moves;
      const team = stays ? await lockedTeam(tx, m.teamId) : await lockTeam(tx, p, caller, !m);
      if (!forPerson) await requireUntouched(tx, work.id);
      if (m && isOpen(m)) {
        const [now] = await tx
          .select()
          .from(agentTeamMembers)
          .where(eq(agentTeamMembers.id, m.id))
          .for("update");
        if (!isOpen(now) || refusalOf(now)) throw cant();
        const converts = now.lifetime === "finite" && DEFINITIONS.includes(now.childKind);
        if (stays && (converts || approved))
          await tx
            .update(agentTeamMembers)
            .set({ lifetime, approvedAt, ...(converts ? { runId: null } : {}) })
            .where(eq(agentTeamMembers.id, m.id));
        // Its first run becomes one of many, each with a record of its own.
        if (converts && now.runId)
          await tx.insert(agentTeamMembers).values({
            ...now,
            id: randomUUID(),
            parentMemberId: now.id,
            childKind: "run",
            childId: now.runId,
            runId: null,
          });
      }
      if (!stays) {
        // Changing it takes no place; its runs do.
        await admit(tx, caller, team, 0, rules);
        await record(tx, caller, team, work, m, rules, { lifetime, approvedAt, runId: null });
      }
      return write(tx);
    });
  return forPerson ? editAsPerson(work.id, false, () => make(checked)) : make(checked);
}

/**
 * Runs something again as it is, for whoever asked. An agent's run of it counts
 * for the agent's team, and needs the same room there as a new member.
 */
export async function runAgain<T>(
  p: ControllerPrincipal,
  work: ExistingWork,
  make: () => Promise<T>,
): Promise<T> {
  const caller = await callerOf(p);
  if (!caller) return runAsPerson([work.id], make);
  // Looked at before it is refused, so a Cancel that lands from here on stands.
  const cancels = await cancelMarks([work.id]);
  const forPerson = caller.kind === "session" && !caller.member;
  const m = await memberFor([work.id], { past: true });
  const mine = teamsOwn(m);
  if (mine && isOpen(mine)) {
    const why = refusalOf(mine);
    if (why) throw new ControllerError(409, `${mine.name} can't be run again now: ${why}.`);
    await refuseCancelled(caller, [work.id]);
    const again = await make();
    await cancelsLifted(cancels);
    // What it said of the last try isn't this one's.
    await db
      .update(agentTeamMembers)
      .set({ result: null })
      .where(and(eq(agentTeamMembers.id, mine.id), openMember));
    return again;
  }
  await checkAdmission(p, caller, 0);
  await refuseStopped(caller, work.id);
  const rules = await rulesFor(p, caller);
  const taken = await db.transaction(async (tx) => {
    const team = await lockTeam(tx, p, caller, !mine);
    if (mine && !forPerson && mine.teamId !== team.id) {
      const [theirs] = await tx.select().from(agentTeams).where(eq(agentTeams.id, mine.teamId));
      if (!(await isCallersTeam(caller, theirs, tx)))
        throw new ControllerError(
          403,
          "Another agent team started this. Only a person, or that team, can run it again.",
        );
    }
    await admit(tx, caller, team, 1, rules);
    return record(tx, caller, team, work, m, rules, {
      lifetime: "finite",
      takenOn: !mine,
      approvedAt: null,
    });
  });
  const made = await make().catch(async (err) => {
    // Nothing ran, so its last ending stands.
    const was = m?.endedAt ? (m.status as EndStatus) : "failed";
    await finalize(taken, was, m?.result ?? null, { report: false });
    throw err;
  });
  await cancelsLifted(cancels);
  return made;
}

const STOPPED = "A person stopped this. It can't run again until they ask for it.";
const stoppedSince = (m: Member, caller: TeamCaller) =>
  m.stoppedByPerson && !!m.endedAt && caller.askedAt <= m.endedAt;

/**
 * What a person stopped, or a run of it, isn't started again by an agent until
 * a person asks. Only whoever led it can have been asked since: a later run of
 * the same Job began by itself, and another agent wasn't told of the Stop.
 */
async function refuseStopped(caller: TeamCaller, ...ids: string[]): Promise<void> {
  if (!ids.length) return;
  await refuseCancelled(caller, ids);
  const runs = await db
    .select({ workId: workRuns.workId })
    .from(workRuns)
    .where(inArray(workRuns.id, ids));
  const forPerson = caller.kind === "session" && !caller.member;
  for (const m of await recordsOf([...ids, ...runs.flatMap((r) => r.workId ?? [])])) {
    if (!m.stoppedByPerson) continue;
    if (stoppedSince(m, caller) || (!forPerson && !(await leadsOrIsIn(caller, m.teamId))))
      throw new ControllerError(409, STOPPED);
  }
}

/**
 * The same for a run a person cancelled, whether or not it was ever in a team,
 * and for what a team made when that was its latest run. A person's own Job
 * stays theirs to have run: cancelling a run of it doesn't switch it off.
 */
async function refuseCancelled(caller: TeamCaller, ids: string[]): Promise<void> {
  const looked = [...ids];
  for (const id of ids) {
    const [latest] = await db
      .select({ id: workRuns.id })
      .from(workRuns)
      .where(eq(workRuns.workId, id))
      .orderBy(desc(workRuns.createdAt))
      .limit(1);
    if (latest && teamsOwn(await memberFor([id], { past: true }))) looked.push(latest.id);
  }
  const runs = await db
    .select({ at: workRuns.stoppedByPersonAt })
    .from(workRuns)
    .where(
      and(
        inArray(workRuns.id, looked),
        isNotNull(workRuns.stoppedByPersonAt),
        inArray(workRuns.state, ["cancelled", "failed"]),
      ),
    );
  if (!runs.length) return;
  let told = caller.kind === "session" && !caller.member;
  for (const m of await recordsOf(ids)) told ||= await leadsOrIsIn(caller, m.teamId);
  if (!told || runs.some((r) => caller.askedAt <= r.at!)) throw new ControllerError(409, STOPPED);
}

/** Records work that exists already under the caller, whose own it now answers to. */
async function record(
  tx: Tx,
  caller: TeamCaller,
  team: Team,
  work: ExistingWork,
  past: Member | null,
  { limits }: Rules,
  as: Partial<Member> & Pick<Member, "lifetime">,
): Promise<string> {
  const parent = caller.member;
  const until = new Date(Date.now() + limits.teamDefaultExpiryHours * 3_600_000);
  const values = {
    teamId: team.id,
    parentMemberId: parent?.id ?? null,
    parentKind: caller.kind,
    parentId: caller.id,
    depth: (parent?.depth ?? 0) + 1,
    status: "active" as const,
    endReason: null,
    endedAt: null,
    endingUntil: null,
    stoppedByPerson: false,
    // Its last part's words aren't this one's.
    result: null,
    lastNotice: null,
    startedAt: new Date(),
    // Nobody outlives whoever started them.
    expiresAt: parent && parent.expiresAt < until ? parent.expiresAt : until,
    ...as,
  };
  const taken = () =>
    new ControllerError(409, `${work.name} is being changed by somebody else. Look at it again.`);
  if (past) {
    // Somebody may have run it again, or stopped it, since it was looked at.
    const [now] = await tx
      .select()
      .from(agentTeamMembers)
      .where(eq(agentTeamMembers.id, past.id))
      .for("update");
    if (now?.status !== past.status || +(now.approvedAt ?? 0) !== +(past.approvedAt ?? 0))
      throw taken();
    await tx
      .update(agentTeamMembers)
      .set({ ...values, ...(past.teamId === team.id ? {} : { createdAt: new Date() }) })
      .where(eq(agentTeamMembers.id, past.id));
    return past.id;
  }
  const [made] = await tx
    .insert(agentTeamMembers)
    .values({
      ...values,
      childKind: work.kind,
      childId: work.id,
      name: work.name.slice(0, 200),
      goal: work.goal.slice(0, REQUEST_MAX_CHARS),
      runtime: work.runtime ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: agentTeamMembers.id });
  if (!made) throw taken();
  return made.id;
}

/** Why work that came from a team can't be put on a schedule without a person, if it did. */
export async function scheduleNote(workId: string): Promise<string | null> {
  const m = await memberFor([workId]);
  if (!m || m.approvedAt) return null;
  return m.childKind === "persistent-agent"
    ? "This agent is part of an agent team. The schedule ends with it."
    : "This work came from an agent team. Once you approve, it recurs until somebody stops it, and what it spends after the team has ended is outside the team's limit.";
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
    const team = found && (await lockedTeam(tx, found.teamId));
    const [member] = await tx
      .select()
      .from(agentTeamMembers)
      .where(eq(agentTeamMembers.id, memberId));
    if (!member || member.endedAt || member.endReason === "done" || (await keepsNoText(tx, team)))
      throw new ControllerError(
        409,
        "Your part in this team has ended, so there is nobody to report to.",
      );
    if (member.endReason) {
      // Being ended: its last word goes out with the record of that.
      await tx
        .update(agentTeamMembers)
        .set({ result: clip(body) })
        .where(eq(agentTeamMembers.id, memberId));
      return { note: "You are being stopped. This was saved as your last report; finish now." };
    }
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
    const silent = await keepsNoText(tx, await lockedTeam(tx, found.teamId));
    const [member] = await tx
      .update(agentTeamMembers)
      .set({
        status,
        endedAt: new Date(),
        // Approval is for work that is let go, not for work that was ended.
        // What was a person's all along is theirs again, however it ends.
        approvedAt: sql`CASE WHEN ${agentTeamMembers.takenOn} THEN now()
          WHEN ${status === "released"} THEN ${agentTeamMembers.approvedAt} END`,
        ...(text && !silent ? { result: clip(text) } : {}),
      })
      .where(and(eq(agentTeamMembers.id, memberId), openMember))
      .returning();
    if (!member) return false;
    if (status !== "released" && opts.report !== false && !silent)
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
  const states = await readableStates(members);
  for (const m of members) {
    const s = states.get(m.id);
    if (s && m.status !== "stopping" && !m.endReason)
      await attempt(m.id, "settled", () => settleMember(m, s));
  }
}

/** One step of the sweep. What fails is tried again next time and holds up nothing else. */
async function attempt<T>(id: string, step: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch (err) {
    logger.warn({ err, id }, `Agent team sweep: not ${step}`);
    return undefined;
  }
}

/** Every member's state, without the ones that can't be read now. */
async function readableStates(members: Member[]): Promise<Map<string, ChildState>> {
  try {
    return await childStates(members);
  } catch {
    const read = new Map<string, ChildState>();
    for (const m of members) {
      const one = await attempt(m.id, "read", () => childStates([m]));
      if (one?.has(m.id)) read.set(m.id, one.get(m.id)!);
    }
    return read;
  }
}

async function settleMember(m: Member, s: ChildState): Promise<void> {
  if (s.missing) {
    if (m.status === "creating" && Date.now() - +m.createdAt < CREATE_TIMEOUT_MS) return;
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
    if (m.status === "creating" && Date.now() - +m.createdAt < CREATE_TIMEOUT_MS) return;
    await finalize(m.id, s.ended, outcome(m, s), { wakes: m.lifetime !== "kept" });
  } else if ((s.blockedOn ?? null) !== m.lastNotice) {
    await db.transaction(async (tx) => {
      if (await keepsNoText(tx, await lockedTeam(tx, m.teamId))) return;
      const [noted] = await tx
        .update(agentTeamMembers)
        .set({ lastNotice: s.blockedOn ?? null })
        .where(
          and(
            eq(agentTeamMembers.id, m.id),
            openMember,
            sql`${agentTeamMembers.lastNotice} IS NOT DISTINCT FROM ${m.lastNotice}`,
          ),
        )
        .returning();
      if (noted && s.blockedOn) await insertReport(tx, noted, "blocked", s.blockedOn, s.needsHelp);
    });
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
    // It finished first. An archived agent still has its pod, and maybe code in it, to look at.
    if (state.ended === "done" && claimed.childKind !== "persistent-agent")
      return finalize(claimed.id, "done", outcome(claimed, state));
    const { finished, note } = await endChild(claimed);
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
    // It may have said its last word while it was being ended.
    const [now] = await db
      .select({ result: agentTeamMembers.result })
      .from(agentTeamMembers)
      .where(eq(agentTeamMembers.id, claimed.id));
    const text = [why, now?.result, note].filter(Boolean).join("\n") || null;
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
        // Another run of the same Job may have taken it over since.
        eq(agentTeamMembers.teamId, members[0].teamId),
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
    const stopping = await markStopping(tx, chosen.filter(isOpen), "stopped");
    if (opts.byPerson && stopping.length)
      await tx
        .update(agentTeamMembers)
        .set({ stoppedByPerson: true })
        .where(
          inArray(
            agentTeamMembers.id,
            stopping.map((m) => m.id),
          ),
        );
    return stopping;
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
  // The same rule as a member's: a run with a retry coming, or following its PR, isn't over.
  return (await runEnded(team.rootId)) !== null;
}

/** What goes on by itself is only left behind with a person's approval. */
const mayBeLeft = (m: Member) =>
  !!m.approvedAt || !(goesOn(m) || m.childKind === "persistent-agent");

/**
 * A task the conversation started that works until its pull request merges
 * isn't cut short by the team's time: it goes on, within its repo's own cap on
 * resumes. A planned member was given its time on the card, so it needs to
 * have opened the pull request by then.
 */
const followsItsPr = (m: Member, s: ChildState | undefined) =>
  m.parentKind === "session" && !!s?.followsPr && (!m.acceptance || !!s.link);

/** One team's turn of the sweep. Any instance may do it, at the same time as any other. */
export async function sweepTeam(teamId: string): Promise<void> {
  const [team] = await db.select().from(agentTeams).where(eq(agentTeams.id, teamId));
  if (!team) return;
  await db.update(agentTeams).set({ sweptAt: new Date() }).where(eq(agentTeams.id, teamId));
  await settleTeam(teamId);
  const over = await attempt(teamId, "checked for its end", () => rootEnded(team));
  const open = await db
    .select()
    .from(agentTeamMembers)
    .where(and(eq(agentTeamMembers.teamId, teamId), openMember))
    .orderBy(asc(agentTeamMembers.createdAt));
  const now = new Date();
  const past = open.filter((m) => m.status === "active" && m.expiresAt <= now);
  const states = await readableStates(past);
  const left = new Set<string>();
  // Work the person asked for outlives the team; it just stops being part of it.
  for (const m of open) {
    if (m.status !== "active" || m.endReason) continue;
    const time = m.expiresAt <= now;
    if (time && m.parentKind === "session" && !states.has(m.id)) {
      // Whether it follows its pull request can't be read now. Nothing of it starts meanwhile.
      left.add(m.id);
      continue;
    }
    const goes =
      m.lifetime === "kept"
        ? (time || over) && mayBeLeft(m)
        : time && (m.takenOn || followsItsPr(m, states.get(m.id)));
    if (!goes) continue;
    // Not cut short for a release that failed.
    left.add(m.id);
    await attempt(m.id, "released", () => finalize(m.id, "released", null));
  }

  const reported = open.filter((m) => m.status === "active" && m.endReason === "done");
  const idle = await readableStates(reported);
  const mark = async (members: Member[], reason: TeamEndReason) => {
    if (!members.length) return;
    const markAll = () =>
      db.transaction(async (tx) => {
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
    await attempt(teamId, `marked as ${reason}`, markAll);
  };
  await mark(
    reported.filter((m) => !idle.get(m.id)?.busy || !m.endingUntil || m.endingUntil <= now),
    "done",
  );
  const cut = open.filter(
    (m) =>
      m.status !== "stopping" &&
      !m.endReason &&
      !left.has(m.id) &&
      (m.lifetime !== "kept" || !mayBeLeft(m)),
  );
  await mark(
    cut.filter((m) => m.expiresAt <= now),
    "expired",
  );
  if (over)
    await mark(
      cut.filter(
        (m) => m.expiresAt > now && (m.lifetime === "persistent" || m.lifetime === "kept"),
      ),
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

/**
 * Teams with anything left to do: a member still open, or a report worth a
 * turn that wasn't handed over. The one looked at longest ago goes first, so
 * ones that can only wait never keep others out.
 */
export async function sweepTeams(): Promise<number> {
  const rows = await db.execute<{ id: string }>(sql`
    SELECT t.id FROM agent_teams t
    WHERE EXISTS (SELECT 1 FROM agent_team_members m WHERE m.team_id = t.id AND m.ended_at IS NULL)
       OR EXISTS (SELECT 1 FROM agent_team_reports r WHERE r.team_id = t.id AND r.delivered_at IS NULL AND r.wakes)
    ORDER BY t.swept_at NULLS FIRST, t.created_at LIMIT ${parseIntEnv("OPTIO_TEAM_SWEEP_BATCH", 500)}`);
  for (const { id } of rows)
    await sweepTeam(id).catch((err) => logger.warn({ err, teamId: id }, "Agent team sweep failed"));
  return rows.length;
}
