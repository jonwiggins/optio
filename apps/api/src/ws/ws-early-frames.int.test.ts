/**
 * Every WebSocket route with auth ENABLED, against real Postgres + Redis:
 *
 *   - frames a client sends the moment its socket opens, before the server
 *     has authenticated it, are processed, in order (the daemon's `hello`,
 *     a viewer's first keystrokes, a chat prompt, a terminal resize);
 *   - a session-chat prompt sent right after `ready`, while the server is
 *     still replaying history, is processed too (both auth modes);
 *   - a client that leaves while the server is still authenticating it
 *     releases its connection slot and never gets a Redis subscriber, an
 *     exec, or Optio chat's one-conversation-per-user slot.
 *
 * The race is made deterministic with table locks: holding ACCESS EXCLUSIVE
 * on `api_keys` blocks authenticateWs's PAT lookup exactly like a slow
 * database, so every frame provably arrives before the handler could have
 * attached a listener. Before the fix (listeners attached after the awaits)
 * each of these frames was silently dropped.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ContainerRuntime } from "@optio/container-runtime";
import { db } from "../db/client.js";
import {
  interactiveSessions,
  localHosts,
  localTerminals,
  persistentAgents,
  prReviews,
  agentPods,
  sessionChatEvents,
  sessionChatTurns,
  taskEvents,
  taskLogs,
  users,
  workspaceMembers,
} from "../db/schema.js";
import { createApiKey } from "../services/api-key-service.js";
import {
  insertTask,
  insertRepo,
  insertWorkflow,
  insertWorkflowRun,
  insertWorkspace,
} from "../test-utils/integration/fixtures.js";
import {
  listenWsApp,
  WsTestClient,
  type WsFrame as Frame,
} from "../test-utils/integration/ws-client.js";
import { _getConnectionCounts } from "./ws-limits.js";
import { eventsWs } from "./events.js";
import { logStreamWs } from "./log-stream.js";
import { workflowRunLogStreamWs } from "./workflow-run-log-stream.js";
import { prReviewLogStreamWs } from "./pr-review-log-stream.js";
import { persistentAgentStreamWs } from "./persistent-agent-stream.js";
import { localDaemonWs } from "./local-daemon.js";
import { localTerminalStreamWs } from "./local-terminal-stream.js";
import { sessionChatWs } from "./session-chat.js";
import { sessionTerminalWs } from "./session-terminal.js";
import { optioChatWs } from "./optio-chat.js";
import { startSessionMessageWorker } from "../workers/session-message-worker.js";

// ─── Instrumentation ─────────────────────────────────────────────────────────

const hoisted = vi.hoisted(() => {
  // Before logger.ts is imported: keep the handlers' info logs out of the run.
  process.env.LOG_LEVEL ??= "warn";
  return {
    subscribers: { created: 0, disconnected: 0 },
    images: [] as string[],
    branches: [] as (string | undefined)[],
    agents: [] as Array<{ pod: string; script: string }>,
    shells: [] as Array<{
      pod: string;
      events: string[];
      closed: boolean;
      command: string[];
      stdout: PassThrough;
    }>,
  };
});

// Count Redis subscribers so a leaked one (created, never disconnected) shows.
vi.mock("../services/event-bus.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/event-bus.js")>();
  return {
    ...actual,
    createSubscriber: () => {
      hoisted.subscribers.created++;
      const sub = actual.createSubscriber();
      const disconnect = sub.disconnect.bind(sub);
      sub.disconnect = (...args: Parameters<typeof sub.disconnect>) => {
        hoisted.subscribers.disconnected++;
        return disconnect(...args);
      };
      return sub;
    },
  };
});

// Session chat execs play `claude -p` on the fake runtime; session terminal
// execs (tty) get a shell that records its stdin and resizes and stays open.
vi.mock("../services/container-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/container-service.js")>();
  const { FakeContainerRuntime } = await import("@optio/container-runtime");
  const fake = new FakeContainerRuntime();
  const runtime = {
    create: (...args: Parameters<ContainerRuntime["create"]>) => {
      hoisted.images.push(args[0].image);
      return fake.create(...args);
    },
    destroy: fake.destroy.bind(fake),
    startRun: (...args: Parameters<ContainerRuntime["startRun"]>) => {
      hoisted.agents.push({ pod: args[0].id, script: args[1].script });
      return fake.startRun(...args);
    },
    attachRun: fake.attachRun.bind(fake),
    killRun: fake.killRun.bind(fake),
    status: fake.status.bind(fake),
    exec: async (...args: Parameters<ContainerRuntime["exec"]>) => {
      if (args[1].join(" ") === "bash -s" && !args[2]?.tty) {
        const stdout = new PassThrough();
        const stdin = new Writable({
          write(chunk, _encoding, done) {
            hoisted.branches.push(String(chunk).match(/export OPTIO_REPO_BRANCH='([^']+)'/)?.[1]);
            stdout.end("OPTIO_CHECKOUT_READY\n");
            done();
          },
        });
        return { stdout, stdin, stderr: new PassThrough(), resize() {}, close() {} };
      }
      if (!args[2]?.tty) return fake.exec(...args);
      const stdout = new PassThrough();
      const shell = {
        pod: args[0].id,
        events: [] as string[],
        closed: false,
        command: args[1],
        stdout,
      };
      hoisted.shells.push(shell);
      const stderr = new PassThrough();
      return {
        stdin: new Writable({
          write(chunk: Buffer, _enc, cb) {
            shell.events.push(`stdin:${chunk.toString()}`);
            cb();
          },
        }),
        stdout,
        stderr,
        resize: (cols: number, rows: number) => shell.events.push(`resize:${cols}x${rows}`),
        close: () => {
          shell.closed = true;
          stdout.end();
          stderr.end();
        },
      };
    },
  };
  return { ...actual, getRuntime: () => runtime };
});

// Pod lifecycle stays in the fake runtime, just like the legacy chat execs.
vi.mock("../services/k8s-workload-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/k8s-workload-service.js")>()),
  isStatefulSetEnabled: () => false,
}));

// ─── Harness ─────────────────────────────────────────────────────────────────

let app: FastifyInstance;
let wsBase = "";
let token = "";
let userId = "";
let workspaceId = "";
let redis: Redis;
let messageWorker: ReturnType<typeof startSessionMessageWorker>;
const savedAuthDisabled = process.env.OPTIO_AUTH_DISABLED;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | Promise<T>, label: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(20);
  }
}

const openConnections = () => [..._getConnectionCounts().values()].reduce((a, b) => a + b, 0);

/**
 * Hold ACCESS EXCLUSIVE on a table until release(): every query touching it
 * (authenticateWs's PAT lookup on `api_keys`, the chat history replay on
 * `session_chat_events`) blocks meanwhile.
 */
async function lockTable(table: "api_keys" | "session_chat_events") {
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let acquired!: () => void;
  const isAcquired = new Promise<void>((r) => (acquired = r));
  const tx = sql.begin(async (t) => {
    await t.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    acquired();
    await released;
  });
  await isAcquired;
  return {
    release: async () => {
      release();
      await tx;
      await sql.end();
    },
  };
}

/** A client of this file's app, authenticated with the test PAT unless `auth: false`. */
class Client extends WsTestClient {
  constructor(path: string, opts: { auth?: boolean; onOpen?: (c: Client) => void } = {}) {
    super(`${wsBase}${path}`, {
      token: opts.auth === false ? undefined : token,
      onOpen: opts.onOpen,
    });
  }
}

/** The daemon side of a paired machine: a Client that remembers frame order. */
async function connectDaemon(hostId: string, terminalIds: string[]): Promise<Client> {
  const daemon = new Client("/ws/local/daemon", {
    onOpen: (c) => {
      c.send({
        type: "hello",
        hostId,
        daemonVersion: "0.0.0-it",
        dirs: [{ path: "/tmp/it" }],
        terminals: terminalIds.map((terminalId) => ({ terminalId, running: true })),
        claudeCredentials: false,
      });
      c.send({ type: "ping" });
    },
  });
  await daemon.next((f) => f.type === "pong");
  return daemon;
}

async function seedLocal() {
  const [host] = await db
    .insert(localHosts)
    .values({
      userId,
      workspaceId,
      name: "it laptop",
      hostname: `it-${randomBytes(3).toString("hex")}`,
      platform: "darwin",
      dirs: [{ path: "/tmp/it" }],
    })
    .returning();
  const [terminal] = await db
    .insert(localTerminals)
    .values({
      hostId: host.id,
      userId,
      workspaceId,
      title: "it shell",
      dir: "/tmp/it",
      spec: { kind: "shell" },
      state: "running",
      startedAt: new Date(),
    })
    .returning();
  return { host, terminal };
}

async function seedSession(opts: { userId: string | null; history?: string[] }) {
  const repoUrl = `https://github.com/it-org/ws-${randomBytes(3).toString("hex")}`;
  const [pod] = await db
    .insert(agentPods)
    .values({
      pool: "repo",
      poolKey: repoUrl,
      workspaceId,
      podName: "it-pod",
      podId: "it-pod",
      state: "ready",
    })
    .returning();
  const [session] = await db
    .insert(interactiveSessions)
    .values({
      repoUrl,
      userId: opts.userId,
      workspaceId: opts.userId ? workspaceId : null,
      branch: "session/it/1",
      worktreePath: "/workspace/sessions/it",
      podId: pod.id,
    })
    .returning();
  for (const content of opts.history ?? []) {
    await db.insert(sessionChatEvents).values({ sessionId: session.id, content, logType: "text" });
  }
  return session;
}

beforeAll(async () => {
  process.env.OPTIO_AUTH_DISABLED = "false";

  const ws = await insertWorkspace();
  workspaceId = ws.id;
  const [user] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: `ws-it-${randomBytes(4).toString("hex")}`,
      email: "ws@early.it",
      displayName: "WS early",
      defaultWorkspaceId: ws.id,
    })
    .returning();
  userId = user.id;
  await db.insert(workspaceMembers).values({ workspaceId, userId, role: "member" });
  token = (await createApiKey(userId, "ws early frames")).token;

  ({ app, wsBase } = await listenWsApp([
    eventsWs,
    logStreamWs,
    workflowRunLogStreamWs,
    prReviewLogStreamWs,
    persistentAgentStreamWs,
    localDaemonWs,
    localTerminalStreamWs,
    sessionChatWs,
    sessionTerminalWs,
    optioChatWs,
  ]));
  redis = new Redis(process.env.REDIS_URL!);
  messageWorker = startSessionMessageWorker();
});

afterAll(async () => {
  await messageWorker?.close();
  await app?.close();
  redis?.disconnect();
  if (savedAuthDisabled === undefined) delete process.env.OPTIO_AUTH_DISABLED;
  else process.env.OPTIO_AUTH_DISABLED = savedAuthDisabled;
});

// ─── Frames sent before auth completes ───────────────────────────────────────

describe("frames sent the instant the socket opens (auth enabled)", () => {
  it("local daemon: hello and ping are handled once the PAT lookup finishes", async () => {
    const { host, terminal } = await seedLocal();
    const lock = await lockTable("api_keys");
    const daemon = new Client("/ws/local/daemon", {
      onOpen: (c) => {
        c.send({
          type: "hello",
          hostId: host.id,
          daemonVersion: "0.0.0-it",
          dirs: [{ path: "/tmp/it" }],
          terminals: [{ terminalId: terminal.id, running: true }],
          claudeCredentials: false,
        });
        c.send({ type: "ping" });
      },
    });
    await daemon.opened;
    await sleep(150);
    expect(daemon.frames).toEqual([]); // still authenticating: nothing handled yet

    await lock.release();
    await daemon.next((f) => f.type === "pong");
    const [row] = await db.select().from(localHosts).where(eq(localHosts.id, host.id));
    expect(row.state).toBe("online");
    await daemon.close();
  });

  it("local terminal stream: the first resize and keystrokes reach the daemon, after attach", async () => {
    const { host, terminal } = await seedLocal();
    const daemon = await connectDaemon(host.id, [terminal.id]);

    const lock = await lockTable("api_keys");
    const viewer = new Client(`/ws/local/terminals/${terminal.id}/stream`, {
      onOpen: (c) => {
        c.send({ type: "resize", cols: 132, rows: 40 });
        c.send({ type: "input", data: "echo early\r" });
      },
    });
    await viewer.opened;
    await sleep(150);
    await lock.release();

    await viewer.next((f) => f.type === "status" && f.state === "running");
    const attach = await daemon.next((f) => f.type === "attach");
    const resize = await daemon.next((f) => f.type === "resize");
    const input = await daemon.next((f) => f.type === "input");
    expect(attach.terminalId).toBe(terminal.id);
    expect(resize).toMatchObject({ terminalId: terminal.id, cols: 132, rows: 40 });
    expect(Buffer.from(input.dataB64, "base64").toString()).toBe("echo early\r");

    await viewer.close();
    await daemon.close();
  });

  it("optio chat: a prompt sent on open is answered", async () => {
    const lock = await lockTable("api_keys");
    const chat = new Client("/ws/optio/chat", {
      onOpen: (c) => c.send({ type: "message", content: "list my tasks" }),
    });
    await chat.opened;
    await sleep(150);
    expect(chat.frames).toEqual([]);
    await lock.release();

    try {
      await chat.next((f) => f.type === "status" && f.status === "ready");
      await chat.next((f) => f.type === "status" && f.status === "thinking");
      await chat.next((f) => f.type === "text" && f.content.includes("Mock agent handled"));
      await chat.next((f) => f.type === "status" && f.status === "ready");
    } finally {
      await chat.close();
    }
  });

  it("stops the exact orphaned turn even without a Redis terminal hint", async () => {
    const { createSession, endSession } =
      await import("../services/interactive-session-service.js");
    const { recoverSessionTurns } = await import("../services/session-turn-service.js");
    const { sessionPod } = await import("../services/session-pod.js");
    const { getRuntime } = await import("../services/container-service.js");
    const session = await createSession({
      userId,
      workspaceId,
      agentRuntime: "codex",
      repoUrl: "https://github.com/it-org/orphan",
    });
    await sessionPod(session, undefined, "turn");
    const [turn] = await db
      .insert(sessionChatTurns)
      .values({ sessionId: session.id, requestId: randomUUID(), promptHash: "x", state: "running" })
      .returning();
    const kill = vi.spyOn(getRuntime(), "killRun").mockResolvedValueOnce(true);
    try {
      await recoverSessionTurns();
      expect(kill).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          runId: turn.id,
          signal: "TERM",
          runDir: expect.stringContaining(turn.id),
        }),
      );
    } finally {
      kill.mockRestore();
      await endSession(session.id);
    }
  });
  it("recovers native attention on reconnect and records only sanitized output after verified completion", async () => {
    const { createSession, endSession, listSessionChatEvents } =
      await import("../services/interactive-session-service.js");
    const { runHarnessSession } = await import("../services/session-harness-service.js");
    const { claimSessionTurn, latestSessionTurn } =
      await import("../services/session-turn-service.js");
    const { getRuntime } = await import("../services/container-service.js");
    vi.stubEnv("OPTIO_AGENT_TERMINAL", "true");
    const session = await createSession({
      userId,
      workspaceId,
      agentRuntime: "claude-code",
      repoUrl: "https://github.com/it-org/pty",
    });
    const rt = getRuntime();
    const start = vi.spyOn(rt, "startRun").mockResolvedValueOnce({ pid: 123, output: "" });
    const output = new PassThrough();
    const attach = vi.spyOn(rt, "attachRun").mockResolvedValueOnce({
      output,
      exit: Promise.resolve({ kind: "exited", code: 0 }),
      close() {},
    });
    const path = "/ws/sessions/" + session.id + "/chat";
    const chat = new Client(path);
    let again: InstanceType<typeof Client> | undefined;
    let running: Promise<unknown> | undefined;
    try {
      await chat.next((f) => f.type === "status");
      const asked = "check the project";
      const claim = await claimSessionTurn(session.id, randomUUID(), asked, "person");
      if (!claim.accepted) throw new Error(claim.reason);
      running = runHarnessSession(session.id, asked, claim.turn.requestId, claim.turn);
      output.write('{"type":"working"}\n{"type":"needs_input"}\n');
      const blocked = await chat.next(
        (f) => f.type === "agent_terminal" && f.state === "needs_input",
      );
      expect(start.mock.calls[0][1].script).toContain(
        'terminal.mjs" claude-code ' + blocked.turnId,
      );
      await chat.close();
      again = new Client(path);
      await again.next(
        (f) =>
          f.type === "agent_terminal" && f.turnId === blocked.turnId && f.state === "needs_input",
      );
      output.end(
        '{"type":"working"}\n{"type":"tool_use","text":"private-tool"}\n{"type":"tool_result","text":"private-tool"}\n{"type":"text","text":"Verified reply"}\n{"type":"done","inputTokens":12,"outputTokens":3,"model":"gpt-6.3-astra"}\n',
      );
      await running;
      await again.next((f) => f.type === "agent_terminal" && f.state === "ended");
      const saved = await listSessionChatEvents(session.id);
      expect(saved.map((e) => e.content)).toEqual([
        "check the project",
        "Running a tool",
        "Tool returned a result",
        "Verified reply\n",
      ]);
      expect(JSON.stringify([saved, again.frames])).not.toContain("private-tool");
      expect(await latestSessionTurn(session.id)).toMatchObject({
        state: "completed",
        usage: { inputTokens: 12, outputTokens: 3, costBasis: "estimated" },
      });
    } finally {
      output.end();
      await running;
      await again?.close();
      await chat.close();
      start.mockRestore();
      attach.mockRestore();
      vi.unstubAllEnvs();
      await endSession(session.id);
    }
  });
  it("shows safe tool activity without tool input, output or credentials in live or saved chat", async () => {
    const { createSession, endSession, listSessionChatEvents } =
      await import("../services/interactive-session-service.js");
    const { runHarnessSession } = await import("../services/session-harness-service.js");
    const { getRuntime } = await import("../services/container-service.js");
    const { storeSecret } = await import("../services/secret-service.js");
    const secret = "synthetic-" + randomBytes(16).toString("hex");
    await storeSecret("GITHUB_TOKEN", secret, "user", null, userId);
    const session = await createSession({
      userId,
      workspaceId,
      agentRuntime: "claude-code",
      repoUrl: "https://github.com/it-org/secret",
    });
    const runtime = getRuntime();
    const original = runtime.attachRun.bind(runtime);
    const spy = vi.spyOn(runtime, "attachRun").mockImplementationOnce(async (...args) => {
      const attachment = await original(...args);
      const output = new PassThrough();
      output.write(
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "id", name: "Bash", input: { command: `echo ${secret}` } },
            ],
          },
        }) + "\n",
      );
      output.write(
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "id", content: secret }] },
        }) + "\n",
      );
      attachment.output.pipe(output);
      return { ...attachment, output };
    });
    const chat = new Client(`/ws/sessions/${session.id}/chat`);
    try {
      await chat.next((f) => f.type === "status");
      await runHarnessSession(session.id, "check the project");
      expect(hoisted.agents.at(-1)?.script).toContain(secret);
      await chat.next((f) => f.event?.type === "tool_result");
      expect(JSON.stringify(chat.frames)).not.toContain(secret);
      const saved = await listSessionChatEvents(session.id);
      expect(saved.some((e) => e.logType === "tool_use")).toBe(true);
      expect(saved.some((e) => e.logType === "tool_result")).toBe(true);
      expect(JSON.stringify(saved)).not.toContain(secret);
    } finally {
      spy.mockRestore();
      await chat.close();
      await endSession(session.id);
    }
  });

  it.each(["budget", "cancel"])(
    "keeps the saved draft after %s without offering Start again",
    async (mode) => {
      const { createSession, endSession } =
        await import("../services/interactive-session-service.js");
      const budgets = await import("../services/usage-budget-service.js");
      const spy = vi.spyOn(budgets, "usageBudgetHold").mockResolvedValue("Usage budget reached");
      if (mode === "cancel") await messageWorker.close();
      const initialPrompt = "inspect webhook retries";
      const session = await createSession({
        userId,
        workspaceId,
        agentRuntime: "claude-code",
        repoUrl: "https://github.com/it-org/blocked",
        initialPrompt,
      });
      const path = `/ws/sessions/${session.id}/chat`;
      const chat = new Client(path);
      const before = hoisted.agents.length;
      try {
        await chat.next((f) => f.savedPrompt === initialPrompt);
        chat.send({ type: "start" });
        if (mode === "cancel") {
          await chat.next((f) => f.type === "queue" && f.messages.length === 1);
          chat.send({ type: "cancel_queued", requestId: session.id });
          expect(
            (await chat.next((f) => f.type === "queue" && !f.messages.length)).cancelledStart,
          ).toBe(true);
        } else {
          expect((await chat.next((f) => f.type === "status" && f.blocked)).recoverStart).toBe(
            true,
          );
        }
        await chat.close();
        const again = new Client(path);
        try {
          const status = await again.next((f) => f.type === "status");
          expect(status.recoverStart).toBe(true);
          expect(status.savedPrompt).toBeUndefined();
          expect((await again.next((f) => f.type === "queue")).messages).toEqual([]);
          expect(hoisted.agents.length).toBe(before);
        } finally {
          await again.close();
        }
      } finally {
        spy.mockRestore();
        await chat.close();
        await endSession(session.id);
        if (mode === "cancel") messageWorker = startSessionMessageWorker();
      }
    },
  );

  it("starts once across two real chat sockets and opens a shell in the running agent pod", async () => {
    const { createSession, endSession } =
      await import("../services/interactive-session-service.js");
    const prompt = "inspect the retry handler [[mock:ticks:12:100]]";
    const session = await createSession({
      userId,
      workspaceId,
      repoUrl: "https://github.com/it-org/agent",
      agentRuntime: "claude-code",
      initialPrompt: prompt,
    });
    const chat = new Client(`/ws/sessions/${session.id}/chat`);
    const other = new Client(`/ws/sessions/${session.id}/chat`);
    const before = hoisted.agents.length;
    try {
      await Promise.all([chat, other].map((c) => c.next((f) => f.savedPrompt === prompt)));
      chat.send({ type: "start" });
      await chat.next((f) => f.type === "status" && f.provisioning === true);
      other.send({ type: "start" });
      await chat.next(
        (f) => f.type === "status" && f.status === "thinking" && f.provisioning === false,
      );
      const shell = new Client(`/ws/sessions/${session.id}/terminal?terminal=1`);
      try {
        await shell.next((f) => f.type === "terminal_ready");
        expect(hoisted.agents[before].pod).toEqual(hoisted.shells.at(-1)?.pod);
        expect(hoisted.agents[before].script).toContain("cd '/workspace/repo'");
        expect(hoisted.agents[before].script).toContain("flock -w 120 8");
        expect(hoisted.agents[before].script.split(prompt)).toHaveLength(2);
        await chat.next((f) => f.type === "chat_event" && f.event.content.includes("tick 12"));
        await chat.next((f) => f.type === "status" && f.status === "ready");
        expect(hoisted.agents).toHaveLength(before + 1);
      } finally {
        await shell.close();
      }
    } finally {
      await Promise.all([chat.close(), other.close()]);
      await endSession(session.id);
    }
  });

  it("agent-first: two panes and a reconnect use the same private checkout before the first turn", async () => {
    const { createSession, endSession, getSession } =
      await import("../services/interactive-session-service.js");
    const options = {
      workspaceId,
      userId,
      repoUrl: "https://github.com/it-org/repo",
      agentRuntime: "codex",
      repoBranch: 'feature/"$(touch-danger)',
      initialPrompt: "review my changes",
    };
    const session = await createSession(options);
    const other = await createSession(options);
    expect(session.podId).toBeNull();
    const before = hoisted.shells.length;
    const open = (id: string, pane = 1) =>
      new Client(`/ws/sessions/${id}/terminal?terminal=${pane}`);
    const first = open(session.id);
    const second = open(session.id, 2);
    // The mobile apps name no pane: they get the first shell, and no control frame.
    const separate = new Client(`/ws/sessions/${other.id}/terminal`);
    try {
      const ready = (client: Client) => client.next((f) => f.type === "terminal_ready", 10000);
      await Promise.all([first, second].map(ready));
      await waitFor(
        () =>
          hoisted.shells
            .slice(before)
            .some((s) => s.command.join(" ").includes(`session-${other.id}-terminal-1`)),
        "the first shell without a pane name",
      );
      expect(separate.frames.some((f) => f.type === "terminal_ready")).toBe(false);
      const podId = (await getSession(session.id))!.podId;
      expect(podId).toBeTruthy();
      expect((await getSession(other.id))!.podId).not.toBe(podId);
      await first.close();
      const again = open(session.id);
      try {
        await ready(again);
        expect((await getSession(session.id))!.podId).toBe(podId);
        const commands = hoisted.shells.slice(before).map((s) => s.command.join(" "));
        expect(commands.filter((s) => s.includes(`session-${session.id}-terminal-1`))).toHaveLength(
          2,
        );
        for (const script of commands) {
          expect(script).toContain("/workspace/repo");
          expect(script).not.toMatch(/worktree add|touch-danger|OPTIO_PROMPT|GITHUB_TOKEN/);
        }
        await endSession(session.id);
        await Promise.all([again.closed, second.closed]);
        expect((await open(session.id).next((f) => !!f.error)).error).toMatch(/not active/);
      } finally {
        await again.close();
      }
    } finally {
      await Promise.all([first.close(), second.close(), separate.close()]);
      await endSession(other.id);
    }
  });

  it.each([true, false])(
    "agent terminal attaches to exactly one live turn and never scans its output (auth disabled=%s)",
    async (disabled) => {
      const { createSession, endSession, getSession } =
        await import("../services/interactive-session-service.js");
      const { sessionPod } = await import("../services/session-pod.js");
      const { claimSessionTurn, finishSessionTurn, requestTurnInterrupt, broadcastSessionChat } =
        await import("../services/session-turn-service.js");
      vi.stubEnv("OPTIO_AUTH_DISABLED", String(disabled));
      vi.stubEnv("OPTIO_AGENT_TERMINAL", "true");
      const session = await createSession({
        userId: disabled ? undefined : userId,
        workspaceId: disabled ? null : workspaceId,
        repoUrl: "https://github.com/it-org/tty",
        agentRuntime: "codex",
      });
      const claim = await claimSessionTurn(session.id, randomUUID(), "inspect the checkout");
      if (!claim.accepted) throw new Error(claim.reason);
      const turnId = claim.turn.id;
      const path = `/ws/sessions/${session.id}/terminal?terminal=agent`;
      const open = () => new Client(`${path}&turnId=${turnId}`);
      const before = hoisted.shells.length;
      const checkouts = hoisted.branches.length;
      try {
        expect((await new Client(path).closed).code).toBe(4400);
        expect((await new Client(path + "&turnId=other").closed).code).toBe(4400);
        await open().closed;
        expect((await getSession(session.id))?.podId).toBeNull();
        const pod = await sessionPod(session, undefined, "turn");
        await new Client(path + "&turnId=" + randomUUID()).closed;
        vi.stubEnv("OPTIO_AGENT_TERMINAL", "false");
        await open().closed;
        expect(hoisted.shells.length).toBe(before);
        vi.stubEnv("OPTIO_AGENT_TERMINAL", "true");
        const first = open();
        await first.next((f) => f.type === "terminal_ready");
        const tty = hoisted.shells[before];
        expect(tty.command.join(" ")).toContain(`tmux -L optio-agent-${turnId} -N`);
        expect(tty.command.join(" ")).toContain("prefix2 None ; attach-session -E -t =agent");
        // tmux fails this once the tables are gone, and the attach with it.
        expect(tty.command.join(" ")).not.toContain("unbind-key");
        expect(tty.command.join(" ")).not.toMatch(/new-session|checkout|bash/);
        expect(hoisted.branches.length).toBe(checkouts);
        first.send({ type: "resize", cols: 120, rows: 40 });
        first.ws.send("yes");
        await waitFor(() => tty.events.length === 2, "interactive input");
        expect(tty.events).toEqual(["resize:120x40", "stdin:yes"]);
        const raw = "https://github.com/it-org/tty/pull/1234";
        const redraw = new Promise<string>((resolve) => {
          first.ws.onmessage = (e) => resolve(Buffer.from(e.data).toString());
        });
        tty.stdout.write(raw + "\n");
        expect(await redraw).toContain(raw);
        broadcastSessionChat(session.id, { type: "agent_terminal", turnId, state: "ended" });
        await first.closed;
        await waitFor(() => tty.closed, "client detached at turn end");
        const again = open();
        await again.next((f) => f.type === "terminal_ready");
        expect(hoisted.shells[before + 1].pod).toBe(tty.pod);
        expect((await getSession(session.id))?.links).toEqual([]);
        if (disabled) {
          await requestTurnInterrupt(session.id, turnId);
        } else {
          const { createRepo, updateRepo } = await import("../services/repo-service.js");
          const repo = await createRepo({
            fullName: "it-org/tty",
            repoUrl: session.repoUrl,
            workspaceId,
          });
          await updateRepo(repo.id, { networkPolicy: "restricted" });
        }
        again.ws.send("must not reach terminal");
        expect((await again.closed).code).toBe(4403);
        expect(hoisted.shells[before + 1].events).toEqual([]);
        await open().closed;
        expect(hoisted.shells.length).toBe(before + 2);
        expect((await getSession(session.id))?.podId).toBe(pod.id);
      } finally {
        await finishSessionTurn(turnId, false);
        await endSession(session.id);
        vi.unstubAllEnvs();
      }
    },
  );

  it("denies viewer, cross-workspace, non-owner, assistant and repo-less shells before provisioning", async () => {
    const { createSession, getSession } =
      await import("../services/interactive-session-service.js");
    const [other] = await db
      .insert(users)
      .values({
        provider: "github",
        externalId: `other-${randomBytes(6).toString("hex")}`,
        email: "viewer@early.it",
        displayName: "Viewer",
        defaultWorkspaceId: workspaceId,
      })
      .returning();
    await db.insert(workspaceMembers).values({ userId: other.id, workspaceId, role: "viewer" });
    const viewerToken = (await createApiKey(other.id, "viewer test")).token;
    const opts = {
      workspaceId,
      userId,
      repoUrl: "https://github.com/it-org/agent",
      agentRuntime: "codex",
    };
    const owner = await createSession({ ...opts, userId: other.id });
    const before = hoisted.shells.length;
    const viewer = new WsTestClient(`${wsBase}/ws/sessions/${owner.id}/terminal?terminal=1`, {
      token: viewerToken,
    });
    expect((await viewer.closed).code).toBe(4403);
    const agentPath = (id: string) =>
      `/ws/sessions/${id}/terminal?terminal=agent&turnId=${randomUUID()}`;
    const viewerAgent = new WsTestClient(wsBase + agentPath(owner.id), { token: viewerToken });
    expect((await viewerAgent.closed).code).toBe(4403);
    for (const session of [
      owner,
      await createSession({ ...opts, workspaceId: (await insertWorkspace()).id }),
      await createSession({ ...opts, assistant: true }),
      await createSession({ ...opts, repoUrl: undefined }),
    ]) {
      const client = new Client(`/ws/sessions/${session.id}/terminal?terminal=1`);
      expect((await client.closed).code).toBe(4403);
      expect((await new Client(agentPath(session.id)).closed).code).toBe(4403);
      expect((await getSession(session.id))!.podId).toBeNull();
    }
    expect(hoisted.shells.length).toBe(before);
  });

  it("session terminal: the first resize and keystrokes reach the shell, in order", async () => {
    const session = await seedSession({ userId });
    const lock = await lockTable("api_keys");
    const shellsBefore = hoisted.shells.length;
    const term = new Client(`/ws/sessions/${session.id}/terminal`, {
      onOpen: (c) => {
        c.send({ type: "resize", cols: 120, rows: 36 });
        c.ws.send("ls -la\n");
      },
    });
    await term.opened;
    await sleep(150);
    await lock.release();

    const shell = await waitFor(() => hoisted.shells[shellsBefore], "the session shell");
    await waitFor(() => shell.events.length >= 2, "early frames at the shell");
    expect(shell.events).toEqual(["resize:120x36", "stdin:ls -la\n"]);
    await term.close();
    await waitFor(() => shell.closed, "shell closed with the socket");
  });

  it("session terminal panes use separate shells in the same pod and reject arbitrary pane names", async () => {
    const session = await seedSession({ userId });
    const before = hoisted.shells.length;
    const main = new Client(`/ws/sessions/${session.id}/terminal`);
    const second = new Client(`/ws/sessions/${session.id}/terminal?terminal=1`);
    await Promise.all([main.opened, second.opened]);
    await waitFor(() => hoisted.shells.length === before + 2, "both independent shells");
    const scripts = hoisted.shells.slice(before).map((s) => s.command.join(" "));
    expect(scripts.some((s) => s.includes(`-s 'session-${session.id}'`))).toBe(true);
    expect(scripts.some((s) => s.includes(`-s 'session-${session.id}-terminal-1'`))).toBe(true);
    expect(scripts.some((s) => s.includes("#{pane_current_path}"))).toBe(true);
    await Promise.all([main.close(), second.close()]);
    const invalid = new Client(`/ws/sessions/${session.id}/terminal?terminal=another-session`);
    await invalid.opened;
    await waitFor(() => invalid.ws.readyState === WebSocket.CLOSED, "invalid pane rejected");
    expect(hoisted.shells.length).toBe(before + 2);
  });

  it("session chat: a prompt sent on open runs after the history replay", async () => {
    const session = await seedSession({ userId, history: ["earlier reply", "another reply"] });
    const lock = await lockTable("api_keys");
    const chat = new Client(`/ws/sessions/${session.id}/chat`, {
      onOpen: (c) => c.send({ type: "message", content: "what changed?" }),
    });
    await chat.opened;
    await sleep(150);
    await lock.release();

    await chat.next((f) => f.type === "status" && f.status === "ready");
    const replayed = [
      await chat.next((f) => f.type === "chat_event"),
      await chat.next((f) => f.type === "chat_event"),
    ];
    expect(replayed.map((f) => [f.catchUp, f.event.content])).toEqual([
      [true, "earlier reply"],
      [true, "another reply"],
    ]);
    expect(await chat.next((f) => f.type === "history_done")).toEqual({
      type: "history_done",
      count: 2,
    });
    await chat.next((f) => f.type === "status" && f.status === "thinking");
    const live = await chat.next((f) => f.type === "chat_event");
    expect(live.catchUp).toBeUndefined();
    await chat.next((f) => f.type === "status" && f.status === "idle");
    await chat.close();
  });
});

describe("repository policy on interactive agent sessions", () => {
  for (const authDisabled of [true, false]) {
    it.each([{ networkPolicy: "restricted" }, { secretProxy: true }])(
      `blocks new and reused shells and agent turns with auth ${authDisabled ? "disabled" : "enabled"} and %j`,
      async (policy) => {
        const { createRepo, getDefaultWorkspaceId, updateRepo } =
          await import("../services/repo-service.js");
        const { createWork } = await import("../services/work-write-service.js");
        const { workActor } = await import("../services/work-ownership.js");
        const { endSession, getSession, listSessionChatEvents } =
          await import("../services/interactive-session-service.js");
        const { runHarnessSession } = await import("../services/session-harness-service.js");
        const { resolveImage } = await import("../services/repo-pool-service.js");
        const fullName = `it-org/policy-${randomBytes(4).toString("hex")}`;
        const repoUrl = `https://github.com/${fullName}`;
        const path = (id: string) => `/ws/sessions/${id}/terminal?terminal=1`;
        const sessions: string[] = [];
        process.env.OPTIO_AUTH_DISABLED = String(authDisabled);
        try {
          const actor = authDisabled
            ? workActor({} as FastifyRequest)
            : { workspaceId, userId, isAdmin: false };
          const repo = await createRepo({
            fullName,
            repoUrl,
            workspaceId: actor.workspaceId,
            defaultBranch: "stable",
          });
          await updateRepo(repo.id, { imagePreset: "python" });
          // Registration chooses Default even when the Work actor is unscoped.
          // A legacy NULL registration cannot override it. A named workspace
          // must use only its own row, even when Default has the same URL.
          const defaultId = await getDefaultWorkspaceId();
          expect(defaultId).toBeTruthy();
          expect(repo.workspaceId).toBe(authDisabled ? defaultId : workspaceId);
          await insertRepo({
            repoUrl,
            workspaceId: authDisabled ? null : defaultId,
            defaultBranch: "other",
          });
          const make = async () => {
            const created = await createWork(
              {
                name: "Check repository policy",
                when: { type: "manual" },
                where: { runTarget: "cluster", repoUrl },
                who: { runtime: "claude-code" },
                what: { prompt: "check this repo" },
                then: "waits-for-me",
              },
              actor,
            );
            sessions.push(created.id);
            expect((await getSession(created.id))?.workspaceId).toBe(
              authDisabled ? null : workspaceId,
            );
            return created.id;
          };
          const warm = await make();
          const opening = new Client(path(warm), { auth: !authDisabled });
          try {
            await opening.next((f) => f.type === "terminal_ready");
          } finally {
            await opening.close();
          }
          expect.soft(hoisted.images.at(-1)).toBe(resolveImage({ preset: "python" }));
          expect.soft(hoisted.branches.at(-1)).toBe("stable");
          await runHarnessSession(warm, "inspect this repo");
          expect
            .soft(hoisted.agents.at(-1)?.script.includes("export OPTIO_REPO_BRANCH='stable'"))
            .toBe(true);
          const podId = (await getSession(warm))!.podId;
          await updateRepo(repo.id, policy);
          const cold = await make();
          const agentCount = hoisted.agents.length,
            shellCount = hoisted.shells.length;
          for (const id of [cold, warm]) {
            const shell = new Client(path(id), { auth: !authDisabled });
            try {
              const frame = await shell.next((f) => f.error || f.type === "terminal_ready");
              expect.soft(frame.error ?? "").toMatch(/restricted network|secret proxy/i);
            } finally {
              await shell.close();
            }
            await runHarnessSession(id, "check this repo");
            const events = await listSessionChatEvents(id);
            expect.soft(events.at(-1)?.content).toMatch(/restricted network|secret proxy/i);
          }
          expect(hoisted.agents.length).toBe(agentCount);
          expect(hoisted.shells.length).toBe(shellCount);
          expect((await getSession(cold))!.podId).toBeNull();
          expect((await getSession(warm))!.podId).toBe(podId);
        } finally {
          process.env.OPTIO_AUTH_DISABLED = "false";
          await Promise.all(sessions.map(endSession));
        }
      },
    );
  }
});

// ─── Session chat: a prompt right after `ready`, during the replay ───────────

describe("session chat prompt sent right after ready", () => {
  for (const mode of ["auth enabled", "auth disabled"] as const) {
    it(`is handled after the replay, not dropped (${mode})`, async () => {
      if (mode === "auth disabled") process.env.OPTIO_AUTH_DISABLED = "true";
      try {
        const session = await seedSession({
          // Auth-disabled dev has no user rows (the dev user owns legacy sessions).
          userId: mode === "auth enabled" ? userId : null,
          history: ["history row"],
        });
        // Block the replay so the prompt provably lands in the middle of it.
        const lock = await lockTable("session_chat_events");
        const chat = new Client(`/ws/sessions/${session.id}/chat`, {
          auth: mode === "auth enabled",
        });
        const ready = await chat.next((f) => f.type === "status" && f.status === "ready");
        expect(ready.model).toBeTruthy();
        chat.send({ type: "message", content: "hello right after ready" });
        await sleep(150);
        expect(chat.frames.map((f) => f.type)).toEqual(["status"]); // replay still blocked
        await lock.release();

        expect((await chat.next((f) => f.type === "history_done")).count).toBe(1);
        await chat.next((f) => f.type === "status" && f.status === "thinking");
        await chat.next((f) => f.type === "chat_event" && !f.catchUp);
        await chat.next((f) => f.type === "status" && f.status === "idle");
        await chat.close();

        // The prompt is persisted (fire-and-forget) after the replay read the
        // history, so it is stored once and was not part of this replay.
        const prompts = async () =>
          (
            await db
              .select()
              .from(sessionChatEvents)
              .where(eq(sessionChatEvents.sessionId, session.id))
          ).filter((r) => r.content === "hello right after ready");
        await waitFor(async () => (await prompts()).length > 0, "the persisted prompt");
        expect(await prompts()).toHaveLength(1);
      } finally {
        process.env.OPTIO_AUTH_DISABLED = "false";
      }
    });
  }
});

// ─── A client that leaves during auth ────────────────────────────────────────

describe("a client that leaves while it is being authenticated", () => {
  const streams: Array<{ name: string; path: () => Promise<string>; publish: () => void }> = [];

  beforeAll(async () => {
    const task = await insertTask({ workspaceId, title: "ws it task", state: "running" });
    await db.insert(taskEvents).values({
      taskId: task.id,
      fromState: "queued",
      toState: "running",
      trigger: "it",
    });
    await db.insert(taskLogs).values({ taskId: task.id, content: "catch-up log line" });
    const workflow = await insertWorkflow({ workspaceId, name: "ws it job" });
    const run = await insertWorkflowRun(workflow.id, { state: "running" });
    const [review] = await db
      .insert(prReviews)
      .values({
        workspaceId,
        prUrl: "https://github.com/it-org/ws/pull/1",
        prNumber: 1,
        repoOwner: "it-org",
        repoName: "ws",
        repoUrl: "https://github.com/it-org/ws",
        headSha: "abc123",
      })
      .returning();
    const [agent] = await db
      .insert(persistentAgents)
      .values({ workspaceId, slug: "ws-it", name: "ws it", initialPrompt: "wait" })
      .returning();

    const pub = (channel: string, event: Frame) => () =>
      void redis.publish(channel, JSON.stringify(event));
    streams.push(
      {
        name: "events",
        path: async () => "/ws/events",
        publish: pub("optio:events", { type: "task:state_changed", taskId: task.id }),
      },
      {
        name: "task logs",
        path: async () => `/ws/logs/${task.id}`,
        publish: pub(`optio:task:${task.id}`, { type: "task:log", taskId: task.id }),
      },
      {
        name: "workflow run logs",
        path: async () => `/ws/workflow-runs/${run.id}/logs`,
        publish: pub(`optio:workflow-run:${run.id}`, {
          type: "workflow_run:log",
          workflowRunId: run.id,
        }),
      },
      {
        name: "pr review logs",
        path: async () => `/ws/pr-reviews/${review.id}/logs`,
        publish: pub(`optio:pr-review:${review.id}`, {
          type: "pr_review:state_changed",
          prReviewId: review.id,
        }),
      },
      {
        name: "persistent agent events",
        path: async () => `/ws/persistent-agents/${agent.id}/events`,
        publish: pub(`optio:persistent-agent:${agent.id}`, {
          type: "persistent_agent:state_changed",
          agentId: agent.id,
        }),
      },
    );
  });

  it("read-only streams still authenticate, catch up, and stream live events", async () => {
    for (const stream of streams) {
      const client = new Client(await stream.path());
      await client.opened;
      const live = client.next((f) => !f.catchUp, 5_000);
      // Publish until the (asynchronous) Redis subscription picks it up.
      const timer = setInterval(stream.publish, 50);
      try {
        await live;
      } finally {
        clearInterval(timer);
      }
      await client.close();
    }
    await waitFor(() => openConnections() === 0, "every slot released");
    await waitFor(
      () => hoisted.subscribers.disconnected === hoisted.subscribers.created,
      "every subscriber disconnected",
    );
  });

  it("read-only streams: the slot is released and no subscriber is created", async () => {
    for (const stream of streams) {
      const created = hoisted.subscribers.created;
      const lock = await lockTable("api_keys");
      const client = new Client(await stream.path(), { onOpen: (c) => c.ws.close() });
      await client.closed;
      // Released while authentication is still blocked.
      await waitFor(() => openConnections() === 0, `${stream.name}: slot released`);
      await lock.release();
      await sleep(200); // the handler resumes after auth; it must stop there
      expect(hoisted.subscribers.created, stream.name).toBe(created);
      expect(openConnections(), stream.name).toBe(0);
    }
  });

  it("optio chat: a departed client does not prevent another viewer connecting", async () => {
    const lock = await lockTable("api_keys");
    const gone = new Client("/ws/optio/chat", { onOpen: (c) => c.ws.close() });
    await gone.closed;
    await lock.release();
    await sleep(200);

    const next = new Client("/ws/optio/chat");
    const first = await next.next((f) => f.type === "status" || f.type === "error");
    expect(first).toMatchObject({ type: "status", status: "ready" });
    await next.close();
    await waitFor(() => openConnections() === 0, "slots released");
  });

  it("session terminal: no shell is left running for the departed client", async () => {
    const session = await seedSession({ userId });
    const shellsBefore = hoisted.shells.length;
    const lock = await lockTable("api_keys");
    const gone = new Client(`/ws/sessions/${session.id}/terminal`, {
      onOpen: (c) => c.ws.close(),
    });
    await gone.closed;
    await lock.release();
    await sleep(200);
    // Either no shell was started, or the one that was is closed.
    expect(hoisted.shells.slice(shellsBefore).every((s) => s.closed)).toBe(true);
    await waitFor(() => openConnections() === 0, "slots released");
  });
});
