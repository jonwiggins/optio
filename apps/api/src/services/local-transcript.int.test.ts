/**
 * Integration tests for stored agent conversations (local_terminal_transcripts)
 * against real Postgres: the daemon's `transcript` frames land as rows keyed
 * by seq, re-sends are no-ops, only the owning host may write, only while
 * the terminal is live, and deleting the terminal takes the rows with it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOCAL_TRANSCRIPT_TEXT_MAX,
  codexQuestions,
  codexQuestionReplyText,
  type LocalTranscriptEntry,
} from "@optio/shared";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { localTerminals } from "../db/schema.js";
import { insertWorkflow, insertWorkflowRun } from "../test-utils/integration/fixtures.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { localRoutes } from "../routes/local.js";
import { pruneRunData, resetRetentionRest } from "./run-retention.js";
import { listSubagents, subagentHistory } from "./local-subagent-service.js";
import * as relay from "./local-relay.js";
import { registerHost } from "./local-host-service.js";
import {
  countTranscript,
  createTerminal,
  deleteTerminal,
  getTerminal,
  getTranscript,
  getTranscriptBefore,
  handleExit,
  handlePreview,
  handleAttention,
  killTerminal,
  listTerminals,
  handleSession,
  handleStarted,
  handleTranscript,
  handleTranscriptBackfill,
  requestTranscriptBackfill,
  resetTranscriptBackfillsForTests,
  sanitizeTranscriptEntries,
} from "./local-terminal-service.js";

class FakeDaemonSocket implements relay.RelaySocket {
  readyState = 1;
  sent: string[] = [];
  send(data: string | Buffer) {
    this.sent.push(String(data));
  }
  close() {
    this.readyState = 3;
  }
  requests(): Array<Record<string, string>> {
    return this.sent
      .map((s) => JSON.parse(s) as Record<string, string>)
      .filter((m) => m.type === "transcript-request");
  }
}

async function makeHost(capabilities: { transcriptBackfill?: boolean } = {}) {
  const host = await registerHost({
    userId: null,
    workspaceId: null,
    hostname: `it-transcript-${Math.random().toString(36).slice(2, 8)}`,
    platform: "darwin",
    arch: "arm64",
    daemonVersion: "0.1.0",
    dirs: [{ path: "/home/dev/scratch" }],
  });
  const daemon = new FakeDaemonSocket();
  relay.registerDaemon(host.id, null, daemon, { ...capabilities, subagentBackfill: true });
  return Object.assign(host, { daemon });
}

async function runningAgentTerminal(
  opts: { agent?: "claude-code" | "codex"; transcriptBackfill?: boolean } = {},
) {
  const host = await makeHost({ transcriptBackfill: opts.transcriptBackfill });
  const terminal = await createTerminal({
    host,
    userId: null,
    workspaceId: null,
    dir: "/home/dev/scratch",
    spec: { kind: "agent", agent: opts.agent ?? "claude-code", prompt: "hi" },
  });
  await handleStarted(host.id, terminal.id);
  return { host, terminal: (await getTerminal(terminal.id))! };
}

const SESSION = "c1545b8e-d116-4761-8921-38509a508395";

/** An agent session that ran and ended without streaming its conversation. */
async function finishedSession(
  opts: { agent?: "claude-code" | "codex"; transcriptBackfill?: boolean; session?: boolean } = {},
) {
  const { host, terminal } = await runningAgentTerminal({
    agent: opts.agent,
    transcriptBackfill: opts.transcriptBackfill ?? true,
  });
  if (opts.session ?? true) await handleSession(host.id, terminal.id, SESSION);
  await handleExit(host.id, terminal.id, 143);
  return { host, terminal: (await getTerminal(terminal.id))! };
}

const entry = (seq: number, over: Partial<LocalTranscriptEntry> = {}): LocalTranscriptEntry => ({
  seq,
  role: "assistant",
  kind: "text",
  text: `reply ${seq}`,
  detail: null,
  toolName: null,
  toolUseId: null,
  isError: false,
  at: "2026-09-19T20:00:00.000Z",
  ...over,
});

beforeEach(() => {
  relay.resetRelayForTests();
  resetTranscriptBackfillsForTests();
});
afterEach(() => relay.resetRelayForTests());

describe("sanitizeTranscriptEntries", () => {
  it("drops malformed entries and bounds the rest", () => {
    const clean = sanitizeTranscriptEntries([
      entry(1),
      { seq: 2, role: "robot", kind: "text", text: "x" },
      { seq: 3, role: "user", kind: "text" },
      { seq: 1.5, role: "user", kind: "text", text: "x" },
      entry(1, { text: "dup seq" }),
      entry(4, { text: "y".repeat(LOCAL_TRANSCRIPT_TEXT_MAX + 10), at: "not a date" }),
      "nope",
    ]);
    expect(clean.map((e) => e.seq)).toEqual([1, 4]);
    expect(clean[1].text).toHaveLength(LOCAL_TRANSCRIPT_TEXT_MAX);
    expect(clean[1].at).toBeNull();
  });
});

describe("handleTranscript / getTranscript", () => {
  it("stores entries in seq order and ignores a re-sent batch", async () => {
    const { host, terminal } = await runningAgentTerminal();
    expect(
      await handleTranscript(host.id, terminal.id, [
        entry(1, { role: "user", text: "fix it" }),
        entry(2, { kind: "tool_use", toolName: "Bash", toolUseId: "t1", text: "npm test" }),
        entry(3, {
          role: "tool",
          kind: "tool_result",
          toolUseId: "t1",
          text: "ok",
          isError: false,
        }),
      ]),
    ).toBe(3);
    expect(await handleTranscript(host.id, terminal.id, [entry(2), entry(3), entry(4)])).toBe(1);

    const all = await getTranscript(terminal.id);
    expect(all.map((e) => [e.seq, e.role, e.kind, e.text])).toEqual([
      [1, "user", "text", "fix it"],
      [2, "assistant", "tool_use", "npm test"],
      [3, "tool", "tool_result", "ok"],
      [4, "assistant", "text", "reply 4"],
    ]);
    expect(all[1]).toMatchObject({
      toolName: "Bash",
      toolUseId: "t1",
      at: "2026-09-19T20:00:00.000Z",
    });
    expect(await getTranscript(terminal.id, 2)).toHaveLength(2);
    expect(await getTranscript(terminal.id, 0, 1)).toHaveLength(1);
    expect(await countTranscript(terminal.id)).toBe(4);
  });

  it("pages backwards from the latest entry", async () => {
    const { host, terminal } = await runningAgentTerminal();
    await handleTranscript(
      host.id,
      terminal.id,
      [1, 2, 3, 4, 5].map((n) => entry(n)),
    );
    const latest = await getTranscriptBefore(terminal.id, 20_001, 2);
    expect(latest.entries.map((e) => e.seq)).toEqual([4, 5]);
    expect(latest.hasEarlier).toBe(true);
    const earlier = await getTranscriptBefore(terminal.id, 4, 3);
    expect(earlier.entries.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(earlier.hasEarlier).toBe(false);
  });

  it("refuses writes from another host and after the terminal exited", async () => {
    const { host, terminal } = await runningAgentTerminal();
    const other = await makeHost();
    expect(await handleTranscript(other.id, terminal.id, [entry(1)])).toBe(0);
    expect(await handleTranscript(host.id, terminal.id, [entry(1)])).toBe(1);
    await handleExit(host.id, terminal.id, 0);
    expect(await handleTranscript(host.id, terminal.id, [entry(2)])).toBe(0);
    expect(await countTranscript(terminal.id)).toBe(1);
  });

  it("goes away with the terminal", async () => {
    const { host, terminal } = await runningAgentTerminal();
    await handleTranscript(host.id, terminal.id, [entry(1), entry(2)]);
    await handleExit(host.id, terminal.id, 0);
    await deleteTerminal((await getTerminal(terminal.id))!);
    expect(await countTranscript(terminal.id)).toBe(0);
  });
});

describe("transcript backfill", () => {
  it("asks a finished session's host for its conversation and stores the answer", async () => {
    const { host, terminal } = await finishedSession();
    expect(await requestTranscriptBackfill(terminal)).toBe(true);
    const [req] = host.daemon.requests();
    expect(req).toMatchObject({
      terminalId: terminal.id,
      agent: "claude-code",
      agentSessionId: SESSION,
      prompt: "hi",
    });
    // In flight: asking again waits on the same request.
    expect(await requestTranscriptBackfill(terminal)).toBe(true);
    expect(host.daemon.requests()).toHaveLength(1);

    // Only the answer to that request, from that host, is stored.
    const other = await makeHost();
    const answer = { requestId: req.requestId, terminalId: terminal.id };
    expect(
      await handleTranscriptBackfill(host.id, {
        ...answer,
        requestId: "guess",
        entries: [entry(1)],
      }),
    ).toBe(0);
    expect(await handleTranscriptBackfill(other.id, { ...answer, entries: [entry(1)] })).toBe(0);

    expect(
      await handleTranscriptBackfill(host.id, { ...answer, entries: [entry(1), entry(2)] }),
    ).toBe(2);
    expect(
      await handleTranscriptBackfill(host.id, { ...answer, entries: [entry(3)], done: true }),
    ).toBe(1);
    expect((await getTranscript(terminal.id)).map((e) => e.seq)).toEqual([1, 2, 3]);

    // Answered: a late frame is dropped and nothing more is asked.
    expect(
      await handleTranscriptBackfill(host.id, { ...answer, entries: [entry(4)], done: true }),
    ).toBe(0);
    expect(await requestTranscriptBackfill(terminal)).toBe(false);
    expect(await countTranscript(terminal.id)).toBe(3);
  });

  it("waits a while before asking again when the host had nothing", async () => {
    const { host, terminal } = await finishedSession();
    const now = Date.now();
    expect(await requestTranscriptBackfill(terminal, now)).toBe(true);
    const [req] = host.daemon.requests();
    await handleTranscriptBackfill(host.id, {
      requestId: req.requestId,
      terminalId: terminal.id,
      entries: [],
      done: true,
      error: "No transcript for this session on this machine",
    });
    expect(await requestTranscriptBackfill(terminal, Date.now() + 60_000)).toBe(false);
    expect(await requestTranscriptBackfill(terminal, Date.now() + 11 * 60_000)).toBe(true);
    expect(host.daemon.requests()).toHaveLength(2);
  });

  it("asks again when a request goes unanswered", async () => {
    const { host, terminal } = await finishedSession();
    const now = Date.now();
    expect(await requestTranscriptBackfill(terminal, now)).toBe(true);
    expect(await requestTranscriptBackfill(terminal, now + 5_000)).toBe(true);
    expect(host.daemon.requests()).toHaveLength(1);
    expect(await requestTranscriptBackfill(terminal, now + 25_000)).toBe(true);
    const [first, second] = host.daemon.requests();
    expect(second.requestId).not.toBe(first.requestId);
    // The superseded request's answer no longer counts.
    expect(
      await handleTranscriptBackfill(host.id, {
        requestId: first.requestId,
        terminalId: terminal.id,
        entries: [entry(1)],
        done: true,
      }),
    ).toBe(0);
  });

  it("only asks about finished Claude Code / Codex sessions with a session id, on hosts that can answer", async () => {
    const running = await runningAgentTerminal({ transcriptBackfill: true });
    expect(await requestTranscriptBackfill(running.terminal)).toBe(false);

    const noSession = await finishedSession({ session: false });
    expect(await requestTranscriptBackfill(noSession.terminal)).toBe(false);

    const oldDaemon = await finishedSession({ transcriptBackfill: false });
    expect(await requestTranscriptBackfill(oldDaemon.terminal)).toBe(false);

    const offline = await finishedSession();
    relay.unregisterDaemon(offline.host.id, offline.host.daemon);
    expect(await requestTranscriptBackfill(offline.terminal)).toBe(false);

    for (const h of [running, noSession, oldDaemon, offline]) {
      expect(h.host.daemon.requests()).toHaveLength(0);
    }

    // A Codex session is read from its rollout, by thread id.
    const codex = await finishedSession({ agent: "codex" });
    expect(await requestTranscriptBackfill(codex.terminal)).toBe(true);
    expect(codex.host.daemon.requests()).toMatchObject([
      { agent: "codex", agentSessionId: SESSION, terminalId: codex.terminal.id },
    ]);
  });
});

describe("who said it", () => {
  it("keeps each entry's source and drops unknown ones", async () => {
    const { host, terminal } = await runningAgentTerminal();
    await handleTranscript(host.id, terminal.id, [
      entry(1, { role: "user", text: "hi", source: "prompt" }),
      entry(2, { role: "system", text: "Background command finished", source: "task" }),
      entry(3, { role: "system", text: "?", source: "gossip" as never }),
      entry(4, { role: "user", text: "thanks" }),
    ]);
    expect((await getTranscript(terminal.id)).map((e) => [e.role, e.source])).toEqual([
      ["user", "prompt"],
      ["system", "task"],
      ["system", null],
      ["user", null],
    ]);
  });

  it("reads turns stored before sources as what they were, not as the person", async () => {
    const { host, terminal } = await runningAgentTerminal();
    await handleTranscript(host.id, terminal.id, [
      entry(1, { role: "user", text: "please fix the build" }),
      entry(2, {
        role: "user",
        text: '<task-notification>\n<status>completed</status>\n<summary>Agent "Audit" finished</summary>\n</task-notification>',
      }),
      entry(3, { role: "user", text: "[Request interrupted by user]" }),
    ]);
    expect(
      (await getTranscript(terminal.id)).map((e) => [e.role, e.source ?? null, e.text]),
    ).toEqual([
      ["user", null, "please fix the build"],
      ["system", "task", 'Agent "Audit" finished'],
      ["system", "interrupt", "Request interrupted by user"],
    ]);
  });
});

describe("pending question attention", () => {
  const question = (seq = 1) =>
    entry(seq, {
      kind: "tool_use",
      toolName: "request_user_input_async",
      toolUseId: "call_questions",
      detail: JSON.stringify({
        questions: [{ title: "Which approach?", options: ["A", "B"] }, { title: "Anything else?" }],
      }),
    });
  const answer = (index: number, seq: number) =>
    entry(seq, {
      role: "user",
      text: codexQuestionReplyText(codexQuestions(question())[index], "A"),
    });

  it("publishes needs-you across detail, lists and the stream until every answer arrives", async () => {
    const { host, terminal } = await runningAgentTerminal({ agent: "codex" });
    const viewer = new FakeDaemonSocket();
    relay.attachBrowser(host.id, terminal.id, viewer);
    await handleTranscript(host.id, terminal.id, [question()]);
    expect(await getTerminal(terminal.id)).toMatchObject({
      attentionState: "needs_you",
      attentionReason: "question",
    });
    expect((await listTerminals(null, { hostId: host.id }))[0]).toMatchObject({
      attentionState: "needs_you",
      attentionReason: "question",
    });
    expect(viewer.sent.map((s) => JSON.parse(s))).toContainEqual({
      type: "status",
      state: "running",
      attentionState: "needs_you",
      attentionReason: "question",
    });

    // Working/turn-end reports and legacy automated messages don't settle questions.
    await handleAttention(host.id, terminal.id, "needs_you", "stop");
    await handleAttention(host.id, terminal.id, "working", "status");
    await handleTranscript(host.id, terminal.id, [
      entry(2, {
        role: "user",
        text: "<task-notification><summary>Background done</summary></task-notification>",
      }),
      answer(0, 3),
    ]);
    expect(await getTerminal(terminal.id)).toMatchObject({
      attentionState: "needs_you",
      attentionReason: "question",
    });
    await handleTranscript(host.id, terminal.id, [answer(1, 4)]);
    expect(await getTerminal(terminal.id)).toMatchObject({
      attentionState: "working",
      attentionReason: "status",
    });
    expect(JSON.parse(viewer.sent.at(-1)!)).toMatchObject({
      type: "status",
      attentionState: "working",
      attentionReason: "status",
    });
    // Replayed questions don't reopen a resolved batch.
    await handleTranscript(host.id, terminal.id, [question(5)]);
    expect((await getTerminal(terminal.id))?.attentionState).toBe("working");
  });

  it("clears question attention across reads and the stream after a normal user reply", async () => {
    const { host, terminal } = await runningAgentTerminal({ agent: "codex" });
    const viewer = new FakeDaemonSocket();
    relay.attachBrowser(host.id, terminal.id, viewer);
    await handleTranscript(host.id, terminal.id, [question()]);
    await handleAttention(host.id, terminal.id, "working", "status");
    await handleTranscript(host.id, terminal.id, [
      entry(2, { role: "user", text: "That looks good. Please continue." }),
    ]);
    expect(await getTerminal(terminal.id)).toMatchObject({
      attentionState: "working",
      attentionReason: "status",
    });
    expect((await listTerminals(null, { hostId: host.id }))[0]?.attentionReason).toBe("status");
    expect(JSON.parse(viewer.sent.at(-1)!)).toMatchObject({
      type: "status",
      attentionState: "working",
      attentionReason: "status",
    });
    await handleTranscript(host.id, terminal.id, [question(3)]);
    expect((await getTerminal(terminal.id))?.attentionReason).toBe("status");
  });

  it("restores the latest halt state after answers, and clears the overlay on rewind", async () => {
    const { host, terminal } = await runningAgentTerminal({ agent: "codex" });
    await handleTranscript(host.id, terminal.id, [question()]);
    await handleAttention(host.id, terminal.id, "needs_you", "stop");
    await handleTranscript(host.id, terminal.id, [answer(0, 2), answer(1, 3)]);
    expect(await getTerminal(terminal.id)).toMatchObject({
      attentionState: "needs_you",
      attentionReason: "stop",
    });
    await handleTranscript(host.id, terminal.id, [{ ...question(4), toolUseId: "new_call" }]);
    expect((await getTerminal(terminal.id))?.attentionReason).toBe("question");
    await handleTranscript(host.id, terminal.id, [entry(5, { role: "system", source: "rewind" })]);
    expect((await getTerminal(terminal.id))?.attentionReason).toBe("stop");
  });

  it("ignores malformed calls, mismatched replies and writes by another host", async () => {
    const { host, terminal } = await runningAgentTerminal({ agent: "codex" });
    const other = await makeHost();
    await handleTranscript(other.id, terminal.id, [question()]);
    await handleTranscript(host.id, terminal.id, [{ ...question(), detail: "{bad" }]);
    expect((await getTerminal(terminal.id))?.attentionState).toBe("working");
    await handleTranscript(host.id, terminal.id, [question(2)]);
    await handleTranscript(host.id, terminal.id, [
      entry(3, {
        role: "user",
        text: codexQuestionReplyText(
          { ...codexQuestions(question())[0], title: "Wrong question" },
          "A",
        ),
      }),
      answer(1, 4),
    ]);
    expect((await getTerminal(terminal.id))?.attentionReason).toBe("question");
  });

  it("does not let questions mask a killed or exited terminal", async () => {
    const { host, terminal } = await runningAgentTerminal({ agent: "codex" });
    await handleTranscript(host.id, terminal.id, [question()]);
    await killTerminal((await getTerminal(terminal.id))!);
    expect((await getTerminal(terminal.id))?.attentionReason).toBe("killed");
    await handleExit(host.id, terminal.id, 143);
    expect(await getTerminal(terminal.id)).toMatchObject({
      state: "exited",
      attentionState: "idle",
      attentionReason: "killed",
    });
  });
});

describe("child history", () => {
  it("scopes rows to their terminal and host, pages idempotent retries, cascades on delete", async () => {
    const { storeSubagent, listSubagents, subagentHistory } =
      await import("./local-subagent-service.js");
    const { host, terminal } = await runningAgentTerminal();
    const { host: otherHost, terminal: otherTerminal } = await runningAgentTerminal();
    const batch = {
      agent: {
        id: "native-id",
        runtime: "codex",
        parentId: null,
        name: "Palette",
        status: "completed",
        startedAt: null,
        lastActivityAt: null,
        entryCount: 2,
        toolCalls: 1,
        usage: null,
      },
      entries: [entry(1), entry(2)],
    };
    await storeSubagent(otherHost.id, terminal.id, batch);
    expect(await listSubagents(terminal.id)).toEqual([]);
    await storeSubagent(host.id, terminal.id, batch);
    await storeSubagent(host.id, terminal.id, batch);
    await storeSubagent(host.id, terminal.id, {
      agent: { ...batch.agent, status: "running", entryCount: 0 },
      entries: [],
    });
    await storeSubagent(host.id, terminal.id, {
      agent: { ...batch.agent, status: "running" },
      entries: [],
    });
    expect(await listSubagents(terminal.id)).toEqual([batch.agent]);
    expect(await subagentHistory(terminal.id, "native-id", 1, 1)).toEqual([entry(2)]);
    expect(await subagentHistory(otherTerminal.id, "native-id", 0, 20)).toEqual([]);
    expect(await countTranscript(terminal.id)).toBe(0);
    await handleExit(host.id, terminal.id, 0);
    await storeSubagent(host.id, terminal.id, { ...batch, agent: { ...batch.agent, id: "late" } });
    expect(await listSubagents(terminal.id)).toHaveLength(1);
    await deleteTerminal((await getTerminal(terminal.id))!);
    expect(await subagentHistory(terminal.id, "native-id", 0, 20)).toEqual([]);
  });
});

describe("Local run retention", () => {
  const sweep = () => {
    resetRetentionRest();
    return pruneRunData(new Date(Date.now() + 3 * 86_400_000), 1);
  };
  it("scrubs the agent prompt and display command even without a preview", async () => {
    const { terminal } = await finishedSession();
    expect(terminal.spec.prompt).toBe("hi");
    expect(terminal.command).toContain("hi");
    expect(terminal.preview).toBeNull();
    await sweep();
    const row = await getTerminal(terminal.id);
    expect(row?.command).toBeNull();
    expect(row?.spec).toEqual({ kind: "agent", agent: "claude-code" });
    expect(row?.title).toBe(terminal.title);
  });

  it("scrubs both copies of a command Job's rendered command", async () => {
    const host = await makeHost();
    const job = await insertWorkflow({ agentType: null });
    const run = await insertWorkflowRun(job.id, { state: "completed", finishedAt: new Date() });
    const command = "echo sensitive";
    const terminal = await createTerminal({
      host,
      userId: null,
      workspaceId: null,
      dir: "/home/dev/scratch",
      title: "nightly check",
      spawnedBy: "job",
      workflowRunId: run.id,
      spec: { kind: "command", command },
    });
    expect(terminal.command).toBe(command);
    expect(terminal.spec.command).toBe(command);
    await db
      .update(localTerminals)
      .set({ state: "exited", endedAt: new Date() })
      .where(eq(localTerminals.id, terminal.id));
    await sweep();
    const row = await getTerminal(terminal.id);
    expect(row?.command).toBeNull();
    expect(row?.spec).toEqual({ kind: "command" });
    expect(row?.title).toBe("nightly check");
  });

  const longCommand = "echo 🔒 sensitive-text-before-more-than-forty-characters";
  it.each([
    { command: "echo sensitive", prefix: "echo sensitive" },
    { command: longCommand, prefix: longCommand.slice(0, 40) },
    // The 40th UTF-16 unit is a lone high surrogate, stored as U+FFFD.
    { command: "a".repeat(39) + "🔒 tail", prefix: "a".repeat(39) + "\uFFFD" },
  ])("clears the generated title for $command", async ({ command, prefix }) => {
    const host = await makeHost();
    const terminal = await createTerminal({
      host,
      userId: null,
      workspaceId: null,
      dir: "/home/dev/scratch",
      spec: { kind: "command", command },
    });
    expect(terminal.title).toBe(`${prefix} · scratch`);
    await handleStarted(host.id, terminal.id);
    await handleExit(host.id, terminal.id, 0);
    await sweep();
    expect((await getTerminal(terminal.id))?.title).toBe("Command");
  });

  it("also clears a code-point prefix and preserves custom titles with the same suffix", async () => {
    const host = await makeHost();
    const generated = Array.from(longCommand).slice(0, 40).join("") + " · scratch";
    const custom = "echo 🔒 · scratch";
    const create = async (title: string) => {
      const terminal = await createTerminal({
        host,
        title,
        userId: null,
        workspaceId: null,
        dir: "/home/dev/scratch",
        spec: { kind: "command", command: longCommand },
      });
      await handleStarted(host.id, terminal.id);
      await handleExit(host.id, terminal.id, 0);
      return terminal.id;
    };
    const generatedId = await create(generated);
    const customId = await create(custom);
    await sweep();
    expect((await getTerminal(generatedId))?.title).toBe("Command");
    expect((await getTerminal(customId))?.title).toBe(custom);
  });

  it("serializes a backfill write and a fresh request against the sweep's uncommitted mark", async () => {
    const { host, terminal } = await finishedSession();
    expect(await requestTranscriptBackfill(terminal)).toBe(true);
    const [parent] = host.daemon.requests();
    let write!: Promise<number>;
    let request!: Promise<boolean>;
    await db.transaction(async (tx) => {
      await tx
        .update(localTerminals)
        .set({ contentPrunedAt: new Date() })
        .where(eq(localTerminals.id, terminal.id));
      write = handleTranscriptBackfill(host.id, {
        terminalId: terminal.id,
        requestId: parent.requestId,
        entries: [entry(1)],
      });
      request = requestTranscriptBackfill(terminal, Date.now(), true);
      // Both calls must wait on the mark. A plain read or KEY SHARE
      // would see the old row, then put the conversation back.
      await vi.waitFor(
        async () => {
          const waiting = await db.execute(sql`
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE '%local_terminals%'`);
          expect(waiting).toHaveLength(2);
        },
        { timeout: 5000 },
      );
    });
    expect(await write).toBe(0);
    expect(await request).toBe(false);
    expect(await countTranscript(terminal.id)).toBe(0);
    expect(host.daemon.requests()).toHaveLength(1);
  });

  it("never requests a pruned transcript or its children on read, even from a stale terminal", async () => {
    const { host, terminal } = await finishedSession();
    await sweep();
    const app = await buildRouteTestApp(localRoutes, {
      user: { id: crypto.randomUUID(), workspaceId: null, workspaceRole: "admin" },
    });
    try {
      for (const path of ["transcript", "subagents"]) {
        const res = await app.inject({
          method: "GET",
          url: `/api/local/terminals/${terminal.id}/${path}`,
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().backfilling).toBe(false);
      }
      expect(await requestTranscriptBackfill(terminal)).toBe(false);
      expect(await requestTranscriptBackfill(terminal, Date.now(), true)).toBe(false);
      expect(host.daemon.requests()).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("rejects replies already in flight at pruning and late preview frames", async () => {
    const { host, terminal } = await finishedSession();
    expect(await requestTranscriptBackfill(terminal)).toBe(true);
    expect(await requestTranscriptBackfill(terminal, Date.now(), true)).toBe(true);
    const [parent, child] = host.daemon.requests();
    const subagent = {
      agent: {
        id: "child",
        parentId: null,
        runtime: "claude",
        name: "sensitive",
        status: "completed",
        startedAt: null,
        lastActivityAt: null,
        entryCount: 1,
        toolCalls: 0,
        usage: null,
      },
      entries: [entry(1)],
    };
    const reply = (seq: number) =>
      Promise.all([
        handleTranscriptBackfill(host.id, {
          terminalId: terminal.id,
          requestId: parent.requestId,
          entries: [entry(seq)],
        }),
        handleTranscriptBackfill(host.id, {
          terminalId: terminal.id,
          requestId: child.requestId,
          subagent,
        }),
      ]);
    await reply(1);
    expect(await countTranscript(terminal.id)).toBe(1);
    expect(await listSubagents(terminal.id)).toHaveLength(1);
    await sweep();
    await reply(2);
    await handlePreview(host.id, terminal.id, "late", new Date().toISOString());
    expect(await countTranscript(terminal.id)).toBe(0);
    expect(await listSubagents(terminal.id)).toHaveLength(0);
    expect(await subagentHistory(terminal.id, "child", 0, 10)).toEqual([]);
    expect((await getTerminal(terminal.id))?.preview).toBeNull();
  });
});
