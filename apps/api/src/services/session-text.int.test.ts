/**
 * Deleting the chat text of an ended session moved from a machine, over the
 * real server with sign-in on: who may, when, and that nothing said is left
 * in the database or the pod.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import {
  agentPods,
  agentTeamMembers,
  agentTeamReports,
  agentTeams,
  interactiveSessions,
  sessionChatEvents,
  sessionChatTurns,
  sessionPrs,
  sessionShareMembers,
  sessionShares,
  sessionToolApprovals,
  workRuns,
  workspaceMembers,
} from "../db/schema.js";
import { buildServer } from "../server.js";
import { sessionPrincipal } from "../test-utils/integration/agent-teams.js";
import { insertTask, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { reportFrom, startMembers, sweepTeam, teamHold } from "./agent-teams.js";
import { insertPod, markPodReady } from "./agent-pod-pool.js";
import { createApiKey } from "./api-key-service.js";
import { getRuntime } from "./container-service.js";
import {
  addSessionLinks,
  appendSessionChatEvent,
  createSession,
} from "./interactive-session-service.js";
import { createSession as signIn } from "./session-service.js";
import { requestSessionApproval } from "./session-tool-approval.js";

const SAID = "what-someone-said";
const runtimeDir = mkdtempSync(join(tmpdir(), "optio-text-"));
vi.stubEnv("OPTIO_RUNTIME", "fake");
vi.stubEnv("OPTIO_ALLOW_FAKE_RUNTIME", "1");
vi.stubEnv("OPTIO_FAKE_RUNTIME_DIR", runtimeDir);
vi.stubEnv("OPTIO_AUTH_DISABLED", "false");

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildServer();
});
afterAll(() => app.close());
afterEach(() => vi.restoreAllMocks());
/** So the next test finds only its own text. */
async function clear() {
  await db.delete(agentTeams);
  await db.delete(workRuns);
  await db.delete(interactiveSessions);
}

async function person(workspaceId: string, role: "admin" | "member" = "member") {
  const { token, user } = await signIn("github", {
    externalId: randomUUID(),
    username: "dev",
    email: `${randomUUID()}@example.com`,
    displayName: "Dev",
  });
  await db.insert(workspaceMembers).values({ workspaceId, userId: user.id, role });
  return { id: user.id, token };
}

const remove = (id: string, token: string, workspaceId: string) =>
  app.inject({
    method: "DELETE",
    url: `/api/sessions/${id}/chat`,
    headers: { authorization: `Bearer ${token}`, "x-workspace-id": workspaceId },
  });

const row = async (id: string) =>
  (await db.select().from(interactiveSessions).where(eq(interactiveSessions.id, id)))[0];

/** A finished team the session led: one member, whose own work holds what it was told. */
async function ledTeam(sessionId: string, workspaceId: string, ownerUserId: string) {
  const work = await insertTask({ workspaceId, ownerUserId, prompt: SAID, state: "completed" });
  const [team] = await db
    .insert(agentTeams)
    .values({
      rootKind: "session",
      rootId: sessionId,
      workspaceId,
      ownerUserId,
      originalRequest: SAID,
    })
    .returning();
  const [member] = await db
    .insert(agentTeamMembers)
    .values({
      teamId: team.id,
      parentKind: "session",
      parentId: sessionId,
      childKind: "repo-task",
      childId: work.id,
      name: "Reviewer",
      goal: SAID,
      acceptance: SAID,
      result: SAID,
      lastNotice: SAID,
      depth: 1,
      lifetime: "finite",
      status: "done",
      startedAt: new Date(),
      endedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    .returning();
  await db
    .insert(agentTeamReports)
    .values({ teamId: team.id, memberId: member.id, kind: "done", body: SAID });
  return { team, member, work };
}
const memberRow = async (id: string) =>
  (await db.select().from(agentTeamMembers).where(eq(agentTeamMembers.id, id)))[0];

/** An ended moved session with its text everywhere it is ever kept, and its pod. */
async function ended() {
  const workspaceId = (await insertWorkspace()).id;
  const owner = await person(workspaceId);
  const { id } = await createSession({
    agentRuntime: "claude-code",
    userId: owner.id,
    workspaceId,
    title: "app from laptop",
    initialPrompt: SAID,
    movedFrom: {
      hostId: randomUUID(),
      hostName: "laptop",
      agent: "claude-code",
      sessionId: randomUUID(),
      dir: "/home/dev/app",
      state: "ready",
      copyId: randomUUID(),
      machineBranch: null,
      machineCommit: null,
      dirty: null,
      unpushedCommits: null,
    },
  });
  await appendSessionChatEvent({
    sessionId: id,
    content: `${SAID} https://github.com/acme/${SAID}/pull/7`,
    logType: "text",
    metadata: { frame: { type: "text", content: SAID } },
  });
  const [turn] = await db
    .insert(sessionChatTurns)
    .values({
      sessionId: id,
      requestId: randomUUID(),
      prompt: SAID,
      promptHash: "hash",
      state: "completed",
      usage: { costUsd: 0.5 },
    })
    .returning();
  await db.insert(sessionToolApprovals).values({
    sessionId: id,
    turnId: turn.id,
    tool: "create_work",
    args: { prompt: SAID },
    feedback: SAID,
    state: "denied",
  });
  await db.insert(sessionPrs).values({ sessionId: id, prUrl: "https://x.test/1", prNumber: 1 });
  const handle = await getRuntime().create({
    name: `pod-${id}`,
    image: "x",
    command: [],
    env: {},
    labels: {},
    workDir: "/workspace",
  });
  const pod = await insertPod({
    pool: "standalone",
    poolKey: id,
    isolationKey: "k",
    instanceIndex: 0,
    workspaceId,
  });
  await markPodReady(pod.id, { podName: handle.name, podId: handle.id });
  const home = join(runtimeDir, "homes", handle.id);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "transcript.jsonl"), SAID);
  await db
    .update(interactiveSessions)
    .set({
      state: "ended",
      endedAt: new Date(),
      podId: pod.id,
      costUsd: "0.5",
      agentSessionId: "s",
    })
    .where(eq(interactiveSessions.id, id));
  return { id, owner, workspaceId, home, turn, ...(await ledTeam(id, workspaceId, owner.id)) };
}

/** Everything that goes. The prompt of a member's own task is that task's, and stays. */
const GOES = [
  "agent_team_members.acceptance",
  "agent_team_members.goal",
  "agent_team_members.last_notice",
  "agent_team_members.result",
  "agent_team_reports.body",
  "agent_teams.original_request",
  "interactive_sessions.initial_prompt",
  "interactive_sessions.links",
  "session_chat_events.content",
  "session_chat_events.metadata",
  "session_chat_turns.prompt",
  "session_tool_approvals.args",
  "session_tool_approvals.feedback",
];
const STAYS = ["tasks.prompt"];

/** Every table.column of the database that still holds what was said. */
async function whereSaid(): Promise<string[]> {
  const columns = await db.execute<{ t: string; c: string }>(sql`
    SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c
    JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE'
      AND c.data_type IN ('text', 'jsonb', 'json', 'character varying', 'ARRAY')`);
  const found: string[] = [];
  for (const { t, c } of columns) {
    const [hit] = await db.execute(
      sql`SELECT 1 FROM ${sql.identifier(t)} WHERE ${sql.identifier(c)}::text LIKE ${`%${SAID}%`} LIMIT 1`,
    );
    if (hit) found.push(`${t}.${c}`);
  }
  return found.sort();
}

it("deletes everything said, from the database and the pod, and keeps the session", async () => {
  const { id, owner, workspaceId, home, turn, member, work } = await ended();
  expect(await whereSaid()).toEqual([...GOES, ...STAYS]);
  const res = await remove(id, owner.token, workspaceId);
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({
    podTextLeft: false,
    session: { id, costUsd: "0.5", movedFrom: { textDeletedAt: expect.any(String) } },
  });
  expect(await whereSaid()).toEqual(STAYS);
  expect(await memberRow(member.id)).toMatchObject({ name: "Reviewer", status: "done" });
  await db.delete(workRuns).where(eq(workRuns.id, work.id));
  expect(existsSync(home)).toBe(false);
  expect(await db.select().from(agentPods).where(eq(agentPods.poolKey, id))).toEqual([]);
  expect(await row(id)).toMatchObject({
    title: "app from laptop",
    agentSessionId: null,
    movedFrom: { hostName: "laptop", state: "ready" },
  });
  const [kept] = await db.select().from(sessionChatTurns).where(eq(sessionChatTurns.id, turn.id));
  expect(kept).toMatchObject({ usage: { costUsd: 0.5 }, promptHash: "" });
  expect(await db.select().from(sessionPrs).where(eq(sessionPrs.sessionId, id))).toHaveLength(1);

  // Again: nothing more to do, and the first time stands.
  const again = await remove(id, owner.token, workspaceId);
  expect(again.statusCode).toBe(200);
  expect(again.json().session.movedFrom.textDeletedAt).toBe(
    res.json().session.movedFrom.textDeletedAt,
  );
});

it("is only for the owner, signed in", async () => {
  const { id, owner, workspaceId } = await ended();
  const admin = await person(workspaceId, "admin");
  const collaborator = await person(workspaceId);
  const [share] = await db
    .insert(sessionShares)
    .values({
      kind: "pod",
      targetId: id,
      ownerUserId: owner.id,
      workspaceId,
      tokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    .returning();
  await db.insert(sessionShareMembers).values({ shareId: share.id, userId: collaborator.id });
  const read = await app.inject({
    url: `/api/sessions/${id}/chat`,
    headers: { authorization: `Bearer ${collaborator.token}`, "x-workspace-id": workspaceId },
  });
  expect(read.statusCode).toBe(200);
  const adminKey = (await createApiKey(admin.id, "k")).token;
  for (const token of [admin.token, collaborator.token, adminKey]) {
    const res = await remove(id, token, workspaceId);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "Session not found" });
  }
  // An agent working for the owner holds a key of theirs, at most.
  const key = await remove(id, (await createApiKey(owner.id, "k")).token, workspaceId);
  expect(key.statusCode).toBe(403);
  expect((await remove(id, "", workspaceId)).statusCode).toBe(401);
  expect(await whereSaid()).toContain("session_chat_events.content");
  expect((await row(id)).movedFrom!.textDeletedAt).toBeUndefined();
  await clear();
});

it("waits for the session to have ended, its turn and team to have stopped and its copy to be settled", async () => {
  const { id, owner, workspaceId, home, turn, team, member } = await ended();
  const refused = async (why: RegExp) => {
    const res = await remove(id, owner.token, workspaceId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(why);
    expect(await whereSaid()).toEqual([...GOES, ...STAYS]);
    expect(existsSync(home)).toBe(true);
  };
  const session = (set: Partial<typeof interactiveSessions.$inferInsert>) =>
    db.update(interactiveSessions).set(set).where(eq(interactiveSessions.id, id));
  const turnIs = (state: "running" | "queued" | "completed") =>
    db.update(sessionChatTurns).set({ state }).where(eq(sessionChatTurns.id, turn.id));
  await session({ state: "active" });
  await refused(/End the session/);
  await session({ state: "ended" });
  for (const state of ["running", "queued"] as const) {
    await turnIs(state);
    await refused(/still stopping/);
  }
  await turnIs("completed");
  // Also in an earlier team, whose own row is closed.
  await db.update(agentTeams).set({ closedAt: new Date() }).where(eq(agentTeams.id, team.id));
  const memberIs = (set: Partial<typeof agentTeamMembers.$inferInsert>) =>
    db.update(agentTeamMembers).set(set).where(eq(agentTeamMembers.id, member.id));
  await memberIs({ status: "active", endedAt: null });
  await refused(/Agents this session started are still working/);
  await memberIs({ status: "done", endedAt: new Date() });
  const { movedFrom } = await row(id);
  await session({ movedFrom: { ...movedFrom!, state: "copying" } });
  await refused(/still stopping/);
  await session({ movedFrom: null });
  await refused(/moved from a machine/);
  await session({ movedFrom });
  expect((await remove(id, owner.token, workspaceId)).statusCode).toBe(200);
  await clear();
});

it("keeps nothing a team says afterwards, when a member is started again", async () => {
  const { id, owner, workspaceId, team, member, work } = await ended();
  expect((await remove(id, owner.token, workspaceId)).statusCode).toBe(200);
  const runIs = (set: Partial<typeof workRuns.$inferInsert>) =>
    db.update(workRuns).set(set).where(eq(workRuns.id, work.id));
  const written = async () => {
    const m = await memberRow(member.id);
    return [
      [m.goal, m.acceptance, m.result, m.lastNotice].filter(Boolean),
      await db.select().from(agentTeamReports),
    ];
  };
  // Its pull request needs work, say.
  await runIs({ state: "needs_attention", errorMessage: SAID });
  expect(await teamHold([work.id])).toBeNull();
  expect((await memberRow(member.id)).endedAt).toBeNull();
  await sweepTeam(team.id);
  await expect(reportFrom(member.id, "question", SAID)).rejects.toThrow(/nobody to report to/);
  expect(await written()).toEqual([[], []]);

  // It can't bring anyone in, and doesn't stand in the way of another try at the pod.
  const p = {
    ...sessionPrincipal(await row(id), randomUUID()),
    sessionPolicy: undefined,
    run: { kind: "work-run" as const, id: work.id },
  };
  const wanted = {
    kind: "standalone" as const,
    name: "New",
    goal: SAID,
    lifetime: "finite" as const,
    create: () => Promise.reject(new Error("not reached")),
  };
  await expect(startMembers(p, [wanted])).rejects.toThrow(/text was deleted/);
  expect((await remove(id, owner.token, workspaceId)).statusCode).toBe(200);

  await runIs({ state: "completed", errorMessage: null, resultSummary: SAID });
  await sweepTeam(team.id);
  expect(await memberRow(member.id)).toMatchObject({ status: "done", endedAt: expect.any(Date) });
  expect(await written()).toEqual([[], []]);
  await clear();
});

it("lets nothing be written after it, by a writer that was already on its way", async () => {
  const { id, turn, team } = await ended();
  await db.delete(agentTeams).where(eq(agentTeams.id, team.id));
  const p = sessionPrincipal(await row(id), turn.id);
  const wanted = {
    kind: "standalone" as const,
    name: "New",
    goal: SAID,
    lifetime: "finite" as const,
    create: () => Promise.reject(new Error("not reached")),
  };
  let late!: Promise<unknown>[];
  await db.transaction(async (tx) => {
    await tx.select().from(interactiveSessions).where(eq(interactiveSessions.id, id)).for("update");
    late = [
      appendSessionChatEvent({ sessionId: id, content: SAID }),
      addSessionLinks(id, [
        { type: "pr", url: `https://github.com/acme/${SAID}/pull/8`, label: "#8" } as never,
      ]),
    ];
    late.push(
      requestSessionApproval(id, turn.id, "create_work", { prompt: SAID }),
      startMembers(p, [wanted]),
    );
    late.forEach((p) => p.catch(() => {}));
    await vi.waitFor(async () => {
      const [{ n }] = await db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      expect(n).toBeGreaterThanOrEqual(4);
    });
    await tx.delete(sessionToolApprovals).where(eq(sessionToolApprovals.sessionId, id));
    await tx.delete(sessionChatEvents).where(eq(sessionChatEvents.sessionId, id));
    await tx
      .update(interactiveSessions)
      .set({
        links: [],
        movedFrom: sql`${interactiveSessions.movedFrom} || '{"textDeletedAt":"now"}'::jsonb`,
      })
      .where(eq(interactiveSessions.id, id));
  });
  await expect(late[0]).rejects.toThrow(/was deleted/);
  await late[1];
  await expect(late[2]).rejects.toThrow(/was deleted/);
  await expect(late[3]).rejects.toThrow(/text was deleted/);
  expect(await db.select().from(sessionToolApprovals)).toEqual([]);
  expect(await db.select().from(agentTeams)).toEqual([]);
  expect(
    await db.select().from(sessionChatEvents).where(eq(sessionChatEvents.sessionId, id)),
  ).toEqual([]);
  expect((await row(id)).links).toEqual([]);
  await clear();
});

it("says when the pod still has the text, and deletes it on another try", async () => {
  const { id, owner, workspaceId, home } = await ended();
  const destroy = vi
    .spyOn(getRuntime(), "destroy")
    .mockRejectedValueOnce(new Error("cluster is away"));
  const res = await remove(id, owner.token, workspaceId);
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({
    podTextLeft: true,
    session: { movedFrom: { textDeletedAt: expect.any(String) } },
  });
  expect(await whereSaid()).toEqual(STAYS);
  const page = async () =>
    (
      await app.inject({
        url: `/api/sessions/${id}`,
        headers: { authorization: `Bearer ${owner.token}`, "x-workspace-id": workspaceId },
      })
    ).json();
  expect((await page()).podTextLeft).toBe(true);
  expect((await remove(id, owner.token, workspaceId)).json().podTextLeft).toBe(false);
  expect(destroy).toHaveBeenCalledTimes(2);
  expect(existsSync(home)).toBe(false);
  expect((await page()).podTextLeft).toBeUndefined();
});
