import { ALL_CONTROLLER_TOOL_NAMES } from "@optio/shared";
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi, afterEach } from "vitest";
import { eq, sql } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db } from "../db/client.js";
import {
  users,
  workspaceMembers,
  interactiveSessions,
  localHosts,
  localTerminals,
  localTerminalTranscripts,
  sessionToolApprovals,
  agentPods,
  sessionChatTurns,
} from "../db/schema.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import {
  createSession,
  appendSessionChatEvent,
  listSessionChatEvents,
} from "./interactive-session-service.js";
import {
  claimSessionTurn,
  enqueueSessionMessage,
  claimQueuedSessionTurn,
  finishSessionTurn,
  queuedSessionMessages,
} from "./session-turn-service.js";
import {
  controlControllerSession,
  controllerSessionHistory,
  controllerSubagents,
  controllerSubagentHistory,
  sendControllerSessionMessage,
} from "./controller-sessions.js";
import { listControllerSessions } from "./controller-service.js";
import { createControllerMcp } from "./controller-mcp.js";
import {
  issueControllerToken,
  validateControllerToken,
  type ControllerPrincipal,
} from "./controller-auth.js";
import { decideSessionApproval } from "./session-tool-approval.js";
import { sendToHost } from "./local-relay.js";
import * as localTerminalService from "./local-terminal-service.js";

vi.hoisted(() => {
  process.env.OPTIO_RUNTIME = "fake";
  process.env.OPTIO_ALLOW_FAKE_RUNTIME = "1";
});
vi.mock("./local-relay.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./local-relay.js")>()),
  sendToHost: vi.fn().mockResolvedValue(true),
}));
afterEach(() => vi.mocked(sendToHost).mockReset().mockResolvedValue(true));

async function setup() {
  const workspaceId = (await insertWorkspace()).id;
  const [user, other] = await db
    .insert(users)
    .values(
      ["owner", "other"].map((name) => ({
        provider: "github",
        externalId: randomUUID(),
        email: `${randomUUID()}@test.invalid`,
        displayName: name,
      })),
    )
    .returning();
  const caller = await createSession({
    title: "Optio",
    agentRuntime: "codex",
    workspaceId,
    userId: user.id,
  });
  const claim = await claimSessionTurn(caller.id, randomUUID(), "Continue existing work");
  if (!claim.accepted) throw new Error(claim.reason);
  const p: ControllerPrincipal = {
    actor: { userId: user.id, workspaceId, isAdmin: false },
    access: "manage",
    name: "Optio",
    run: { kind: "session-turn", sessionId: caller.id, id: claim.turn.id },
  };
  const target = await createSession({
    title: "Existing work",
    agentRuntime: "codex",
    workspaceId,
    userId: user.id,
  });
  return {
    p,
    target,
    other,
    caller,
    async close() {
      await finishSessionTurn(claim.turn.id, true);
    },
  };
}

async function local(p: ControllerPrincipal, kind = "agent") {
  const [host] = await db
    .insert(localHosts)
    .values({
      userId: p.actor.userId,
      workspaceId: p.actor.workspaceId,
      name: "Laptop",
      hostname: randomUUID(),
      platform: "darwin",
    })
    .returning();
  const [row] = await db
    .insert(localTerminals)
    .values({
      hostId: host.id,
      userId: p.actor.userId,
      workspaceId: p.actor.workspaceId,
      title: "Local conversation",
      dir: "/tmp",
      spec: { kind, agent: "codex" },
      state: "running",
    })
    .returning();
  return row;
}

describe("Controller interactive session tools", () => {
  it("scopes native children and paged transcripts to each owned session", async () => {
    const s = await setup();
    try {
      const terminal = await local(s.p);
      const { storeSubagent } = await import("./local-subagent-service.js");
      for (const id of [s.target.id, terminal.id]) {
        const agent = {
          id: "child",
          parentId: "parent",
          runtime: "codex",
          name: id,
          status: "completed",
          startedAt: null,
          lastActivityAt: null,
          entryCount: 2,
          toolCalls: 0,
          usage: null,
        };
        const entries = [1, 2].map((seq) => ({
          seq,
          role: "assistant",
          kind: "text",
          text: seq === 1 ? id : "x".repeat(2001),
          detail: null,
          toolName: null,
          toolUseId: null,
          isError: false,
          at: null,
        }));
        const batch = { agent, entries };
        if (id === terminal.id) await storeSubagent(terminal.hostId, id, batch);
        else
          await appendSessionChatEvent({
            sessionId: id,
            content: "Subagent",
            logType: "info",
            metadata: { frame: { type: "subagent", batch } },
          });
      }
      for (const id of [s.target.id, terminal.id]) {
        expect(await controllerSubagents(s.p, id, 0, 10)).toMatchObject({
          agents: [{ name: id, parentId: "parent" }],
          total: 1,
        });
        expect(await controllerSubagentHistory(s.p, id, "child", 0, 1)).toMatchObject({
          entries: [{ text: id }],
          nextAfter: 1,
        });
        expect(await controllerSubagentHistory(s.p, id, "child", 1, 1)).toMatchObject({
          entries: [{ seq: 2, truncated: true }],
          nextAfter: null,
        });
        for (const actor of [
          { ...s.p.actor, userId: s.other.id },
          { ...s.p.actor, workspaceId: randomUUID() },
        ]) {
          await expect(controllerSubagents({ ...s.p, actor }, id, 0, 10)).rejects.toMatchObject({
            status: 404,
          });
          await expect(
            controllerSubagentHistory({ ...s.p, actor }, id, "child", 0, 1),
          ).rejects.toMatchObject({ status: 404 });
        }
      }
    } finally {
      await s.close();
    }
  });

  it("queues into a busy harness conversation exactly once and discovers its input capability", async () => {
    const s = await setup();
    const active = await claimSessionTurn(s.target.id, randomUUID(), "Busy");
    if (!active.accepted) throw new Error(active.reason);
    try {
      const requestId = randomUUID();
      expect(
        await sendControllerSessionMessage(s.p, s.target.id, "Continue here", requestId),
      ).toMatchObject({ delivery: "queued", requestId });
      await sendControllerSessionMessage(s.p, s.target.id, "Continue here", requestId);
      expect(await queuedSessionMessages(s.target.id)).toEqual([
        {
          requestId,
          content: "Message from another agent:\n\nContinue here",
          origin: "agent",
        },
      ]);
      await expect(
        sendControllerSessionMessage(s.p, s.target.id, "Different", requestId),
      ).rejects.toMatchObject({ status: 409 });
      expect((await listControllerSessions(s.p, { id: s.target.id }))[0]).toMatchObject({
        canMessage: true,
        runTarget: "cluster",
        href: `/work/${s.target.id}`,
      });
    } finally {
      await finishSessionTurn(active.turn.id, true);
      await s.close();
    }
  });

  it("does not grant headless runs, read-only callers, other owners, other workspaces or self-input access", async () => {
    const s = await setup();
    try {
      const foreign = await createSession({
        agentRuntime: "codex",
        userId: s.other.id,
        workspaceId: s.p.actor.workspaceId,
      });
      const foreignLocal = await local({ ...s.p, actor: { ...s.p.actor, userId: s.other.id } });
      for (const id of [foreign.id, foreignLocal.id]) {
        await expect(
          controllerSessionHistory({ ...s.p, actor: { ...s.p.actor, isAdmin: true } }, id, 20),
        ).rejects.toMatchObject({ status: 404 });
        await expect(sendControllerSessionMessage(s.p, id, "hello")).rejects.toMatchObject({
          status: 404,
        });
      }
      await expect(
        controllerSessionHistory(
          { ...s.p, actor: { ...s.p.actor, workspaceId: null } },
          s.target.id,
          20,
        ),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        controllerSessionHistory({ ...s.p, run: undefined }, s.target.id, 20),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        sendControllerSessionMessage({ ...s.p, access: "read" }, s.target.id, "hi"),
      ).rejects.toMatchObject({ status: 403 });
      await expect(sendControllerSessionMessage(s.p, s.caller.id, "hi")).rejects.toMatchObject({
        status: 409,
      });
      expect(sendToHost).not.toHaveBeenCalled();
    } finally {
      await s.close();
    }
  });

  it("reads bounded recent history from ended pod and Local conversations but does not restart them", async () => {
    const s = await setup();
    try {
      for (const content of ["old", "new", "x".repeat(3000)])
        await appendSessionChatEvent({ sessionId: s.target.id, content, logType: "text" });
      await db
        .update(interactiveSessions)
        .set({ state: "ended" })
        .where(eq(interactiveSessions.id, s.target.id));
      const page = await controllerSessionHistory(s.p, s.target.id, 2);
      expect(page.hasEarlier).toBe(true);
      expect(page.entries.map((e) => e.text.length)).toEqual([3, 2000]);
      await expect(sendControllerSessionMessage(s.p, s.target.id, "hi")).rejects.toMatchObject({
        status: 409,
      });
      const terminal = await local(s.p);
      await db.insert(localTerminalTranscripts).values(
        [1, 2, 3].map((seq) => ({
          terminalId: terminal.id,
          seq,
          role: "assistant",
          kind: "text",
          text: `reply ${seq}`,
        })),
      );
      expect(await controllerSessionHistory(s.p, terminal.id, 2)).toMatchObject({
        hasEarlier: true,
        entries: [{ text: "reply 2" }, { text: "reply 3" }],
      });
      await db
        .update(localTerminals)
        .set({ state: "exited" })
        .where(eq(localTerminals.id, terminal.id));
      await expect(sendControllerSessionMessage(s.p, terminal.id, "hi")).rejects.toMatchObject({
        status: 409,
      });
    } finally {
      await s.close();
    }
  });

  it("uses the Local chat transport with separate text and Enter writes, rejecting offline and shell input", async () => {
    const s = await setup();
    try {
      const terminal = await local(s.p);
      expect(
        await sendControllerSessionMessage(s.p, terminal.id, "Continue the plan"),
      ).toMatchObject({ delivery: "sent" });
      expect(
        vi
          .mocked(sendToHost)
          .mock.calls.map(([, frame]) =>
            Buffer.from((frame as { dataB64: string }).dataB64, "base64").toString(),
          ),
      ).toEqual(["Continue the plan", "\r"]);
      vi.mocked(sendToHost).mockClear().mockResolvedValue(false);
      await expect(sendControllerSessionMessage(s.p, terminal.id, "next")).rejects.toMatchObject({
        status: 409,
        message: "Host is offline",
      });
      expect(sendToHost).toHaveBeenCalledTimes(1);
      const shell = await local(s.p, "shell");
      await expect(sendControllerSessionMessage(s.p, shell.id, "rm -rf .")).rejects.toMatchObject({
        status: 409,
      });
      await expect(
        sendControllerSessionMessage(s.p, terminal.id, "\u001b[A"),
      ).rejects.toMatchObject({ status: 400 });
      expect(sendToHost).toHaveBeenCalledTimes(1);
    } finally {
      await s.close();
    }
  });

  it("runs legacy pod chat through its existing runner, preserving persisted conversation and receipts", async () => {
    const s = await setup();
    try {
      const [pod] = await db
        .insert(agentPods)
        .values({
          pool: "repo",
          poolKey: randomUUID(),
          podName: "chat-pod",
          podId: "chat-pod",
          state: "ready",
        })
        .returning();
      await db
        .update(interactiveSessions)
        .set({ agentRuntime: null, podId: pod.id })
        .where(eq(interactiveSessions.id, s.target.id));
      const requestId = randomUUID();
      expect(
        await sendControllerSessionMessage(
          s.p,
          s.target.id,
          "Reply briefly [[mock:cost:0.01]]",
          requestId,
        ),
      ).toMatchObject({ delivery: "started", requestId });
      await expect
        .poll(
          async () =>
            (
              await db
                .select()
                .from(sessionChatTurns)
                .where(eq(sessionChatTurns.sessionId, s.target.id))
            )[0]?.state,
        )
        .toBe("completed");
      const history = await controllerSessionHistory(s.p, s.target.id, 30);
      expect(history.entries.some((e) => e.text.includes("Reply briefly"))).toBe(true);
      expect(history.entries.some((e) => e.type === "text")).toBe(true);
      await expect(
        sendControllerSessionMessage(
          s.p,
          s.target.id,
          "Reply briefly [[mock:cost:0.01]]",
          requestId,
        ),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      await s.close();
    }
  });

  it("offers one approval card and sends nothing before it is approved", async () => {
    const s = await setup();
    const server = createControllerMcp({
      ...s.p,
      sessionPolicy: { confirmWrites: true, enabledTools: [], origin: "person" },
    });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(
        ALL_CONTROLLER_TOOL_NAMES.filter(
          (n) => !n.endsWith("_instance_update") && !n.startsWith("motepost_"),
        )
          .map((n) => `optio_${n}`)
          .sort(),
      );
      const result = client.callTool({
        name: "optio_send_session_message",
        arguments: { id: s.target.id, body: "Proceed with the fix" },
      });
      let approvalId = "";
      await expect
        .poll(async () => {
          const rows = await db
            .select()
            .from(sessionToolApprovals)
            .where(eq(sessionToolApprovals.turnId, s.p.run!.id));
          approvalId = rows[0]?.id;
          return rows.length;
        })
        .toBe(1);
      expect(await queuedSessionMessages(s.target.id)).toHaveLength(0);
      await decideSessionApproval(s.caller.id, approvalId, true);
      expect((await result).isError).not.toBe(true);
      expect(await queuedSessionMessages(s.target.id)).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
      await s.close();
    }
  });
  it("exposes session reads but no writes to a read-only session, and no session tools to a headless caller", async () => {
    const s = await setup();
    try {
      for (const [p, expected] of [
        [
          { ...s.p, access: "read" as const },
          ["optio_list_subagents", "optio_get_subagent_history", "optio_get_session_history"],
        ],
        [{ ...s.p, run: undefined }, []],
      ] as const) {
        const server = createControllerMcp(p);
        const client = new Client({ name: "test", version: "1" });
        const [a, b] = InMemoryTransport.createLinkedPair();
        await server.connect(a);
        await client.connect(b);
        try {
          const names = (await client.listTools()).tools.map((t) => t.name);
          expect(
            names.filter(
              (n) =>
                n.includes("subagent") ||
                n === "optio_get_session_history" ||
                n === "optio_send_session_message",
            ),
          ).toEqual(expected);
        } finally {
          await client.close();
          await server.close();
        }
      }
    } finally {
      await s.close();
    }
  });
});

describe("Controller session pagination and controls", () => {
  it("pages older pod and Local history without repeating entries", async () => {
    const s = await setup();
    try {
      for (let i = 0; i < 5; i++)
        await appendSessionChatEvent({
          sessionId: s.target.id,
          stream: "stdout",
          logType: "text",
          content: `Message ${i}`,
        });
      const recent = await controllerSessionHistory(s.p, s.target.id, 2);
      expect(recent.entries.map((e) => e.text)).toEqual(["Message 3", "Message 4"]);
      const older = await controllerSessionHistory(s.p, s.target.id, 2, recent.nextBeforeSeq!);
      expect(older.entries.map((e) => e.text)).toEqual(["Message 1", "Message 2"]);
      const oldest = await controllerSessionHistory(s.p, s.target.id, 2, older.nextBeforeSeq!);
      expect(oldest.entries.map((e) => e.text)).toEqual(["Message 0"]);
      expect(oldest.nextBeforeSeq).toBeNull();
      const terminal = await local(s.p);
      await db.insert(localTerminalTranscripts).values(
        [1, 2, 3].map((seq) => ({
          terminalId: terminal.id,
          seq,
          role: "assistant",
          kind: "text",
          text: `Local ${seq}`,
        })),
      );
      const first = await controllerSessionHistory(s.p, terminal.id, 2);
      const last = await controllerSessionHistory(s.p, terminal.id, 2, first.nextBeforeSeq!);
      expect(last.entries.map((e) => e.text)).toEqual(["Local 1"]);
    } finally {
      await s.close();
    }
  });
  it("cancels queued pod input, interrupts active turns and ends only owned sessions", async () => {
    const s = await setup();
    try {
      const requestId = randomUUID();
      await sendControllerSessionMessage(s.p, s.target.id, "Queued", requestId);
      await controlControllerSession(s.p, s.target.id, "cancel_queued", requestId);
      expect(await queuedSessionMessages(s.target.id)).toEqual([]);
      await expect(
        controlControllerSession(s.p, s.target.id, "cancel_queued", requestId),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        controlControllerSession({ ...s.p, access: "read" }, s.target.id, "end"),
      ).rejects.toMatchObject({ status: 403 });
      await expect(controlControllerSession(s.p, s.caller.id, "end")).rejects.toMatchObject({
        status: 409,
      });
      await expect(
        controlControllerSession(
          { ...s.p, actor: { ...s.p.actor, userId: s.other.id, isAdmin: true } },
          s.target.id,
          "end",
        ),
      ).rejects.toMatchObject({ status: 404 });
      const turn = await claimSessionTurn(s.target.id, randomUUID(), "Working");
      if (!turn.accepted) throw new Error("claim failed");
      await controlControllerSession(s.p, s.target.id, "interrupt");
      expect(
        (await db.select().from(sessionChatTurns).where(eq(sessionChatTurns.id, turn.turn.id)))[0]
          .finishedAt,
      ).not.toBeNull();
      await controlControllerSession(s.p, s.target.id, "end");
      expect(
        (
          await db.select().from(interactiveSessions).where(eq(interactiveSessions.id, s.target.id))
        )[0].state,
      ).toBe("ended");
      await finishSessionTurn(turn.turn.id, false);
    } finally {
      await s.close();
    }
  });
  it("resumes a finished Local agent session as a new terminal, once, and refuses what the UI can't resume", async () => {
    const s = await setup();
    try {
      const terminal = await local(s.p);
      // The machine still offers the directory the session ran in.
      await db
        .update(localHosts)
        .set({ dirs: [{ path: "/tmp" }] })
        .where(eq(localHosts.id, terminal.hostId));
      await db
        .update(localTerminals)
        .set({ state: "exited", agentSessionId: "codex-session-1", title: "Fix the login" })
        .where(eq(localTerminals.id, terminal.id));
      // Before: a finished session only rejects input; resume is how to continue it.
      await expect(sendControllerSessionMessage(s.p, terminal.id, "hi")).rejects.toMatchObject({
        status: 409,
      });
      expect((await listControllerSessions(s.p, { id: terminal.id }))[0]).toMatchObject({
        canMessage: false,
        canResume: true,
      });
      await expect(
        controlControllerSession({ ...s.p, access: "read" }, terminal.id, "resume"),
      ).rejects.toMatchObject({ status: 403 });
      // A failed query is named, never quoted.
      const failed = await db.execute(sql`select ${"a-value\u0000"}::text`).catch((e: Error) => e);
      vi.spyOn(localTerminalService, "resumeTerminal").mockRejectedValueOnce(failed);
      await expect(controlControllerSession(s.p, terminal.id, "resume")).rejects.toThrow(
        /^Database query failed \(22021\)$/,
      );
      const first = await controlControllerSession(s.p, terminal.id, "resume");
      expect(first).toMatchObject({ accepted: true, reused: false });
      const resumedId = (first as { resumedId: string }).resumedId;
      expect(resumedId).not.toBe(terminal.id);
      const [resumed] = await db
        .select()
        .from(localTerminals)
        .where(eq(localTerminals.id, resumedId));
      expect(resumed).toMatchObject({
        hostId: terminal.hostId,
        dir: terminal.dir,
        userId: s.p.actor.userId,
        resumedFromTerminalId: terminal.id,
        title: "Fix the login",
      });
      expect(resumed.spec).toMatchObject({
        kind: "agent",
        agent: "codex",
        resumeSessionId: "codex-session-1",
      });
      // A second request while the resume is unfinished reuses it.
      expect(await controlControllerSession(s.p, terminal.id, "resume")).toMatchObject({
        resumedId,
        reused: true,
      });
      // A live session is messaged, never forked into a second agent process.
      const running = await local(s.p);
      await db
        .update(localTerminals)
        .set({ agentSessionId: "codex-session-2" })
        .where(eq(localTerminals.id, running.id));
      await expect(controlControllerSession(s.p, running.id, "resume")).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("finished"),
      });
      // Nothing to resume: no reported session id, a shell, a pod session, someone else's.
      const noId = await local(s.p);
      await db
        .update(localTerminals)
        .set({ state: "exited" })
        .where(eq(localTerminals.id, noId.id));
      await expect(controlControllerSession(s.p, noId.id, "resume")).rejects.toMatchObject({
        status: 409,
      });
      const shell = await local(s.p, "shell");
      await expect(controlControllerSession(s.p, shell.id, "resume")).rejects.toMatchObject({
        status: 409,
      });
      await expect(controlControllerSession(s.p, s.target.id, "resume")).rejects.toMatchObject({
        status: 409,
      });
      const foreign = await local({ ...s.p, actor: { ...s.p.actor, userId: s.other.id } });
      await db
        .update(localTerminals)
        .set({ state: "exited", agentSessionId: "theirs" })
        .where(eq(localTerminals.id, foreign.id));
      await expect(controlControllerSession(s.p, foreign.id, "resume")).rejects.toMatchObject({
        status: 404,
      });
    } finally {
      await s.close();
    }
  });
});

describe("Optio Agent instance preview", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function caller(assistant: boolean, local = false) {
    vi.stubEnv("OPTIO_UPDATE_CHECK", "false");
    vi.stubEnv("OPTIO_AUTH_DISABLED", String(local));
    const workspaceId = local ? null : (await insertWorkspace()).id;
    let ownerUserId: string | null = null;
    let loginSessionId: string | null = null;
    if (workspaceId) {
      const [user] = await db
        .insert(users)
        .values({
          provider: "github",
          externalId: randomUUID(),
          displayName: "Owner",
          email: randomUUID() + "@example.invalid",
          deploymentAdmin: true,
        })
        .returning();
      ownerUserId = user.id;
      const auth = await import("./session-service.js");
      const login = await auth.createSession("github", {
        externalId: user.externalId,
        email: user.email,
        displayName: user.displayName,
      });
      loginSessionId = auth.loginSessionId((await auth.validateSession(login.token))!)!;
      await db.insert(workspaceMembers).values({ userId: user.id, workspaceId, role: "admin" });
    }
    const session = await createSession({
      title: "Preview",
      assistant,
      agentRuntime: "codex",
      workspaceId,
      userId: ownerUserId ?? undefined,
      settings: { controllerAccess: "manage" },
    });
    await enqueueSessionMessage(session.id, randomUUID(), "Check for updates", {
      origin: "person",
      previewOrigin: { loginSessionId, localPreview: local },
    });
    const turn = await claimQueuedSessionTurn(session.id);
    if (!turn) throw new Error("Expected a queued turn");
    const token = await issueControllerToken({
      kind: "session-turn",
      id: turn.id,
      access: "manage",
      ownerUserId,
      workspaceId,
    });
    const principal = await validateControllerToken(token);
    if (!principal) throw new Error("Expected live session credential");
    return { principal, sessionId: session.id, token, turnId: turn.id };
  }

  async function tools(p: ControllerPrincipal, authorize?: () => Promise<boolean>) {
    const server = createControllerMcp(p, authorize);
    const client = new Client({ name: "preview", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    return {
      client,
      names: (await client.listTools()).tools
        .map((t) => t.name)
        .filter((name) => name.endsWith("_instance_update"))
        .sort(),
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }
  it.each([true, false])(
    "exposes the same read-only preview from an authorized assistant (local=%s)",
    async (local) => {
      const { principal, sessionId, turnId, token } = await caller(true, local);
      const mcp = await tools(principal);
      try {
        expect(mcp.names).toEqual(["optio_get_instance_update", "optio_plan_instance_update"]);
        const result = await mcp.client.callTool({
          name: "optio_plan_instance_update",
          arguments: {},
        });
        expect(result.isError).not.toBe(true);
        expect(await listSessionChatEvents(sessionId)).toHaveLength(0);
        const frame = (await listSessionChatEvents(sessionId, { includeInstanceUpdates: true })).at(
          -1,
        )?.metadata?.frame;
        expect(frame).toMatchObject({
          type: "action_result",
          instanceUpdate: { canApply: false, status: "disabled" },
        });
        expect(JSON.stringify(frame).includes("auth_disabled")).toBe(local);
        const approvals = await db
          .select()
          .from(sessionToolApprovals)
          .where(eq(sessionToolApprovals.turnId, turnId));
        expect(approvals).toHaveLength(0);
        if (!local) {
          await db
            .update(users)
            .set({ deploymentAdmin: false })
            .where(eq(users.id, principal.actor.userId!));
          const revoked = await validateControllerToken(token);
          expect(revoked?.sessionPolicy?.instancePreview).toBeFalsy();
        }
      } finally {
        await mcp.close();
        await finishSessionTurn(turnId, true);
      }
      expect(await validateControllerToken(token)).toBeNull();
    },
  );

  it("rejects ordinary sessions, PATs and tasks, honors the allowlist, and rechecks live access before saving", async () => {
    const other = await caller(false);
    const assistant = await caller(true);
    const { principal: p, sessionId } = assistant;
    try {
      for (const q of [
        other.principal,
        { ...p, run: undefined },
        { ...p, run: { kind: "work-run" as const, id: randomUUID() } },
        { ...p, sessionPolicy: { ...p.sessionPolicy!, enabledTools: ["list_work"] } },
      ]) {
        const mcp = await tools(q);
        try {
          expect(mcp.names).toEqual([]);
        } finally {
          await mcp.close();
        }
      }
      const revoked = await tools(p, async () => false);
      try {
        const result = await revoked.client.callTool({
          name: "optio_get_instance_update",
          arguments: {},
        });
        expect(result.isError).toBe(true);
        expect(
          await listSessionChatEvents(sessionId, { includeInstanceUpdates: true }),
        ).toHaveLength(0);
      } finally {
        await revoked.close();
      }
    } finally {
      await finishSessionTurn(assistant.turnId, true);
      await finishSessionTurn(other.turnId, true);
    }
  });
});
