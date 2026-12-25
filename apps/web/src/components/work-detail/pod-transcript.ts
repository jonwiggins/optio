import type { LocalTranscriptEntry } from "@optio/shared";
import type { LogEntry } from "@/hooks/use-logs";
import type { UserMessage } from "../log-viewer";

/**
 * A message somebody else sent folds to its first line, which only says where
 * it came from. Start that line with what it says, too.
 */
function withPreview(text: string, frame: unknown): string {
  const origin = (frame as { origin?: string } | undefined)?.origin;
  const [from, ...parts] = text.split("\n\n");
  const body = parts.join("\n\n");
  if (!body || !["agent", "team", "board"].includes(origin ?? "")) return text;
  // Board posts are quoted, each under a line naming its author.
  const lines = body.split("\n");
  const said = origin === "board" ? lines.filter((l) => l.startsWith("> ")) : lines;
  const start = said
    .map((l) => l.replace(/^> /, "").trim())
    .filter(Boolean)
    .join(" ");
  const short = start.length > 120 ? start.slice(0, 120).trimEnd() + "…" : start;
  return `${from.replace(/:$/, "")}: ${short}\n${body}`;
}

/** Adapt only the events supplied by the session API. Repository pods deliberately
 * omit commands and tool output. Never attempt to retrieve them from the shell. */
export function podTranscript(
  logs: LogEntry[],
  messages: UserMessage[],
  prompt?: string,
): LocalTranscriptEntry[] {
  const events: (LogEntry | UserMessage)[] = [...messages, ...logs];
  events.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const entries: LocalTranscriptEntry[] = [];
  let turn = 0;
  for (const event of events) {
    const seq = entries.length + 1;
    const entry: LocalTranscriptEntry = {
      seq,
      at: event.timestamp,
      role: "assistant",
      kind: "text",
      text: "text" in event ? event.text : event.content,
      detail: null,
      toolName: null,
      toolUseId: null,
      isError: false,
    };
    if ("text" in event) {
      turn++;
      entry.role = "user";
      if (seq === 1 && prompt && event.text === prompt) entry.source = "prompt";
    } else {
      const meta = event.metadata;
      switch (event.logType) {
        case "tool_use":
        case "tool_result": {
          entry.kind = event.logType;
          const id = meta?.toolUseId ?? meta?.tool_use_id;
          if (typeof id === "string" && id) entry.toolUseId = `id:${turn}:${id}`;
          if (entry.kind === "tool_use") {
            entry.toolName = typeof meta?.toolName === "string" ? meta.toolName : "Tool";
          } else {
            entry.role = "tool";
            entry.isError = meta?.isError === true || event.stream === "stderr";
          }
          break;
        }
        case "thinking":
          entry.kind = "thinking";
          break;
        case "text":
          break;
        default:
          entry.role = "system";
          entry.text = withPreview(entry.text, meta?.frame);
          entry.isError = event.logType === "error" || event.stream === "stderr";
      }
    }
    entries.push(entry);
  }
  // Repo pods omit IDs and legacy Claude supplies one only on the call.
  // Reserve explicit matches first, even when the result arrives later.
  const identifiedResults = new Set(
    entries.filter((e) => e.kind === "tool_result" && e.toolUseId).map((e) => e.toolUseId),
  );
  let outstanding = 0;
  for (const [index, entry] of entries.entries()) {
    if (entry.role === "user") outstanding = 0;
    if (entry.kind === "tool_use") outstanding++;
    if (entry.kind !== "tool_result") continue;
    const call = entries[index - 1];
    if (
      !entry.toolUseId &&
      outstanding === 1 &&
      call?.kind === "tool_use" &&
      !identifiedResults.has(call.toolUseId)
    ) {
      call.toolUseId ??= "pair:" + call.seq;
      entry.toolUseId = call.toolUseId;
    }
    outstanding = Math.max(0, outstanding - 1);
  }
  return entries;
}
