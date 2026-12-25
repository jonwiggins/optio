import { subagentLog } from "./subagent-log.js";
import type { AgentLogEntry } from "@optio/shared";

/**
 * Parse a single NDJSON line from the Codex CLI's --json output.
 *
 * Current Codex outputs one JSON object per line:
 * - { type: "thread.started", thread_id: "..." }
 * - { type: "item.completed", item: { id, type: "agent_message"|"reasoning"|"command_execution"|"mcp_tool_call"|"file_change"|"web_search"|"error", ... } }
 * - { type: "turn.completed", usage: { input_tokens, cached_input_tokens, output_tokens } }
 * - { type: "turn.failed", error: { message: "..." } }
 *
 * Older Codex versions output:
 * - { type: "message", role: "assistant"|"system", content: "..." }
 * - { type: "function_call", name: "shell"|"...", call_id: "...", arguments: "..." }
 * - { type: "function_call_output", call_id: "...", output: "..." }
 * - { type: "error", message: "..." }
 * - Events with usage data (input_tokens, output_tokens)
 *
 * Returns multiple entries per line when a message contains structured content.
 */
export function parseCodexEvent(
  line: string,
  taskId: string,
): { entries: AgentLogEntry[]; sessionId?: string; isTerminal?: boolean } {
  let event: any;
  try {
    event = JSON.parse(line);
  } catch {
    // Not JSON — raw text from shell/git
    if (!line.trim()) return { entries: [] };
    const clean = line.replace(/\x1b\[[0-9;]*[a-zA-Z]|\r/g, "").trim();
    if (!clean || clean.length < 2) return { entries: [] };
    return {
      entries: [{ taskId, timestamp: new Date().toISOString(), type: "text", content: clean }],
    };
  }

  if (event?.type === "optio.prior-usage") return { entries: [] };
  if (event?.type === "optio.subagent") return { entries: subagentLog(event.batch, taskId) };
  const timestamp = new Date().toISOString();
  const entries: AgentLogEntry[] = [];

  // Extract session/conversation ID if present
  const sessionId = (event.thread_id ?? event.id ?? event.session_id ?? event.conversation_id) as
    string | undefined;

  // `item.started` / `item.updated` repeat an item while it runs; only the completed one is logged.
  if (event.type === "item.completed" && event.item) {
    return { entries: parseCodexItem(event.item, taskId, timestamp, sessionId), sessionId };
  }

  if (event.type === "turn.failed") {
    entries.push({
      taskId,
      timestamp,
      sessionId,
      type: "error",
      content: event.error?.message ?? JSON.stringify(event),
    });
    return { entries, sessionId };
  }

  // System message or init
  if (event.type === "message" && event.role === "system") {
    const content =
      typeof event.content === "string" ? event.content : JSON.stringify(event.content);
    if (content?.trim()) {
      entries.push({
        taskId,
        timestamp,
        sessionId,
        type: "system",
        content,
      });
    }
    return { entries, sessionId };
  }

  // Assistant message
  if (event.type === "message" && event.role === "assistant") {
    const content =
      typeof event.content === "string"
        ? event.content
        : Array.isArray(event.content)
          ? event.content
              .map((block: any) => {
                if (typeof block === "string") return block;
                if (block.type === "text") return block.text;
                if (block.type === "output_text") return block.text;
                return "";
              })
              .filter(Boolean)
              .join("\n")
          : "";
    if (content?.trim()) {
      entries.push({
        taskId,
        timestamp,
        sessionId,
        type: "text",
        content,
      });
    }

    // Check for usage data in the message event
    const usage = event.usage ?? event.response?.usage;
    if (usage) {
      const meta: string[] = [];
      const inputTokens = usage.input_tokens ?? usage.prompt_tokens ?? 0;
      const outputTokens = usage.output_tokens ?? usage.completion_tokens ?? 0;
      if (inputTokens) meta.push(`${inputTokens} input tokens`);
      if (outputTokens) meta.push(`${outputTokens} output tokens`);
      if (event.total_cost_usd) meta.push(`$${event.total_cost_usd.toFixed(4)}`);
      if (meta.length) {
        entries.push({
          taskId,
          timestamp,
          sessionId,
          type: "info",
          content: `Usage: ${meta.join(" · ")}`,
          metadata: {
            inputTokens,
            outputTokens,
            cost: event.total_cost_usd,
          },
        });
      }
    }
    return { entries, sessionId };
  }

  // Function call (tool use)
  if (event.type === "function_call") {
    const args = parseArgs(event.arguments);
    const formatted = formatCodexToolUse(event.name, args);
    entries.push({
      taskId,
      timestamp,
      sessionId,
      type: "tool_use",
      content: formatted,
      metadata: {
        toolName: event.name,
        toolInput: args,
        toolUseId: event.call_id,
      },
    });
    return { entries, sessionId };
  }

  // Function call output (tool result)
  if (event.type === "function_call_output") {
    const output = typeof event.output === "string" ? event.output : JSON.stringify(event.output);
    const trimmed = clipResult(output);
    if (trimmed.trim()) {
      entries.push({
        taskId,
        timestamp,
        sessionId,
        type: "tool_result",
        content: trimmed,
        metadata: { toolUseId: event.call_id },
      });
    }
    return { entries, sessionId };
  }

  // Error event
  if (event.type === "error") {
    const msg = event.message ?? event.error ?? JSON.stringify(event);
    entries.push({
      taskId,
      timestamp,
      sessionId,
      type: "error",
      content: msg,
    });
    return { entries, sessionId };
  }

  // Reasoning/thinking event (some Codex models output this)
  if (event.type === "reasoning") {
    const content = typeof event.content === "string" ? event.content : "";
    if (content.trim()) {
      entries.push({
        taskId,
        timestamp,
        sessionId,
        type: "thinking",
        content,
      });
    }
    return { entries, sessionId };
  }

  // Generic event with usage data (summary)
  if (event.usage || event.response?.usage) {
    const usage = event.usage ?? event.response.usage;
    const inputTokens = usage.input_tokens ?? usage.prompt_tokens ?? 0;
    const outputTokens = usage.output_tokens ?? usage.completion_tokens ?? 0;
    const meta: string[] = [];
    if (inputTokens) meta.push(`${inputTokens} input tokens`);
    if (outputTokens) meta.push(`${outputTokens} output tokens`);
    if (event.total_cost_usd) meta.push(`$${event.total_cost_usd.toFixed(4)}`);
    if (meta.length) {
      entries.push({
        taskId,
        timestamp,
        sessionId,
        type: "info",
        content: `Usage: ${meta.join(" · ")}`,
        metadata: {
          inputTokens,
          outputTokens,
          cost: event.total_cost_usd,
        },
      });
    }
    return { entries, sessionId };
  }

  // Unknown JSON event — skip
  return { entries: [], sessionId };
}

/** The entries one completed thread item (`item.completed`) contributes. */
function parseCodexItem(
  item: any,
  taskId: string,
  timestamp: string,
  sessionId: string | undefined,
): AgentLogEntry[] {
  const base = { taskId, timestamp, sessionId };
  const toolUse = (toolName: string, toolInput: Record<string, unknown> | undefined) => ({
    ...base,
    type: "tool_use" as const,
    content: formatCodexToolUse(toolName, toolInput),
    metadata: { toolName, toolInput, toolUseId: item.id },
  });
  const toolResult = (output: string, exitCode?: number): AgentLogEntry[] =>
    output.trim()
      ? [
          {
            ...base,
            type: "tool_result",
            content: clipResult(output),
            metadata: { toolUseId: item.id, exitCode },
          },
        ]
      : [];

  switch (item.type) {
    case "agent_message":
      return item.text?.trim() ? [{ ...base, type: "text", content: item.text }] : [];
    case "reasoning":
      return item.text?.trim() ? [{ ...base, type: "thinking", content: item.text }] : [];
    case "command_execution":
      return [
        toolUse("shell", { command: item.command }),
        ...toolResult(String(item.aggregated_output ?? ""), item.exit_code ?? undefined),
      ];
    case "mcp_tool_call": {
      const output = item.error
        ? String(item.error.message ?? "")
        : Array.isArray(item.result?.content)
          ? item.result.content.map((c: any) => c?.text ?? "").join("")
          : item.result != null
            ? JSON.stringify(item.result)
            : "";
      return [
        toolUse(`${item.server ?? "mcp"}__${item.tool ?? ""}`, parseArgs(item.arguments)),
        ...toolResult(output),
      ];
    }
    case "file_change": {
      const paths = (Array.isArray(item.changes) ? item.changes : [])
        .map((c: any) => c?.path)
        .filter(Boolean)
        .join(", ");
      return [toolUse("edit_file", { path: paths })];
    }
    case "web_search":
      return [toolUse("search", { query: item.query })];
    // Non-fatal notices ("Falling back from WebSockets…"); fatal ones arrive as `turn.failed`.
    case "error":
      return item.message ? [{ ...base, type: "system", content: item.message }] : [];
    default:
      return [];
  }
}

function clipResult(output: string): string {
  return output.length > 300 ? output.slice(0, 300) + "…" : output;
}

/** Parse function call arguments (may be a JSON string or object) */
function parseArgs(args: unknown): Record<string, unknown> | undefined {
  if (!args) return undefined;
  if (typeof args === "object") return args as Record<string, unknown>;
  if (typeof args === "string") {
    try {
      return JSON.parse(args);
    } catch {
      return { raw: args };
    }
  }
  return undefined;
}

/** Format a Codex tool use into a concise human-readable string */
function formatCodexToolUse(name: string, args: Record<string, unknown> | undefined): string {
  if (!name) return "unknown tool";
  if (!args) return name;

  switch (name) {
    case "shell":
    case "bash":
    case "terminal":
      return `$ ${String(args.command ?? args.cmd ?? "")
        .split("\n")[0]
        .slice(0, 120)}`;
    case "read_file":
    case "readFile":
      return `Read ${args.path ?? args.file_path ?? ""}`;
    case "write_file":
    case "writeFile":
    case "create_file":
      return `Write ${args.path ?? args.file_path ?? ""}`;
    case "edit_file":
    case "editFile":
    case "apply_diff":
      return `Edit ${args.path ?? args.file_path ?? ""}`;
    case "search":
    case "grep":
      return `Search: ${args.query ?? args.pattern ?? ""}`;
    case "list_dir":
    case "listDir":
      return `List ${args.path ?? args.dir ?? "."}`;
    default:
      return name;
  }
}
