/** A person, their coordinator conversation, and what the agent-team tests do with them. */
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import {
  agentTeamMembers,
  agentTeams,
  interactiveSessions,
  sessionChatEvents,
  sessionChatTurns,
  users,
  workRuns,
  workspaceMembers,
} from "../../db/schema.js";
import type { startTeam } from "../../services/agent-team-tools.js";
import type { ControllerPrincipal } from "../../services/controller-auth.js";
import { insertWorkspace } from "./fixtures.js";

export async function world(origin: "person" | "team" = "person") {
  const ws = await insertWorkspace();
  const [user] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: randomUUID(),
      email: `${randomUUID()}@test.invalid`,
      displayName: "Person",
      defaultWorkspaceId: ws.id,
    })
    .returning();
  await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: "member" });
  const [session] = await db
    .insert(interactiveSessions)
    .values({
      repoUrl: "",
      branch: "",
      title: "Coordinator",
      userId: user.id,
      workspaceId: ws.id,
      agentRuntime: "claude-code",
      settings: { controllerAccess: "manage" },
      assistant: true,
    })
    .returning();
  await db.insert(sessionChatEvents).values({
    sessionId: session.id,
    logType: "user_message",
    content: "Compare the two parsers, and don't touch main",
    metadata: { frame: { type: "user_message", origin: "person" } },
  });
  const turn = await newTurn(session.id, origin);
  return { ws, user, session, p: sessionPrincipal(session, turn.id, origin) };
}
export async function newTurn(sessionId: string, origin: "person" | "team") {
  await db
    .update(sessionChatTurns)
    .set({ state: "completed", finishedAt: new Date() })
    .where(eq(sessionChatTurns.sessionId, sessionId));
  const [turn] = await db
    .insert(sessionChatTurns)
    .values({
      sessionId,
      requestId: randomUUID(),
      promptHash: "x",
      state: "running",
      origin,
      startedAt: new Date(),
    })
    .returning();
  return turn;
}
export const sessionPrincipal = (
  session: typeof interactiveSessions.$inferSelect,
  turnId: string,
  origin: "person" | "team" = "person",
): ControllerPrincipal => ({
  actor: { userId: session.userId, workspaceId: session.workspaceId, isAdmin: false },
  access: "manage",
  name: "Optio Agent",
  sessionPolicy: { confirmWrites: false, enabledTools: [], origin },
  run: { kind: "session-turn", id: turnId, sessionId: session.id },
});

export const member = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  role: "researcher",
  goal: `Goal of ${name}`,
  acceptance: "A written answer",
  runtime: "claude-code" as const,
  where: {},
  lifetime: "finite" as const,
  controllerAccess: "off" as const,
  ...over,
});
export const plan = (...members: ReturnType<typeof member>[]) =>
  ({ summary: "Test team", members }) as Parameters<typeof startTeam>[1];
export const job = (name = `Job ${randomUUID()}`, over: Record<string, unknown> = {}) => ({
  name,
  when: { type: "manual" as const },
  where: { runTarget: "cluster" as const },
  who: { runtime: "claude-code" },
  what: { prompt: "Do it" },
  then: "exits" as const,
  ...over,
});
export const membersOf = async (rootId: string) =>
  db
    .select({ m: agentTeamMembers })
    .from(agentTeamMembers)
    .innerJoin(agentTeams, eq(agentTeams.id, agentTeamMembers.teamId))
    .where(eq(agentTeams.rootId, rootId))
    .then((rows) => rows.map((r) => r.m));
export const row = async (id: string) =>
  (await db.select().from(agentTeamMembers).where(eq(agentTeamMembers.id, id)))[0];
export const finishRun = (id: string, state: "completed" | "failed" = "completed") =>
  db
    .update(workRuns)
    .set({ state, resultSummary: "The answer is 42", retryCount: 9 })
    .where(eq(workRuns.id, id));
/** A run principal for a member of the team, as its own credential would make it. */
export const runPrincipal = (m: typeof agentTeamMembers.$inferSelect, p: ControllerPrincipal) => ({
  ...p,
  sessionPolicy: undefined,
  run: { kind: "work-run" as const, id: m.runId ?? m.childId },
});
export const charge = (workId: string, costUsd: string | null) =>
  db.execute(sql`INSERT INTO usage_ledger
    (source_kind, source_id, subject_id, subject_kind, subject_name, work_id, work_name, href, cost_usd, cost_basis, input_tokens, occurred_at)
    VALUES ('tasks', ${randomUUID()}::uuid, ${workId}::uuid, 'work', 'Work', ${workId}::uuid, 'Work', '/work',
      ${costUsd}::numeric, ${costUsd === null ? "unknown" : "reported"}, 10, now())`);
