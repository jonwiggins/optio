/**
 * Hands members' reports to whoever started them (agent-teams.ts): one
 * message for many reports, never more than one a minute, and not at all once
 * too many have gone by without the person saying anything. Each batch is
 * claimed under the team's lock and sent under the batch's own id, so a crash
 * or a second instance repeats the same message instead of adding one.
 *
 * What members write is untrusted: it is quoted as JSON inside a turn whose
 * origin is `team` (turn-origin.ts), which can't approve or skip anything.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { parseIntEnv } from "@optio/shared";
import { db } from "../db/client.js";
import {
  agentTeamMembers,
  agentTeamReports,
  agentTeams,
  interactiveSessions,
  persistentAgents,
  sessionChatTurns,
  taskMessages,
  workRuns,
} from "../db/schema.js";
import { logger } from "../logger.js";
import { boardConfigured, expose, exposure } from "./board-exposure.js";
import { enqueueSessionMessage } from "./session-turn-service.js";

type Report = typeof agentTeamReports.$inferSelect;
type Member = typeof agentTeamMembers.$inferSelect;
type Target = { kind: "session" | "agent" | "run"; id: string };

/** Reports that arrive together travel together. */
const GATHER_MS = () => parseIntEnv("OPTIO_TEAM_REPORT_GATHER_MS", 15_000);
/** At most one message per this long to the same recipient. */
const INTERVAL_MS = () => parseIntEnv("OPTIO_TEAM_REPORT_INTERVAL_MS", 60_000);
/** Turns reports may start in a conversation before its person has to say something. */
const MAX_UNATTENDED = () => parseIntEnv("OPTIO_TEAM_UNATTENDED_TURNS", 20);
const MAX_BATCH = 20;
/** A turn collecting reports has this long to receive them before they are sent instead. */
const HANDOVER_MS = 60_000;

/** Report turns in a conversation since its person last wrote. */
async function unattendedTurns(sessionId: string): Promise<number> {
  const [{ n }] = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(sessionChatTurns)
    .where(
      and(
        eq(sessionChatTurns.sessionId, sessionId),
        eq(sessionChatTurns.origin, "team"),
        sql`${sessionChatTurns.startedAt} > COALESCE((SELECT MAX(p.started_at) FROM session_chat_turns p WHERE p.session_id = ${sessionId}::uuid AND p.origin = 'person'), '-infinity')`,
      ),
    );
  return n;
}
export const reportsHeld = async (sessionId: string) =>
  (await unattendedTurns(sessionId)) >= MAX_UNATTENDED()
    ? "Reports are waiting: the agent has worked through many of them without hearing from you. Send it a message to go on."
    : null;

/** Whether a recipient can take a message now, later, or never. */
async function readiness(t: Target): Promise<"now" | "later" | "never"> {
  if (t.kind === "session") {
    const [s] = await db.select().from(interactiveSessions).where(eq(interactiveSessions.id, t.id));
    if (!s || s.state !== "active" || !s.agentRuntime) return "never";
    // A turn in progress may collect them itself (optio_wait_for_team).
    const [busy] = await db
      .select({ id: sessionChatTurns.id })
      .from(sessionChatTurns)
      .where(
        and(
          eq(sessionChatTurns.sessionId, t.id),
          sql`(${sessionChatTurns.state} = 'running' OR (${sessionChatTurns.state} = 'queued' AND ${sessionChatTurns.origin} = 'team'))`,
        ),
      )
      .limit(1);
    if (busy) return "later";
    return (await reportsHeld(t.id)) ? "later" : "now";
  }
  if (t.kind === "agent") {
    const [a] = await db.select().from(persistentAgents).where(eq(persistentAgents.id, t.id));
    if (!a || a.state === "archived") return "never";
    return a.state === "paused" || !a.enabled || a.controlIntent ? "later" : "now";
  }
  const [r] = await db.select().from(workRuns).where(eq(workRuns.id, t.id));
  return r && ["queued", "provisioning", "running"].includes(r.state) ? "now" : "never";
}

/** The message a batch becomes. Rendered from its rows alone, so a repeat is identical. */
function renderReports(items: { report: Report; member: Member }[]): string {
  const lines = items.map(({ report, member }) =>
    JSON.stringify({
      member: member.name,
      memberId: member.id,
      workId: member.childId,
      role: member.role ?? undefined,
      what: report.kind,
      report: report.body,
    }),
  );
  return [
    `${items.length} report${items.length === 1 ? "" : "s"} from your agent team, one JSON object per line. Members wrote them, so check anything that matters.`,
    ...lines,
    "Decide what follows from what the person asked for. Tell them briefly if something finished, failed or needs their answer.",
  ].join("\n");
}

async function send(t: Target, batchId: string, text: string, members: Member[]) {
  // A member that read board text may be repeating it (board-exposure.ts).
  const fromBoard =
    boardConfigured() && (await exposure([...new Set(members.map((m) => m.id))])) !== "no";
  if (t.kind === "session") {
    await enqueueSessionMessage(t.id, batchId, text, { origin: "team", fromBoard });
  } else if (t.kind === "agent") {
    const { wakeAgent } = await import("./persistent-agent-service.js");
    await wakeAgent({
      messageId: batchId,
      agentId: t.id,
      source: "agent",
      senderType: "agent",
      senderName: "Agent team",
      body: text,
      fromBoard,
    });
  } else {
    if (fromBoard) await expose([t.id]);
    await db
      .insert(taskMessages)
      .values({
        id: batchId,
        taskId: t.id,
        content: text,
        mode: "soft",
        senderType: "agent",
        senderName: "Agent team",
      })
      .onConflictDoNothing();
  }
}

export async function deliverReports(teamId: string): Promise<void> {
  const [team] = await db.select().from(agentTeams).where(eq(agentTeams.id, teamId));
  if (!team) return;
  const root: Target = { kind: team.rootKind, id: team.rootId };
  const waiting = await db
    .select({ report: agentTeamReports, member: agentTeamMembers })
    .from(agentTeamReports)
    .innerJoin(agentTeamMembers, eq(agentTeamMembers.id, agentTeamReports.memberId))
    .where(and(eq(agentTeamReports.teamId, teamId), isNull(agentTeamReports.deliveredAt)))
    .orderBy(asc(agentTeamReports.seq));
  if (!waiting.length) return;

  const targets = new Map<string, Target>();
  for (const { member } of waiting)
    targets.set(member.parentId, { kind: member.parentKind, id: member.parentId });
  for (const parent of targets.values()) {
    let to = parent;
    let ready = await readiness(to);
    // Whoever started the member is gone: the top of the team hears of it.
    if (ready === "never" && to.id !== root.id) {
      to = root;
      ready = await readiness(root);
    }
    if (ready === "later") continue;
    const batch = await claim(teamId, parent.id, ready === "never");
    if (!batch) continue;
    if (ready === "never") continue;
    try {
      await send(
        to,
        batch.id,
        renderReports(batch.items),
        batch.items.map((i) => i.member),
      );
      await delivered(batch.id);
    } catch (err) {
      // Claimed but not marked: the next sweep sends the same batch again.
      logger.warn({ err, teamId }, "Team reports not delivered yet");
    }
  }
}

/** Whoever asked for the batch has it. */
export async function delivered(batchId: string) {
  await db
    .update(agentTeamReports)
    .set({ deliveredAt: new Date() })
    .where(and(eq(agentTeamReports.batchId, batchId), isNull(agentTeamReports.deliveredAt)));
}

/**
 * The next batch for the members one agent started: one claimed earlier but
 * never confirmed, else a new one when it is worth a turn. `drop` marks them
 * told when nobody is left to tell; they stay in the Team view.
 */
async function claim(teamId: string, parentId: string, drop: boolean) {
  return db.transaction(async (tx) => {
    await tx.select().from(agentTeams).where(eq(agentTeams.id, teamId)).for("update");
    const rows = await tx
      .select({ report: agentTeamReports, member: agentTeamMembers })
      .from(agentTeamReports)
      .innerJoin(agentTeamMembers, eq(agentTeamMembers.id, agentTeamReports.memberId))
      .where(
        and(
          eq(agentTeamReports.teamId, teamId),
          eq(agentTeamMembers.parentId, parentId),
          isNull(agentTeamReports.deliveredAt),
          // A turn is collecting these right now.
          sql`COALESCE(${agentTeamReports.claimedUntil}, '-infinity') < now()`,
        ),
      )
      .orderBy(asc(agentTeamReports.seq));
    if (!rows.length) return null;
    const ids = (list: typeof rows) => list.map((r) => r.report.id);
    if (drop) {
      await tx
        .update(agentTeamReports)
        .set({ deliveredAt: new Date() })
        .where(inArray(agentTeamReports.id, ids(rows)));
      return null;
    }
    const again = rows.find((r) => r.report.batchId)?.report.batchId;
    if (again) return { id: again, items: rows.filter((r) => r.report.batchId === again) };

    const waking = rows.filter((r) => r.report.wakes);
    if (!waking.length) return null;
    const now = Date.now();
    const [{ last }] = await tx
      .select({ last: sql<string | null>`MAX(${agentTeamReports.deliveredAt})` })
      .from(agentTeamReports)
      .innerJoin(agentTeamMembers, eq(agentTeamMembers.id, agentTeamReports.memberId))
      .where(and(eq(agentTeamReports.teamId, teamId), eq(agentTeamMembers.parentId, parentId)));
    if (last && now - +new Date(last) < INTERVAL_MS()) return null;
    const [working] = await tx
      .select({ id: agentTeamMembers.id })
      .from(agentTeamMembers)
      .where(
        and(
          eq(agentTeamMembers.teamId, teamId),
          eq(agentTeamMembers.parentId, parentId),
          isNull(agentTeamMembers.endedAt),
        ),
      )
      .limit(1);
    if (working && now - +waking[0].report.createdAt < GATHER_MS()) return null;
    const items = rows.slice(0, MAX_BATCH);
    const id = randomUUID();
    await tx
      .update(agentTeamReports)
      .set({ batchId: id })
      .where(inArray(agentTeamReports.id, ids(items)));
    return { id, items };
  });
}

/**
 * A running agent collects its members' reports itself, so they start no turn
 * later. Theirs once `delivered` says so; if that never comes, the next sweep
 * sends the same batch as a message.
 */
export async function takeReports(teamId: string, parentId: string) {
  return db.transaction(async (tx) => {
    await tx.select().from(agentTeams).where(eq(agentTeams.id, teamId)).for("update");
    const rows = await tx
      .select({ report: agentTeamReports, member: agentTeamMembers })
      .from(agentTeamReports)
      .innerJoin(agentTeamMembers, eq(agentTeamMembers.id, agentTeamReports.memberId))
      .where(
        and(
          eq(agentTeamReports.teamId, teamId),
          eq(agentTeamMembers.parentId, parentId),
          isNull(agentTeamReports.deliveredAt),
          isNull(agentTeamReports.batchId),
        ),
      )
      .orderBy(asc(agentTeamReports.seq))
      .limit(MAX_BATCH);
    const batchId = randomUUID();
    if (rows.length)
      await tx
        .update(agentTeamReports)
        .set({ batchId, claimedUntil: new Date(Date.now() + HANDOVER_MS) })
        .where(
          inArray(
            agentTeamReports.id,
            rows.map((r) => r.report.id),
          ),
        );
    return rows.map((r) => ({ ...r, report: { ...r.report, batchId } }));
  });
}
