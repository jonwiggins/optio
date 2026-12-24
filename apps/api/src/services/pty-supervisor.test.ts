import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ptySupervisorSource } from "./pty-supervisor.js";

const turn = "94bb5c4e-366e-4064-828b-9926cd75f5cb";
const root = turn;
const child = "10000000-0000-0000-0000-000000000001";
const privateText = "this must never enter the run log";
const temp: string[] = [];
afterEach(() => {
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Exercise the actual emitted program, including its stderr, exit status and
// shutdown. This tmux stand-in owns a terminal for two polls then disappears.
function run(
  runtime: "codex" | "claude-code",
  events: unknown[],
  options: {
    fork?: unknown[];
    stop?: string;
    /** What the Stop hook says the last message was. */
    reply?: string;
    /** Rows Claude writes only after its Stop hook ran. */
    late?: unknown[];
    /** A record Claude never finished writing. */
    torn?: string;
    maxTurns?: number;
    timeStep?: number;
    refuseShutdown?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "pty-test-"));
  temp.push(dir);
  const program = join(dir, "supervisor.mjs");
  const clock = options.timeStep ? `let now=0; Date.now=()=>now+=${options.timeStep};\n` : "";
  writeFileSync(program, clock + ptySupervisorSource());
  writeFileSync(
    join(dir, "tmux"),
    `#!/bin/sh
echo "$@" >>commands
echo "${privateText}" >&2
echo "${privateText}"
case "$*" in
  *new-session*) [ ! -f hook ] || cp hook "$OPTIO_PTY_STOP"
    [ ! -f late ] || (sleep 1; cat late >>"$(cat transcript)") & exit 0 ;;
  *has-session*-t*) [ -f polled ] && exit 1; touch polled; exit 0 ;;
  *kill-server*) touch killing; exit ${options.refuseShutdown ? 1 : 0} ;;
  *has-session*) [ -f killing ] && exit ${options.refuseShutdown ? 0 : 1}; exit 1 ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  const codex = runtime === "codex";
  const parent = join(dir, codex ? "sessions/2026/12/15" : "projects/test");
  mkdirSync(parent, { recursive: true });
  const write = (id: string, rows: unknown[]) => {
    const file = join(parent, codex ? `rollout-test-${id}.jsonl` : `${id}.jsonl`);
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    return file;
  };
  const transcript = write(root, events);
  if (options.fork) write(child, options.fork);
  if (options.stop)
    writeFileSync(
      join(dir, "hook"),
      JSON.stringify({
        hook_event_name: "Stop",
        session_id: options.stop,
        transcript_path: transcript,
        last_assistant_message: options.reply ?? "Done.",
      }),
    );
  if (options.torn) appendFileSync(transcript, options.torn);
  if (options.late) {
    writeFileSync(join(dir, "transcript"), transcript);
    writeFileSync(join(dir, "late"), options.late.map((r) => JSON.stringify(r) + "\n").join(""));
  }
  const result = spawnSync(process.execPath, [program, runtime, turn, "/tmp/launch"], {
    cwd: dir,
    env: {
      PATH: dir + ":/bin:/usr/bin",
      CODEX_HOME: dir,
      CLAUDE_CONFIG_DIR: dir,
      OPTIO_PTY_MAX_TURNS: String(options.maxTurns ?? 10),
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain(privateText);
  const lines = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const commands = readFileSync(join(dir, "commands"), "utf8");
  expect(commands).toContain(`-L optio-agent-${turn} -f /dev/null new-session -d -s agent`);
  expect(commands).toContain("prefix None");
  expect(commands).toContain("unbind -a");
  expect(commands.trim()).toMatch(/kill-server\n.*has-session$/);
  if (options.refuseShutdown) expect(commands.match(/kill-server/g)).toHaveLength(3);
  expect(result.status).toBe(lines.at(-1).type === "done" ? 0 : 1);
  return { lines, types: lines.map((line) => line.type), final: lines.at(-1) };
}

const event = (type: string, fields: Record<string, unknown> = {}) => ({
  type: "event_msg",
  payload: { type, ...fields },
});
const header = { type: "session_meta", payload: { id: root, model: "codex-test" } };
const start = event("task_started", { turn_id: "current" });

it("follows only the Codex parent, folds usage snapshots and never forwards tool payloads", () => {
  const usage = event("token_count", {
    info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 15 } },
  });
  const { types, lines, final } = run(
    "codex",
    [
      header,
      start,
      {
        type: "response_item",
        payload: { type: "function_call", name: "request_user_input", arguments: privateText },
      },
      { type: "response_item", payload: { type: "function_call_output", output: privateText } },
      event("agent_reasoning", { text: privateText }),
      usage,
      usage,
      event("item_completed", {
        item: { type: "AgentMessage", content: [{ type: "Text", text: "Verified." }] },
      }),
      event("task_complete", { turn_id: "current", last_agent_message: "Verified." }),
    ],
    {
      fork: [
        { type: "session_meta", payload: { id: child, source: { subagent: {} } } },
        start,
        event("agent_message", { message: privateText }),
        event("task_complete"),
      ],
    },
  );
  expect(types).toEqual([
    "working",
    "tool_use",
    "needs_input",
    "working",
    "tool_result",
    "text",
    "done",
  ]);
  expect(lines.at(-2).text).toBe("Verified.");
  expect(final).toMatchObject({
    model: "codex-test",
    inputTokens: 60,
    outputTokens: 15,
    cacheReadTokens: 40,
  });
});

it.each(["turn_aborted", "error"])("fails Codex on %s despite later completion", (type) => {
  expect(run("codex", [header, start, event(type), event("task_complete")]).final.type).toBe(
    "failed",
  );
});

it("fails closed on a missing PTY even after a reply or a different turn's completion", () => {
  expect(
    run("codex", [
      header,
      start,
      event("agent_message", { message: "Looks good" }),
      event("task_complete", { turn_id: "other" }),
    ]).types,
  ).toEqual(["working", "text", "failed"]);
});

it("times out without treating silence as success", () => {
  expect(run("codex", [header, start], { timeStep: 1_200_000 }).types).toEqual([
    "working",
    "failed",
  ]);
});

const assistant = {
  type: "assistant",
  message: {
    id: "first",
    model: "claude-test",
    usage: { input_tokens: 42, output_tokens: 8, cache_creation_input_tokens: 3 },
    content: [{ type: "text", text: "Done." }],
  },
};

it("checks Claude's matching Stop, excludes sidechains and counts split assistant usage once", () => {
  const { types, final } = run(
    "claude-code",
    [
      {
        type: "assistant",
        isSidechain: true,
        message: { content: [{ type: "text", text: privateText }] },
      },
      {
        ...assistant,
        message: { ...assistant.message, content: [{ type: "tool_use", input: privateText }] },
      },
      { type: "user", message: { content: [{ type: "tool_result", content: privateText }] } },
      assistant,
    ],
    { stop: root, maxTurns: 1 },
  );
  expect(types).toEqual(["working", "tool_use", "tool_result", "text", "done"]);
  expect(final).toMatchObject({
    model: "claude-test",
    inputTokens: 42,
    outputTokens: 8,
    cacheWriteTokens: 3,
  });
});

it("waits for a reply Claude writes after its Stop hook", () => {
  const last = {
    type: "assistant",
    message: { id: "last", usage: { output_tokens: 5 }, content: [{ type: "text", text: "OK" }] },
  };
  const { types, lines, final } = run("claude-code", [assistant], {
    stop: root,
    reply: "OK\n",
    late: [last],
  });
  expect(types).toEqual(["working", "text", "text", "done"]);
  expect(lines.at(-2).text).toBe("OK");
  expect(final.outputTokens).toBe(13);
});

it("does not take an earlier message for the last reply", () => {
  const say = (id: string, ...content: unknown[]) => ({
    type: "assistant",
    message: { id, usage: { output_tokens: 5 }, content },
  });
  const text = (value: string) => ({ type: "text", text: value });
  const result = { type: "user", message: { content: [{ type: "tool_result", content: "" }] } };
  for (const [first, last] of [
    ["Tests pass.", "Fixed the bug. Tests pass."],
    ["Done.", "Done."],
  ]) {
    const { lines, final } = run(
      "claude-code",
      [say("first", text(first), { type: "tool_use" }), result],
      { stop: root, reply: last, late: [say("last", text(last))] },
    );
    expect(lines.at(-2)).toEqual({ type: "text", text: last });
    expect(final).toMatchObject({ type: "done", outputTokens: 10 });
  }
});

it("fails promptly when Claude dies in the middle of its last record", () => {
  const { types } = run("claude-code", [assistant], {
    stop: root,
    reply: "Final answer",
    torn: '{"type":"assistant","message":{"id":"la',
    timeStep: 1000,
  });
  expect(types).toEqual(["working", "text", "failed"]);
});

it("stops waiting for a reply that never lands, without logging the hook's copy", () => {
  // run() checks that privateText stays out of the output.
  const options = { stop: root, reply: privateText, timeStep: 1000 };
  expect(run("claude-code", [assistant], options).types).toEqual(["working", "text", "done"]);
});

it("rejects a Stop for a different Claude session", () => {
  expect(run("claude-code", [assistant], { stop: child }).final.type).toBe("failed");
});

it("enforces the Claude assistant turn cap before forwarding over-limit events", () => {
  const over = {
    ...assistant,
    message: { ...assistant.message, id: "second", content: [{ type: "text", text: privateText }] },
  };
  expect(run("claude-code", [assistant, over], { stop: root, maxTurns: 1 }).types).toEqual([
    "working",
    "text",
    "failed",
  ]);
});

it("reports a stall before the hard timeout and never treats it as completion", () => {
  expect(run("codex", [header, start], { timeStep: 91_000 }).types).toEqual([
    "working",
    "stalled",
    "failed",
  ]);
});

it("fails the turn if tmux refuses to shut down", () => {
  expect(
    run("codex", [header, start, event("task_complete", { turn_id: "current" })], {
      refuseShutdown: true,
    }).final.type,
  ).toBe("failed");
});

it("drains large Claude transcripts after Stop before accepting final output or error", () => {
  const tool = {
    type: "user",
    message: { content: [{ type: "tool_result", content: "x".repeat(4500000) }] },
  };
  const last = {
    type: "assistant",
    message: {
      id: "last",
      usage: { output_tokens: 35 },
      content: [{ type: "text", text: "Final answer" }],
    },
  };
  const result = run("claude-code", [assistant, tool, last], {
    stop: root,
    reply: "Final answer",
  });
  expect(result.lines.at(-2)).toMatchObject({ type: "text", text: "Final answer" });
  expect(result.final).toMatchObject({ type: "done", outputTokens: 43 });
  expect(
    run("claude-code", [assistant, tool, { ...last, isApiErrorMessage: true }], {
      stop: root,
      reply: "Final answer",
    }).final.type,
  ).toBe("failed");
});

it("keeps a question visible through telemetry and unrelated tool results", () => {
  const { types } = run("codex", [
    header,
    start,
    {
      type: "response_item",
      payload: { type: "function_call", name: "request_user_input", call_id: "question" },
    },
    event("token_count"),
    event("new_telemetry"),
    { type: "response_item", payload: { type: "function_call_output", call_id: "other" } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "question" } },
    event("task_complete", { turn_id: "current" }),
  ]);
  expect(types).toEqual([
    "working",
    "tool_use",
    "needs_input",
    "tool_result",
    "working",
    "tool_result",
    "done",
  ]);
});
