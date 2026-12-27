/** A person, their coordinator conversation, and what the agent-team tests do with them. */
import { randomUUID } from "node:crypto";
import { expect, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db } from "../../db/client.js";
import {
  agentTeamMembers,
  agentTeams,
  interactiveSessions,
  sessionChatEvents,
  sessionChatTurns,
  sessionToolApprovals,
  persistentAgents,
  persistentAgentTurns,
  users,
  workDefinitions,
  workRuns,
  workspaceMembers,
} from "../../db/schema.js";
import { startMembers } from "../../services/agent-teams.js";
import type { startTeam } from "../../services/agent-team-tools.js";
import { issueControllerToken, type ControllerPrincipal } from "../../services/controller-auth.js";
import { createControllerMcp } from "../../services/controller-mcp.js";
import { createControllerWork } from "../../services/controller-service.js";
import { upsertSettings } from "../../services/optio-settings-service.js";
import { approvalFrame, decideSessionApproval } from "../../services/session-tool-approval.js";
import { workRoutes } from "../../routes/work.js";
import { workflowRoutes } from "../../routes/workflows.js";
import { workflowTriggerRoutes } from "../../routes/workflow-triggers.js";
import { taskConfigRoutes } from "../../routes/task-configs.js";
import { bulkRoutes } from "../../routes/bulk.js";
import { persistentAgentInternalRoutes } from "../../routes/persistent-agent-internal.js";
import { prReviewRoutes } from "../../routes/pr-reviews.js";
import { buildRouteTestApp } from "../build-route-test-app.js";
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
    .orderBy(agentTeamMembers.createdAt)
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
/** Work or a run that exists already, recorded as something this agent made. */
export const madeBy = (
  p: ControllerPrincipal,
  kind: Parameters<typeof startMembers>[1][number]["kind"],
  id: string,
) =>
  startMembers(p, [
    {
      kind,
      name: "Made",
      goal: "Do it",
      lifetime: "finite",
      create: async () => ({ runId: id, result: null }),
    },
  ]);
export const charge = (workId: string, costUsd: string | null) =>
  db.execute(sql`INSERT INTO usage_ledger
    (source_kind, source_id, subject_id, subject_kind, subject_name, work_id, work_name, href, cost_usd, cost_basis, input_tokens, occurred_at)
    VALUES ('tasks', ${randomUUID()}::uuid, ${workId}::uuid, 'work', 'Work', ${workId}::uuid, 'Work', '/work',
      ${costUsd}::numeric, ${costUsd === null ? "unknown" : "reported"}, 10, now())`);

export const manage = { settings: { controllerAccess: "manage" as const } };
export const daily = {
  when: {
    type: "schedule" as const,
    config: { cronExpression: "0 9 * * *", timezone: "UTC" },
  },
};
export const cron = { cron: "*/5 * * * *", timezone: "UTC", enabled: true };
export const definition = async (id: string) =>
  (await db.select().from(workDefinitions).where(eq(workDefinitions.id, id)))[0];
export const run = async (id: string) =>
  (await db.select().from(workRuns).where(eq(workRuns.id, id)))[0];
export const expire = (id: string) =>
  db
    .update(agentTeamMembers)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(agentTeamMembers.id, id));
/** A world whose workspace lets members start work, with one member that may. */
export async function withManager() {
  const w = await world();
  await upsertSettings({ confirmWrites: false }, w.ws.id);
  await createControllerWork(w.p, { ...job("Manager"), ...manage });
  const [lead] = await membersOf(w.session.id);
  await db.update(workRuns).set({ state: "running" }).where(eq(workRuns.id, lead.runId!));
  return { ...w, lead, leadP: runPrincipal(lead, w.p) as ControllerPrincipal };
}

/** A person's persistent agent with manage access, in a turn of its own. */
export async function withRootAgent(
  over: Partial<typeof persistentAgents.$inferInsert> = {},
  wakeSource: "user" | "agent" = "user",
) {
  const w = await world();
  const [agent] = await db
    .insert(persistentAgents)
    .values({
      workspaceId: w.ws.id,
      ownerUserId: w.user.id,
      slug: randomUUID(),
      name: "Dispatcher",
      initialPrompt: "Dispatch",
      state: "running",
      ...manage,
      ...over,
    })
    .returning();
  const [turn] = await db
    .insert(persistentAgentTurns)
    .values({ agentId: agent.id, turnNumber: 1, wakeSource, startedAt: new Date() })
    .returning();
  const agentP: ControllerPrincipal = {
    ...w.p,
    sessionPolicy: undefined,
    run: { kind: "turn", id: turn.id, agentId: agent.id, slug: agent.slug },
  };
  return { ...w, agent, agentP };
}

export async function connect(p: ControllerPrincipal) {
  const server = createControllerMcp(p);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name: `optio_${name}`, arguments: args });
    const body = JSON.parse((r.content as { text: string }[])[0].text);
    return { error: r.isError ? String(body.error) : null, body };
  };
}
export const asked = (sessionId: string) =>
  db.select().from(sessionToolApprovals).where(eq(sessionToolApprovals.sessionId, sessionId));

/** Answers the card a call is waiting on, and says what was on it. */
export async function answer(sessionId: string, approve: boolean) {
  const row = await vi.waitFor(async () => {
    const found = (await asked(sessionId)).find((r) => r.state === "pending");
    expect(found).toBeTruthy();
    return found!;
  });
  await decideSessionApproval(sessionId, row.id, approve);
  return approvalFrame(row);
}

/** The person, through the same routes the web app uses. */
export async function person(w: { user: { id: string }; ws: { id: string } }) {
  const app = await buildRouteTestApp(
    async (a) => {
      await a.register(workRoutes);
      await a.register(workflowRoutes);
      await a.register(taskConfigRoutes);
      await a.register(workflowTriggerRoutes);
      await a.register(prReviewRoutes);
      await a.register(bulkRoutes);
    },
    { user: { id: w.user.id, workspaceId: w.ws.id, workspaceRole: "member" } },
  );
  return async (method: "POST" | "PATCH" | "DELETE" | "GET", url: string, payload?: object) => {
    const res = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.body ? res.json() : null };
  };
}

/** The agents' own message API, called with a turn's credential. */
export async function agentApi(w: {
  ws: { id: string };
  user: { id: string };
  agentP: ControllerPrincipal;
}) {
  const app = await buildRouteTestApp(async (a) => {
    await a.register(persistentAgentInternalRoutes);
  });
  const token = await issueControllerToken({
    kind: "turn",
    id: w.agentP.run!.id,
    workspaceId: w.ws.id,
    ownerUserId: w.user.id,
    access: "messages",
  });
  const call = async (path: string, payload: object) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/internal/persistent-agents/${path}`,
      headers: { "x-optio-agent-token": token },
      payload,
    });
    return { status: res.statusCode, body: res.json() };
  };
  return Object.assign(call, { close: () => app.close() });
}
