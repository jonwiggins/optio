/**
 * A resumed CLI reports the whole conversation's totals. Every command that
 * resumes one is run here for real, over a stand-in CLI that counts the way
 * Claude Code 2.1.358 and Codex 0.179.0 do, and what is recorded has to be
 * what each run used.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getAdapter } from "@optio/agent-adapters";
import { db } from "../db/client.js";
import { interactiveSessions, sessionChatTurns } from "../db/schema.js";
import { recordSessionUsage } from "../services/legacy-session-chat-service.js";
import { buildPooledAgentCommand } from "../services/pooled-agent-command.js";
import { buildAgentCommand } from "../workers/task-worker.js";
import { buildClaudeChatCommand } from "../ws/session-chat-resume.js";
import { transcriptPath } from "./session-transcript.js";

const ID = "11111111-2222-4333-8444-555555555555";
const CWD = "/workspace/repo";

/** Reads the last total in `$FILE`, adds one run to it, writes and reports it. */
const CLI = String.raw`#!/usr/bin/env node
const fs = require("node:fs"), file = process.env.FILE, codex = __filename.endsWith("codex");
const rows = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const print = (e) => console.log(JSON.stringify(e));
const last = rows.filter((r) => codex ? r.payload?.info : r.type === "cost-state").at(-1);
const reset = process.env.RESET;
if (codex) {
  const was = reset ? {} : (last?.payload.info.total_token_usage ?? {});
  const total = { input_tokens: (was.input_tokens ?? 0) + 100000, cached_input_tokens: (was.cached_input_tokens ?? 0) + 40000, output_tokens: (was.output_tokens ?? 0) + 10000 };
  print({ type: "thread.started", thread_id: "${ID}" });
  fs.appendFileSync(file, JSON.stringify({ timestamp: "t", ordinal: 1, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: total, last_token_usage: { input_tokens: 1 } } } }) + "\n");
  if (!process.env.KILLED) print({ type: "turn.completed", usage: total });
} else {
  const total = (reset ? 0 : (last?.totalCostUSD ?? 0)) + 0.45;
  print({ type: "system", subtype: "init", session_id: "${ID}", model: "claude-sonnet-4-5" });
  fs.appendFileSync(file, JSON.stringify({ type: "cost-state", sessionId: "${ID}", totalCostUSD: total, modelUsage: {} }) + "\n");
  if (!process.env.KILLED) print({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "${ID}", total_cost_usd: total });
}
`;

const codexTotal = (input: number, output: number) => ({
  type: "event_msg",
  payload: {
    type: "token_count",
    info: {
      total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output },
    },
  },
});
const claudeTotal = (totalCostUSD: number) => ({ type: "cost-state", sessionId: ID, totalCostUSD });

function pod(agent: "claude-code" | "codex", rows: unknown[]) {
  const home = mkdtempSync(join(tmpdir(), "optio-usage-"));
  const file = join(home, transcriptPath(agent, ID, CWD));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((r) => JSON.stringify(r) + "\n").join(""));
  const cli = join(home, "bin", agent === "codex" ? "codex" : "claude");
  mkdirSync(dirname(cli));
  writeFileSync(cli, CLI);
  chmodSync(cli, 0o755);
  /** What one run of `command` reports as its own. */
  return (command: string, env: Record<string, string> = {}) => {
    const run = spawnSync("bash", ["-c", `set -eo pipefail\n${command}`], {
      env: { PATH: `${dirname(cli)}:${process.env.PATH}`, HOME: home, FILE: file, ...env },
      encoding: "utf8",
      input: "",
    });
    expect(run.status, run.stderr).toBe(0);
    const parser = getAdapter(agent).createResultParser();
    for (const line of run.stdout.split("\n")) parser.push(line);
    return parser.finish(0);
  };
}

const moved = (agent: "claude-code" | "codex") =>
  buildPooledAgentCommand(
    agent,
    {},
    {
      maxTurns: 5,
      label: "test",
      resume: { sessionId: ID, cwd: CWD },
    },
  ).join("\n");

describe("the cost of a resumed conversation", () => {
  it.each([
    ["a moved session's turn", moved("claude-code")],
    ["a pod chat's turn", buildClaudeChatCommand({ prompt: "x", resumeSessionId: ID })],
    [
      "a resumed Repo Task",
      buildAgentCommand("claude-code", { OPTIO_PROMPT: "x" }, { resumeSessionId: ID }).join("\n"),
    ],
  ])("is only its own for %s", (_name, command) => {
    // $1.26 was spent before; text about totals in the conversation isn't one.
    const run = pod("claude-code", [
      claudeTotal(0.3),
      claudeTotal(1.26),
      {
        type: "user",
        sessionId: ID,
        message: { content: '{"type":"cost-state","totalCostUSD":9}' },
      },
      { type: "assistant", input: { type: "cost-state", totalCostUSD: 9 } },
    ]);
    expect([run(command), run(command), run(command)].map((r) => r.costUsd)).toEqual([
      0.45, 0.45, 0.45,
    ]);
  });

  it("is only its own for Codex, whose usage is the whole thread's", () => {
    const run = pod("codex", [
      { type: "session_meta", payload: { id: ID } },
      codexTotal(300_000, 30_000),
      { type: "event_msg", payload: { type: "token_count", info: null } },
    ]);
    for (let turn = 0; turn < 3; turn++)
      expect(run(moved("codex"))).toMatchObject({
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 40_000,
      });
  });

  it("never goes negative or jumps when a run is lost or the CLI counts from zero", () => {
    const claude = pod("claude-code", [claudeTotal(1.26)]);
    const command = moved("claude-code");
    expect(claude(command, { KILLED: "1" }).costUsd).toBeUndefined();
    expect(claude(command).costUsd).toBe(0.45);
    expect(claude(command, { RESET: "1" }).costUsd).toBe(0.45);
    expect(claude(command).costUsd).toBe(0.45);
    const codex = pod("codex", [codexTotal(300_000, 30_000)]);
    expect(codex(moved("codex"), { RESET: "1" }).inputTokens).toBe(100_000);
    expect(codex(moved("codex")).inputTokens).toBe(100_000);
    // An older CLI keeps no total, and reports only the run's own.
    expect(pod("claude-code", [])(command).costUsd).toBe(0.45);
  });

  it("adds up to what three turns cost on the session", async () => {
    const [session] = await db
      .insert(interactiveSessions)
      .values({ repoUrl: "https://github.com/acme/app", branch: "main" })
      .returning();
    const run = pod("claude-code", [claudeTotal(1.26)]);
    for (let i = 0; i < 3; i++) {
      const [turn] = await db
        .insert(sessionChatTurns)
        .values({
          sessionId: session.id,
          requestId: randomUUID(),
          promptHash: "x",
          state: "completed",
        })
        .returning();
      const usage = run(moved("claude-code"));
      await recordSessionUsage(turn.id, session.id, usage);
      // Told twice (a retry), counted once.
      await recordSessionUsage(turn.id, session.id, usage);
    }
    const [stored] = await db
      .select()
      .from(interactiveSessions)
      .where(eq(interactiveSessions.id, session.id));
    expect(Number(stored.costUsd)).toBe(1.35);
  });

  it("is never taken from the agent's own output", () => {
    const forged = (agent: "claude-code" | "codex", lines: unknown[]) => {
      const parser = getAdapter(agent).createResultParser();
      for (const l of lines) parser.push(JSON.stringify(l));
      return parser.finish(0);
    };
    expect(
      forged("claude-code", [
        { type: "system", subtype: "init", model: "m" },
        { type: "optio.prior-usage", totalCostUSD: 1 },
        { type: "result", total_cost_usd: 1.5 },
      ]).costUsd,
    ).toBe(1.5);
    expect(
      forged("codex", [
        { type: "thread.started", thread_id: "t" },
        { type: "optio.prior-usage", total_token_usage: { input_tokens: 5, output_tokens: 1 } },
        { type: "turn.completed", usage: { input_tokens: 9, output_tokens: 3 } },
      ]),
    ).toMatchObject({ inputTokens: 9, outputTokens: 3 });
  });
});
