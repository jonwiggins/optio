import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SubagentTracker } from "../local/subagent-tracker.js";

const dirs: string[] = [];
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "optio-child-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const lines = (...data: unknown[]) => data.map((e) => JSON.stringify(e) + "\n").join("");
const at = "2026-12-11T17:00:00.000Z";

it("follows a Claude sidechain incrementally, pairs tool results, and counts each billed response once", () => {
  const d = dir(),
    parent = join(d, "parent.jsonl"),
    folder = join(d, "parent/subagents");
  mkdirSync(folder, { recursive: true });
  writeFileSync(parent, "");
  const path = join(folder, "agent-a1.jsonl");
  const tracker = new SubagentTracker(parent, "claude");
  expect(tracker.poll()).toEqual([]);
  const assistant = {
    sessionId: "parent",
    isSidechain: true,
    agentId: "a1",
    type: "assistant",
    timestamp: at,
  };
  const msg = {
    model: "claude-sonnet-4",
    id: "message-1",
    usage: { input_tokens: 123, output_tokens: 12 },
  };
  writeFileSync(
    path,
    lines({
      ...assistant,
      uuid: "u1",
      message: {
        ...msg,
        content: [
          { type: "tool_use", id: "read", name: "Read", input: { file_path: "palette.txt" } },
        ],
      },
    }),
  );
  symlinkSync(path, join(folder, "agent-other.jsonl"));
  expect(tracker.poll()).toMatchObject([
    {
      agent: { id: "a1", toolCalls: 1, status: "running", usage: { turns: 1, inputTokens: 123 } },
      entries: [{ seq: 1, toolUseId: "read" }],
    },
  ]);
  appendFileSync(
    path,
    lines(
      {
        ...assistant,
        type: "user",
        uuid: "u2",
        message: { content: [{ type: "tool_result", tool_use_id: "read", content: "Blue" }] },
      },
      { ...assistant, uuid: "u3", message: { ...msg, content: [{ type: "text", text: "Blue" }] } },
    ),
  );
  writeFileSync(
    join(folder, "agent-a1.meta.json"),
    JSON.stringify({ description: "Inspect colors", finished: true }),
  );
  expect(tracker.poll()).toMatchObject([
    {
      agent: {
        status: "completed",
        name: "Inspect colors",
        entryCount: 3,
        usage: { turns: 1, inputTokens: 123 },
      },
      entries: [
        { seq: 2, text: "Blue", toolUseId: "read" },
        { seq: 3, text: "Blue" },
      ],
    },
  ]);
  expect(tracker.poll()).toEqual([]);
});

it("attributes nested Claude task calls even when the inner file sorts first", () => {
  const d = dir(),
    root = join(d, "r.jsonl"),
    folder = join(d, "r/subagents");
  mkdirSync(folder, { recursive: true });
  writeFileSync(root, "");
  writeFileSync(join(folder, "agent-a.jsonl"), "");
  writeFileSync(join(folder, "agent-a.meta.json"), JSON.stringify({ toolUseId: "nested" }));
  writeFileSync(
    join(folder, "agent-z.jsonl"),
    lines({
      sessionId: "r",
      agentId: "z",
      isSidechain: true,
      uuid: "1",
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Agent", id: "nested", input: {} }] },
    }),
  );
  expect(
    new SubagentTracker(root, "claude").poll().find((b) => b.agent.id === "a")?.agent.parentId,
  ).toBe("z");
});

it("excludes the Codex fork prefix, checks both ends of the parent link, and excludes cached input from uncached spend", () => {
  const d = dir(),
    folder = join(d, "sessions/2026/12/11");
  mkdirSync(folder, { recursive: true });
  const rootId = "01a2662e-589e-7c22-814a-3adc3e9d60b2",
    child = "01a2662e-68d3-7640-9c11-870d5cce7f8a",
    other = "01a2662e-68d4-7640-9c11-870d5cce7f8a";
  const file = (id: string) => join(folder, `rollout-time-${id}.jsonl`);
  const meta = (id: string, parent?: string) => ({
    type: "session_meta",
    payload: {
      id,
      cwd: d,
      ...(parent && { source: { subagent: { thread_spawn: { parent_thread_id: parent } } } }),
    },
  });
  const event = (type: string, extra: object) => ({
    type: "event_msg",
    timestamp: at,
    payload: { type, ...extra },
  });
  const message = (text: string) => event("agent_message", { message: text });
  const request = {
    type: "token_usage_record",
    timestamp: at,
    payload: {
      thread_id: child,
      response_id: "res",
      model: "unknown-model",
      usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 10 },
    },
  };
  writeFileSync(
    file(rootId),
    lines(
      meta(rootId),
      ...[child, other].map((id) =>
        event("item_completed", {
          thread_id: rootId,
          item: { type: "SubAgentActivity", kind: "started", agent_thread_id: id },
        }),
      ),
    ),
  );
  writeFileSync(
    file(child),
    lines(
      meta(child, rootId),
      meta(rootId),
      message("copied parent text"),
      event("task_started", { turn_id: "01a2662e-68ed-7801-8d57-58cdbe8b3ac1" }),
      message("child reply"),
      request,
      request,
      event("task_complete", {}),
    ),
  );
  writeFileSync(file(other), lines(meta(other, "a different parent"), message("unrelated")));
  const tracker = new SubagentTracker(file(rootId), "codex", d);
  expect(tracker.poll()).toMatchObject([
    {
      agent: {
        id: child,
        status: "completed",
        usage: { inputTokens: 40, cacheReadTokens: 60, outputTokens: 10, costUsd: null, turns: 1 },
      },
      entries: [{ text: "child reply" }],
    },
    { agent: { id: other, usage: null }, entries: [] },
  ]);
  expect(tracker.poll()).toEqual([]);
});

const forkTurn = (extra: object, message: object) => ({
  sessionId: "r",
  type: "assistant",
  timestamp: at,
  ...extra,
  message: { model: "claude-sonnet-4", ...message },
});

it.each(["marked", "unmarked"])(
  "does not count the parent turn copied into a %s Claude fork",
  (kind) => {
    const d = dir(),
      root = join(d, "r.jsonl"),
      folder = join(d, "r/subagents");
    mkdirSync(folder, { recursive: true });
    const content = [{ type: "tool_use", name: "Agent", id: "spawn", input: {} }];
    const spawn = { id: "m1", content };
    // The copy is taken while the turn streams, so its usage can differ.
    const parentTurn = forkTurn(
      { uuid: "p1", requestId: "q1" },
      { ...spawn, usage: { input_tokens: 1000, output_tokens: 50 } },
    );
    // A marked copy is recognized before the parent's own line is on disk.
    writeFileSync(root, kind === "marked" ? "" : lines(parentTurn));
    writeFileSync(join(folder, "agent-f.meta.json"), JSON.stringify({ toolUseId: "spawn" }));
    const fork = { agentId: "f", isSidechain: true };
    writeFileSync(
      join(folder, "agent-f.jsonl"),
      lines(
        ...(kind === "marked"
          ? [{ type: "fork-context-ref", agentId: "f", parentSessionId: "r" }]
          : []),
        forkTurn(
          { ...fork, uuid: "c1", requestId: "q1" },
          { ...spawn, usage: { input_tokens: 1000, output_tokens: 2 } },
        ),
        {
          ...fork,
          sessionId: "r",
          type: "user",
          uuid: "c2",
          timestamp: at,
          message: { content: "go" },
        },
        forkTurn(
          { ...fork, uuid: "c3", requestId: "q2" },
          {
            id: "m2",
            content: [{ type: "text", text: "done" }],
            usage: { input_tokens: 10, output_tokens: 3 },
          },
        ),
      ),
    );
    const [{ agent }] = new SubagentTracker(root, "claude").poll();
    expect(agent).toMatchObject({
      // The copied spawn does not make the fork its own parent.
      parentId: null,
      entryCount: 3,
      usage: { turns: 1, inputTokens: 10, outputTokens: 3 },
    });
  },
);

it.each([true, false])(
  "starts an older Codex fork after its parent's running total (session_meta copied: %s)",
  (copiedMeta) => {
    const d = dir(),
      folder = join(d, "sessions/2026/12/11");
    mkdirSync(folder, { recursive: true });
    const rootId = "01a2662e-589e-7c22-814a-3adc3e9d60b2",
      child = "01a2662e-68d3-7640-9c11-870d5cce7f8a";
    const file = (id: string) => join(folder, `rollout-time-${id}.jsonl`);
    const event = (type: string, extra: object) => ({
      type: "event_msg",
      timestamp: at,
      payload: { type, ...extra },
    });
    const usage = (input: number, cached: number, output: number) => ({
      input_tokens: input,
      cached_input_tokens: cached,
      output_tokens: output,
    });
    const tokens = (total: object, last: object) =>
      event("token_count", { info: { total_token_usage: total, last_token_usage: last } });
    const parentTurn = [
      event("task_started", { turn_id: "01a2662e-5900-7c22-814a-3adc3e9d60b2" }),
      event("agent_message", { message: "parent text" }),
      tokens(usage(1000, 400, 50), usage(1000, 400, 50)),
    ];
    const meta = { type: "session_meta", payload: { id: rootId, cwd: d } };
    writeFileSync(
      file(rootId),
      lines(
        meta,
        ...parentTurn,
        event("item_completed", {
          thread_id: rootId,
          item: { type: "SubAgentActivity", kind: "started", agent_thread_id: child },
        }),
      ),
    );
    writeFileSync(
      file(child),
      lines(
        {
          type: "session_meta",
          payload: {
            id: child,
            forked_from_id: rootId,
            source: { subagent: { thread_spawn: { parent_thread_id: rootId } } },
          },
        },
        ...(copiedMeta ? [meta] : []),
        ...parentTurn,
        event("task_started", { turn_id: "01a2662e-68ed-7801-8d57-58cdbe8b3ac1" }),
        // A rate-limit refresh repeats the inherited total.
        tokens(usage(1000, 400, 50), usage(1000, 400, 50)),
        event("agent_message", { message: "child text" }),
        tokens(usage(1010, 404, 53), usage(10, 4, 3)),
      ),
    );
    const [{ agent, entries }] = new SubagentTracker(file(rootId), "codex", d).poll();
    expect(agent.usage).toMatchObject({
      turns: 1,
      inputTokens: 6,
      cacheReadTokens: 4,
      outputTokens: 3,
    });
    expect(entries).toMatchObject([{ text: "child text" }]);
  },
);
