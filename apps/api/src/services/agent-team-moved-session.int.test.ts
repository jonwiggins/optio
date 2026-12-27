/**
 * A conversation moved from a machine to a pod (session-move-service.ts) is
 * its owner's own work: agents get no more of it than of any other session,
 * and a team pays only for the turns its reports start.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { SessionMovedFrom } from "@optio/shared";
import { db } from "../db/client.js";
import {
  agentTeamMembers,
  interactiveSessions,
  localHosts,
  localTerminals,
  sessionChatEvents,
  sessionChatTurns,
} from "../db/schema.js";
import {
  job,
  member,
  membersOf,
  newTurn,
  plan,
  sessionPrincipal,
  withManager,
  world,
} from "../test-utils/integration/agent-teams.js";
import { isMembersWork } from "./agent-team-reach.js";
import * as teams from "./agent-teams.js";
import { startTeam } from "./agent-team-tools.js";
import * as controller from "./controller-service.js";
import * as sessions from "./controller-sessions.js";
import { recordSessionUsage } from "./legacy-session-chat-service.js";

vi.mock("./reconcile-queue.js", () => ({ enqueueReconcile: vi.fn() }));
beforeEach(() => {
  process.env.OPTIO_ENCRYPTION_KEY ??= "a".repeat(64);
});

async function moved(
  w: Pick<Awaited<ReturnType<typeof world>>, "ws" | "user">,
  over: Partial<SessionMovedFrom> = {},
) {
  const [session] = await db
    .insert(interactiveSessions)
    .values({
      repoUrl: "",
      branch: "",
      title: "app from laptop",
      userId: w.user.id,
      workspaceId: w.ws.id,
      agentRuntime: "claude-code",
      settings: { controllerAccess: "manage" },
      movedFrom: {
        hostId: randomUUID(),
        hostName: "private-laptop",
        agent: "claude-code",
        sessionId: randomUUID(),
        dir: "/home/dev/private-folder",
        state: "ready",
        copyId: randomUUID(),
        ...over,
      } as SessionMovedFrom,
    })
    .returning();
  await db.insert(sessionChatEvents).values({
    sessionId: session.id,
    logType: "user_message",
    content: "Typed or pasted on the machine",
    metadata: { frame: { type: "user_message" }, movedFrom: true },
  });
  return session;
}

describe("a session moved from a machine", () => {
  it("is out of reach of agents acting on their own, and of anyone else's conversation", async () => {
    const w = await withManager();
    const theirs = await moved(w);
    const act = [
      (p: typeof w.p) => sessions.sendControllerSessionMessage(p, theirs.id, "Stop that"),
      ...(["interrupt", "end", "cancel_queued", "resume"] as const).map(
        (action) => (p: typeof w.p) =>
          sessions.controlControllerSession(p, theirs.id, action, randomUUID()),
      ),
    ];
    for (const go of act) await expect(go(w.leadP)).rejects.toMatchObject({ status: 403 });
    // Nor of a conversation that is itself a team's member.
    const inner = await moved(w);
    await db
      .update(agentTeamMembers)
      .set({ childKind: "pod-session", childId: inner.id, runId: null })
      .where(eq(agentTeamMembers.id, w.lead.id));
    const innerP = sessionPrincipal(inner, (await newTurn(inner.id, "person")).id);
    for (const go of act) await expect(go(innerP)).rejects.toMatchObject({ status: 403 });
    const other = await world();
    for (const go of act) await expect(go(other.p)).rejects.toMatchObject({ status: 404 });
    await expect(sessions.controllerSessionHistory(other.p, theirs.id, 10)).rejects.toMatchObject({
      status: 404,
    });
    expect(await teams.memberFor([theirs.id])).toBeNull();
    const [after] = await db
      .select()
      .from(interactiveSessions)
      .where(eq(interactiveSessions.id, theirs.id));
    expect(after.state).toBe("active");
    expect(
      await db.select().from(sessionChatTurns).where(eq(sessionChatTurns.sessionId, theirs.id)),
    ).toEqual([]);
  });

  it("says nothing of the machine to its owner's coordinator, or to a team", async () => {
    const w = await world();
    const theirs = await moved(w);
    const listed = await controller.listControllerSessions(w.p, { id: theirs.id });
    expect(listed).toHaveLength(1);
    const history = await sessions.controllerSessionHistory(w.p, theirs.id, 10);
    expect(JSON.stringify([listed, history])).not.toMatch(/private-laptop|private-folder/);

    // Leading a team, only what the person wrote in the pod is their request.
    await db.insert(sessionChatEvents).values({
      sessionId: theirs.id,
      logType: "user_message",
      content: "Split it in two",
      metadata: { frame: { type: "user_message", origin: "person" } },
    });
    const p = sessionPrincipal(theirs, (await newTurn(theirs.id, "person")).id);
    expect((await teams.callerOf(p))!.request).toBe("Split it in two");
  });

  it("still holds a member's words when a member's conversation was moved", async () => {
    const w = await world();
    const [host] = await db
      .insert(localHosts)
      .values({ userId: w.user.id, name: "M", hostname: "m", platform: "linux" } as never)
      .returning();
    const [terminal] = await db
      .insert(localTerminals)
      .values({
        hostId: host.id,
        userId: w.user.id,
        workspaceId: w.ws.id,
        title: "T",
        dir: "/work",
        command: "agent",
        spec: { kind: "agent", agent: "claude-code", mode: "interactive" },
        state: "exited",
        agentSessionId: randomUUID(),
      } as never)
      .returning();
    const from = { hostId: host.id, sessionId: terminal.agentSessionId! };
    const copy = await moved(w, from);
    expect(await isMembersWork(copy.id)).toBe(false);
    await controller.createControllerWork(w.p, job());
    const [m] = await membersOf(w.session.id);
    await db
      .update(agentTeamMembers)
      .set({ childKind: "local-terminal", childId: terminal.id, runId: null })
      .where(eq(agentTeamMembers.id, m.id));
    expect(await isMembersWork(copy.id)).toBe(true);
    // Resumed on the machine, and resumed again, it is still that conversation.
    let last = terminal;
    for (let i = 0; i < 2; i++) {
      const { id: _, ...same } = last;
      [last] = await db
        .insert(localTerminals)
        .values({ ...same, resumedFromTerminalId: last.id, agentSessionId: randomUUID() })
        .returning();
      expect(await isMembersWork(last.id)).toBe(true);
    }
    // The copy itself is the person's: no member, and none of its cost the team's.
    expect(await teams.memberFor([copy.id])).toBeNull();
    const turn = await newTurn(copy.id, "person");
    await recordSessionUsage(turn.id, copy.id, { success: true, costUsd: 9 });
    expect((await teams.teamSpend(m.teamId)).usd).toBe(0);
  });

  it("charges its team only for the turns the team's reports start", async () => {
    const w = await world();
    const lead = await moved(w);
    const first = await newTurn(lead.id, "person");
    await startTeam(sessionPrincipal(lead, first.id), plan(member("A")));
    const [m] = await membersOf(lead.id);
    await recordSessionUsage(first.id, lead.id, { success: true, costUsd: 3 });
    const report = await newTurn(lead.id, "team");
    await recordSessionUsage(report.id, lead.id, { success: true, costUsd: 0.5 });
    expect((await teams.teamSpend(m.teamId)).usd).toBe(0.5);
  });
});
