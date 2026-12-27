/**
 * Turns of a moved Codex session through the real harness, against real
 * Postgres and Redis. The fake runtime can't play Codex, so what Codex 0.179.0
 * wrote (output, stderr, exit code) is played back from here.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMovedFrom } from "@optio/shared";
import { db } from "../db/client.js";
import { interactiveSessions, sessionChatTurns } from "../db/schema.js";
import { getRuntime } from "./container-service.js";
import { createSession, getSession, listSessionChatEvents } from "./interactive-session-service.js";
import { storeSecret } from "./secret-service.js";
import { runHarnessSession } from "./session-harness-service.js";

const FILE = (id: string) =>
  `/home/agent/.codex/sessions/2026/01/01/rollout-2026-01-01T00-00-00-${id}.jsonl`;
const usage = (n: number) => ({
  input_tokens: n,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: n / 10,
  reasoning_output_tokens: 0,
});
const prior = (n: number) => ({ type: "optio.prior-usage", total_token_usage: usage(n) });

/** `cut`: the connection to the run breaks, and nobody learns how it ended. */
const play = { output: [] as unknown[], stderr: "", code: 0, cut: false };

beforeEach(async () => {
  vi.stubEnv("OPTIO_RUNTIME", "fake");
  vi.stubEnv("OPTIO_ALLOW_FAKE_RUNTIME", "1");
  vi.stubEnv("OPTIO_STATEFULSET_ENABLED", "false");
  vi.stubEnv("OPTIO_FAKE_RUNTIME_DIR", mkdtempSync(join(tmpdir(), "optio-moved-turn-")));
  await storeSecret("OPENAI_API_KEY", "test", "global");
  const runtime = getRuntime();
  const exec = runtime.exec.bind(runtime);
  vi.spyOn(runtime, "startRun").mockResolvedValue({ pid: 1, output: "" });
  vi.spyOn(runtime, "killRun").mockResolvedValue(true);
  vi.spyOn(runtime, "attachRun").mockImplementation(async () => {
    const output = new PassThrough();
    output.end(play.output.map((r) => JSON.stringify(r) + "\n").join(""));
    return {
      output,
      get exit() {
        if (play.cut) return Promise.reject(new Error("connection lost"));
        return Promise.resolve({ kind: "exited" as const, code: play.code });
      },
      close() {},
    };
  });
  vi.spyOn(runtime, "exec").mockImplementation(async (handle, command, opts) => {
    const session = await exec(handle, command, opts);
    if (!command.join(" ").includes("stderr.log")) return session;
    const stdout = new PassThrough();
    stdout.end(play.stderr);
    return { ...session, stdout };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function moved() {
  const id = randomUUID();
  const session = await createSession({
    agentRuntime: "codex",
    movedFrom: {
      hostId: randomUUID(),
      hostName: "laptop",
      agent: "codex",
      sessionId: id,
      dir: "/home/dev/app",
      state: "ready",
      copyId: randomUUID(),
    } as SessionMovedFrom,
  });
  return { id, sessionId: session.id };
}

async function turn(sessionId: string, how: Partial<typeof play>) {
  Object.assign(play, { output: [], stderr: "", code: 0, cut: false }, how);
  const requestId = randomUUID();
  await runHarnessSession(sessionId, "go on", requestId);
  const [row] = await db
    .select()
    .from(sessionChatTurns)
    .where(eq(sessionChatTurns.requestId, requestId));
  return row;
}

const state = async (sessionId: string) => (await getSession(sessionId))!.movedFrom!.state;

describe("a turn of a moved Codex session", () => {
  const unreadable = (id: string, why: string) =>
    "Reading additional input from stdin. Close stdin to start the turn.\n" +
    "Error: thread/resume: thread/resume failed: failed to read thread: thread-store internal " +
    `error: failed to read session metadata ${FILE(id)}: rollout at ${FILE(id)} ${why} (code -32603)\n`;

  it.each(["is empty", "does not start with session metadata"])(
    "can be copied again when the rollout %s",
    async (why) => {
      const { id, sessionId } = await moved();
      const { state: ended } = await turn(sessionId, { stderr: unreadable(id, why), code: 1 });
      expect(ended).not.toBe("completed");
      expect(await state(sessionId)).toBe("lost");
      const said = (await listSessionChatEvents(sessionId)).at(-1)!;
      expect(said.content).toMatch(/Codex could not go on with the copied conversation/);
    },
  );

  it("is not taken for lost over a sign-in, the network, or another failure to start", async () => {
    const { id, sessionId } = await moved();
    const started = { type: "thread.started", thread_id: id };
    await turn(sessionId, {
      output: [
        started,
        {
          type: "error",
          message: "unexpected status 401 Unauthorized: Incorrect API key provided",
        },
      ],
      code: 1,
    });
    expect(await state(sessionId)).toBe("ready");
    await turn(sessionId, {
      output: [started, { type: "error", message: "stream disconnected: Connection refused" }],
      stderr: "ERROR codex_api::endpoint: failed to connect\n",
      code: 1,
    });
    expect(await state(sessionId)).toBe("ready");
    await turn(sessionId, {
      stderr: "Error loading config.toml: invalid type: string, expected a table\n",
      code: 1,
    });
    expect(await state(sessionId)).toBe("ready");
    // Not even when it says it couldn't resume, if that isn't why.
    await turn(sessionId, {
      stderr: "Error: thread/resume: thread/resume failed: model provider `x` not found\n",
      code: 1,
    });
    expect(await state(sessionId)).toBe("ready");
  });

  it("counts a turn nobody saw the end of with the next one", async () => {
    const { id, sessionId } = await moved();
    const started = { type: "thread.started", thread_id: id };
    await turn(sessionId, { output: [prior(500_000), started], cut: true });
    const next = await turn(sessionId, {
      output: [prior(600_000), started, { type: "turn.completed", usage: usage(700_000) }],
    });
    expect(next.usage).toMatchObject({ inputTokens: 200_000, outputTokens: 20_000 });
  });

  it("counts a stopped turn's tokens with the next turn's", async () => {
    const { id, sessionId } = await moved();
    const started = { type: "thread.started", thread_id: id };
    const done = (n: number) => ({ type: "turn.completed", usage: usage(n) });
    // 500k were used on the machine. The first turn is stopped after 100k.
    const stopped = await turn(sessionId, { output: [prior(500_000), started], code: 143 });
    expect(stopped.usage?.inputTokens).toBeUndefined();
    const next = await turn(sessionId, { output: [prior(600_000), started, done(700_000)] });
    expect(next.usage).toMatchObject({ inputTokens: 200_000, outputTokens: 20_000 });
    const last = await turn(sessionId, { output: [prior(700_000), started, done(800_000)] });
    expect(last.usage).toMatchObject({ inputTokens: 100_000, outputTokens: 10_000 });
    const [row] = await db
      .select()
      .from(interactiveSessions)
      .where(eq(interactiveSessions.id, sessionId));
    expect(row.conversationUsage).toMatchObject({ sessionId: id, inputTokens: 800_000 });
  });

  it("is told whose message it is, and so is its reader", async () => {
    const { id, sessionId } = await moved();
    const started = { type: "thread.started", thread_id: id };
    // `claimSessionTurn` takes a turn nobody vouches for as an agent's.
    await turn(sessionId, { output: [started, { type: "turn.completed", usage: usage(1000) }] });
    const [, run] = vi.mocked(getRuntime().startRun).mock.lastCall!;
    expect(JSON.stringify(run)).toContain("Message from another Optio agent");
    const frames = (await listSessionChatEvents(sessionId)).map((e) => e.metadata?.frame);
    expect(frames).toContainEqual(
      expect.objectContaining({ type: "action_result", origin: "agent" }),
    );
    expect(frames).not.toContainEqual(expect.objectContaining({ type: "user_message" }));
  });
});
