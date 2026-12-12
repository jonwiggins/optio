import { describe, it, expect } from "vitest";
import { parseCodexEvent } from "./codex-event-parser.js";

const TASK_ID = "test-task-456";

describe("parseCodexEvent", () => {
  it("parses system message", () => {
    const line = JSON.stringify({
      type: "message",
      role: "system",
      content: "You are a coding assistant.",
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].type).toBe("system");
    expect(result.entries[0].content).toBe("You are a coding assistant.");
  });

  it("parses assistant text message", () => {
    const line = JSON.stringify({
      type: "message",
      role: "assistant",
      content: "I will fix this bug.",
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].type).toBe("text");
    expect(result.entries[0].content).toBe("I will fix this bug.");
  });

  it("parses assistant message with array content", () => {
    const line = JSON.stringify({
      type: "message",
      role: "assistant",
      content: [
        { type: "text", text: "Part 1" },
        { type: "output_text", text: "Part 2" },
      ],
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].type).toBe("text");
    expect(result.entries[0].content).toBe("Part 1\nPart 2");
  });

  it("parses function call (shell)", () => {
    const line = JSON.stringify({
      type: "function_call",
      name: "shell",
      call_id: "call-1",
      arguments: JSON.stringify({ command: "git status" }),
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].type).toBe("tool_use");
    expect(result.entries[0].content).toBe("$ git status");
    expect(result.entries[0].metadata?.toolName).toBe("shell");
    expect(result.entries[0].metadata?.toolUseId).toBe("call-1");
  });

  it("parses function call (read_file)", () => {
    const line = JSON.stringify({
      type: "function_call",
      name: "read_file",
      arguments: { path: "/src/main.ts" },
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries[0].content).toBe("Read /src/main.ts");
  });

  it("parses function call (write_file)", () => {
    const line = JSON.stringify({
      type: "function_call",
      name: "write_file",
      arguments: { path: "/src/new.ts" },
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries[0].content).toBe("Write /src/new.ts");
  });

  it("parses function call (edit_file)", () => {
    const line = JSON.stringify({
      type: "function_call",
      name: "apply_diff",
      arguments: { path: "/src/main.ts" },
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries[0].content).toBe("Edit /src/main.ts");
  });

  it("parses function call output", () => {
    const line = JSON.stringify({
      type: "function_call_output",
      call_id: "call-1",
      output: "On branch main\nnothing to commit",
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].type).toBe("tool_result");
    expect(result.entries[0].content).toContain("On branch main");
  });

  it("truncates long function call output", () => {
    const longOutput = "x".repeat(500);
    const line = JSON.stringify({
      type: "function_call_output",
      call_id: "call-1",
      output: longOutput,
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries[0].content.length).toBeLessThan(400);
    expect(result.entries[0].content).toContain("\u2026");
  });

  it("parses error event", () => {
    const line = JSON.stringify({
      type: "error",
      message: "API key is invalid",
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].type).toBe("error");
    expect(result.entries[0].content).toBe("API key is invalid");
  });

  it("parses reasoning event as thinking", () => {
    const line = JSON.stringify({
      type: "reasoning",
      content: "Let me analyze this code...",
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].type).toBe("thinking");
    expect(result.entries[0].content).toBe("Let me analyze this code...");
  });

  it("extracts session ID from event", () => {
    const line = JSON.stringify({
      type: "message",
      role: "assistant",
      content: "Hello",
      id: "session-abc",
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.sessionId).toBe("session-abc");
  });

  it("handles non-JSON lines as raw text", () => {
    const result = parseCodexEvent("[optio] Running OpenAI Codex...", TASK_ID);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].type).toBe("text");
    expect(result.entries[0].content).toBe("[optio] Running OpenAI Codex...");
  });

  it("strips terminal control sequences", () => {
    const result = parseCodexEvent("\x1b[32mgreen text\x1b[0m\r", TASK_ID);
    expect(result.entries[0].content).toBe("green text");
  });

  it("skips empty lines", () => {
    expect(parseCodexEvent("", TASK_ID).entries).toHaveLength(0);
    expect(parseCodexEvent("   ", TASK_ID).entries).toHaveLength(0);
  });

  it("parses usage data in message event", () => {
    const line = JSON.stringify({
      type: "message",
      role: "assistant",
      content: "Done",
      usage: { input_tokens: 1000, output_tokens: 500 },
    });
    const result = parseCodexEvent(line, TASK_ID);
    // Should have text entry + info entry for usage
    expect(result.entries.length).toBeGreaterThanOrEqual(2);
    const infoEntry = result.entries.find((e) => e.type === "info");
    expect(infoEntry).toBeDefined();
    expect(infoEntry?.content).toContain("1000 input tokens");
    expect(infoEntry?.metadata?.inputTokens).toBe(1000);
  });

  it("parses standalone usage event", () => {
    const line = JSON.stringify({
      usage: { prompt_tokens: 2000, completion_tokens: 1000 },
      total_cost_usd: 0.05,
    });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].type).toBe("info");
    expect(result.entries[0].content).toContain("$0.0500");
  });

  describe("current codex exec --json (item events)", () => {
    const parse = (event: object) => parseCodexEvent(JSON.stringify(event), TASK_ID);

    it("takes the session id from thread.started", () => {
      const result = parse({ type: "thread.started", thread_id: "thread-123" });
      expect(result.entries).toHaveLength(0);
      expect(result.sessionId).toBe("thread-123");
    });

    it("parses an agent message as text", () => {
      const result = parse({
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: "Hi! How can I help?" },
      });
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0].type).toBe("text");
      expect(result.entries[0].content).toBe("Hi! How can I help?");
    });

    it("parses reasoning as thinking", () => {
      const result = parse({
        type: "item.completed",
        item: { id: "item_0", type: "reasoning", text: "**Greeting the user**" },
      });
      expect(result.entries[0].type).toBe("thinking");
      expect(result.entries[0].content).toBe("**Greeting the user**");
    });

    it("parses a command execution as a tool call and its result", () => {
      const result = parse({
        type: "item.completed",
        item: {
          id: "item_2",
          type: "command_execution",
          command: "bash -lc 'git status'",
          aggregated_output: "On branch main\n",
          exit_code: 0,
          status: "completed",
        },
      });
      expect(result.entries.map((e) => e.type)).toEqual(["tool_use", "tool_result"]);
      expect(result.entries[0].content).toBe("$ bash -lc 'git status'");
      expect(result.entries[0].metadata?.toolUseId).toBe("item_2");
      expect(result.entries[1].content).toContain("On branch main");
      expect(result.entries[1].metadata?.toolUseId).toBe("item_2");
    });

    it("parses an MCP tool call and its result", () => {
      const result = parse({
        type: "item.completed",
        item: {
          id: "item_3",
          type: "mcp_tool_call",
          server: "posthog",
          tool: "projects-get",
          arguments: { limit: 1 },
          result: { content: [{ type: "text", text: '[{"id":1}]' }] },
          status: "completed",
        },
      });
      expect(result.entries.map((e) => e.type)).toEqual(["tool_use", "tool_result"]);
      expect(result.entries[0].metadata?.toolName).toBe("posthog__projects-get");
      expect(result.entries[1].content).toBe('[{"id":1}]');
    });

    it("parses a file change as an edit", () => {
      const result = parse({
        type: "item.completed",
        item: {
          id: "item_4",
          type: "file_change",
          changes: [{ path: "src/a.ts", kind: "update" }],
          status: "completed",
        },
      });
      expect(result.entries[0].type).toBe("tool_use");
      expect(result.entries[0].content).toBe("Edit src/a.ts");
    });

    it("skips started and updated items so nothing shows twice", () => {
      const item = { id: "item_1", type: "agent_message", text: "partial" };
      expect(parse({ type: "item.started", item }).entries).toHaveLength(0);
      expect(parse({ type: "item.updated", item }).entries).toHaveLength(0);
    });

    it("parses an error item as a system notice, since it does not end the turn", () => {
      const result = parse({
        type: "item.completed",
        item: { id: "item_0", type: "error", message: "Model metadata for `x` not found." },
      });
      expect(result.entries[0].type).toBe("system");
      expect(result.entries[0].content).toBe("Model metadata for `x` not found.");
    });

    it("parses turn.failed as an error", () => {
      const result = parse({ type: "turn.failed", error: { message: "401 Unauthorized" } });
      expect(result.entries[0].type).toBe("error");
      expect(result.entries[0].content).toBe("401 Unauthorized");
    });

    it("parses turn.completed usage", () => {
      const result = parse({
        type: "turn.completed",
        usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 40 },
      });
      expect(result.entries[0].type).toBe("info");
      expect(result.entries[0].metadata?.inputTokens).toBe(1200);
      expect(result.entries[0].metadata?.outputTokens).toBe(40);
    });
  });

  it("skips unknown JSON events", () => {
    const line = JSON.stringify({ type: "stream_delta", data: "partial" });
    const result = parseCodexEvent(line, TASK_ID);
    expect(result.entries).toHaveLength(0);
  });
});
