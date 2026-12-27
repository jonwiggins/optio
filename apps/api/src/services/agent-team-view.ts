/** Agent teams as people and coordinators see them (docs/agent-teams.md). */
import { desc, eq, inArray, or, sql } from "drizzle-orm";
import type {
  AgentTeam,
  AgentTeamMember,
  TeamChildKind,
  TeamStarter,
  WorkStartedBy,
} from "@optio/shared";
import { db } from "../db/client.js";
import {
  agentTeamMembers,
  agentTeamReports,
  agentTeams,
  interactiveSessions,
  persistentAgents,
  workRuns,
} from "../db/schema.js";
import { childStates } from "./agent-team-children.js";
import { reportsHeld } from "./agent-team-delivery.js";
import {
  goesOn,
  isOpen,
  memberFor,
  memberUsage,
  teamLimits,
  teamSpend,
  working,
  type Member,
  type Team,
} from "./agent-teams.js";
import { canSee, canUse, type Actor } from "./ownership.js";

type Ref = { kind: TeamStarter["kind"]; id: string };

/** Names and pages of the conversations, agents and runs that started something. */
async function starters(refs: Ref[]): Promise<Map<string, TeamStarter>> {
  const ids = (kind: Ref["kind"]) => [
    ...new Set(refs.filter((r) => r.kind === kind).map((r) => r.id)),
  ];
  const [sessions, agents, runs] = await Promise.all([
    ids("session").length
      ? db
          .select({
            id: interactiveSessions.id,
            title: interactiveSessions.title,
            assistant: interactiveSessions.assistant,
          })
          .from(interactiveSessions)
          .where(inArray(interactiveSessions.id, ids("session")))
      : [],
    ids("agent").length
      ? db
          .select({ id: persistentAgents.id, name: persistentAgents.name })
          .from(persistentAgents)
          .where(inArray(persistentAgents.id, ids("agent")))
      : [],
    ids("run").length
      ? db
          .select({
            id: workRuns.id,
            title: workRuns.title,
            kind: workRuns.kind,
            workId: workRuns.workId,
          })
          .from(workRuns)
          .where(inArray(workRuns.id, ids("run")))
      : [],
  ]);
  const found = new Map<string, TeamStarter>();
  for (const s of sessions)
    found.set(s.id, {
      kind: "session",
      id: s.id,
      name: s.title ?? (s.assistant ? "Optio Agent" : "Session"),
      href: `/work/${s.id}`,
    });
  for (const a of agents)
    found.set(a.id, { kind: "agent", id: a.id, name: a.name, href: `/agents/${a.id}` });
  for (const r of runs)
    found.set(r.id, {
      kind: "run",
      id: r.id,
      name: r.title ?? "Job run",
      href: r.kind === "standalone" ? `/jobs/${r.workId}/runs/${r.id}` : `/tasks/${r.id}`,
    });
  // Pruned or deleted since: the tree still says that something was there.
  for (const r of refs)
    if (!found.has(r.id))
      found.set(r.id, { kind: r.kind, id: r.id, name: "Deleted work", href: "/work" });
  return found;
}

function hrefOf(kind: TeamChildKind, m: Member): string {
  switch (kind) {
    case "standalone":
      return m.runId ? `/jobs/${m.childId}/runs/${m.runId}` : `/jobs/${m.childId}`;
    case "repo-blueprint":
      return `/tasks/scheduled/${m.childId}`;
    case "local-blueprint":
      return `/local/automations/${m.childId}`;
    case "persistent-agent":
      return `/agents/${m.childId}`;
    case "pr-review":
      return m.runId || m.lifetime !== "finite" ? `/reviews/${m.runId ?? m.childId}` : "/reviews";
    default:
      return `/work/${m.childId}`;
  }
}

async function memberSpend(teamId: string) {
  const rows = await db.execute<{ id: string; usd: string | null; unpriced: string }>(sql`
    SELECT m.id, SUM(l.cost_usd) AS usd, COUNT(*) FILTER (WHERE l.cost_usd IS NULL) AS unpriced
    FROM agent_team_members m JOIN usage_ledger l ON ${memberUsage}
    WHERE m.team_id = ${teamId}::uuid
    GROUP BY m.id`);
  return new Map(rows.map((r) => [r.id, r]));
}

export async function teamView(team: Team, actor: Actor): Promise<AgentTeam> {
  const members = await db
    .select()
    .from(agentTeamMembers)
    .where(eq(agentTeamMembers.teamId, team.id))
    .orderBy(agentTeamMembers.createdAt, agentTeamMembers.id);
  const [states, spend, total, limits, named, [{ pending }], held, active] = await Promise.all([
    childStates(members),
    memberSpend(team.id),
    teamSpend(team.id),
    teamLimits(team.workspaceId),
    starters([
      { kind: team.rootKind, id: team.rootId },
      ...members.map((m) => ({ kind: m.parentKind, id: m.parentId })),
    ]),
    db
      .select({
        pending: sql<number>`COUNT(*) FILTER (WHERE ${agentTeamReports.deliveredAt} IS NULL)::int`,
      })
      .from(agentTeamReports)
      .where(eq(agentTeamReports.teamId, team.id)),
    team.rootKind === "session" ? reportsHeld(team.rootId) : null,
    working(db, team.id),
  ]);
  return {
    id: team.id,
    root: named.get(team.rootId)!,
    createdAt: team.createdAt.toISOString(),
    closedAt: team.closedAt?.toISOString() ?? null,
    limits,
    activeMembers: active,
    spendUsd: total.usd.toFixed(4),
    unpricedUsage: total.unpriced,
    pendingReports: pending,
    reportsHeld: pending ? held : null,
    canStop: canUse(team.ownerUserId, actor.userId) && members.some(isOpen),
    members: members.map((m): AgentTeamMember => {
      const s = states.get(m.id)!;
      const cost = spend.get(m.id);
      return {
        id: m.id,
        parentMemberId: m.parentMemberId,
        startedBy: named.get(m.parentId)!,
        kind: m.childKind,
        workId: m.childId,
        href: hrefOf(m.childKind, m),
        name: m.name,
        role: m.role,
        goal: m.goal,
        acceptance: m.acceptance,
        runtime: m.runtime,
        onMachine: !!s.machine,
        depth: m.depth,
        lifetime: m.lifetime,
        status: m.status,
        state: s.state,
        blockedOn: isOpen(m) ? (s.blockedOn ?? null) : null,
        result: m.result,
        switchedOff: !isOpen(m) && !m.approvedAt && m.status !== "released" && goesOn(m),
        spendUsd: cost?.usd ?? null,
        unpricedUsage: Number(cost?.unpriced ?? 0),
        createdAt: m.createdAt.toISOString(),
        expiresAt: m.expiresAt.toISOString(),
        endedAt: m.endedAt?.toISOString() ?? null,
      };
    }),
  };
}

/** A team is seen by who can see its owner's work, in its workspace. */
export const canSeeTeam = (team: Team, actor: Actor) =>
  (team.workspaceId ?? null) === (actor.workspaceId ?? null) && canSee(team.ownerUserId, actor);

/** The teams a piece of work heads, newest first, or the one it is a member of. */
export async function teamsAbout(id: string, actor: Actor): Promise<AgentTeam[]> {
  const [run] = await db
    .select({ workId: workRuns.workId })
    .from(workRuns)
    .where(eq(workRuns.id, id));
  const member = await memberFor([id, run?.workId], { past: true });
  const rows = await db
    .select()
    .from(agentTeams)
    .where(or(eq(agentTeams.rootId, id), member ? eq(agentTeams.id, member.teamId) : undefined))
    .orderBy(desc(agentTeams.createdAt))
    .limit(10);
  const teams = await Promise.all(
    rows.filter((t) => canSeeTeam(t, actor)).map((t) => teamView(t, actor)),
  );
  return teams.filter((t) => t.members.length);
}

/** Who started each piece of work, where an agent did. Only the owner sees the name. */
export async function startedBy(
  ids: string[],
  userId: string | null,
): Promise<Map<string, WorkStartedBy>> {
  const found = new Map<string, WorkStartedBy>();
  if (!ids.length) return found;
  const rows = await db
    .select({ member: agentTeamMembers, ownerUserId: agentTeams.ownerUserId })
    .from(agentTeamMembers)
    .innerJoin(agentTeams, eq(agentTeams.id, agentTeamMembers.teamId))
    .where(or(inArray(agentTeamMembers.childId, ids), inArray(agentTeamMembers.runId, ids)));
  // Work that was there before an agent ran it again wasn't started by one.
  const visible = rows.filter(
    ({ member: m, ownerUserId }) =>
      canUse(ownerUserId, userId) && (!m.takenOn || m.childKind === "run"),
  );
  const named = await starters(
    visible.map(({ member: m }) => ({ kind: m.parentKind, id: m.parentId })),
  );
  for (const { member: m } of visible) {
    const { name, href } = named.get(m.parentId)!;
    const by = { name, href, role: m.role };
    found.set(m.childId, by);
    if (m.runId) found.set(m.runId, by);
  }
  return found;
}
