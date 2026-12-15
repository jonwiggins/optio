import type { LocalTranscriptEntry } from "@optio/shared";
import type { LogEntry } from "@/hooks/use-logs";
import type { UserMessage } from "../log-viewer";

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
            // Redacted pod frames have no ids. Only join adjacent anonymous
            // pairs, never guess across turns or an identified call.
            const previous = entries.at(-1);
            if (!entry.toolUseId && previous?.kind === "tool_use" && !previous.toolUseId) {
              previous.toolUseId = entry.toolUseId = "pair:" + previous.seq;
            }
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
          entry.isError = event.logType === "error" || event.stream === "stderr";
      }
    }
    entries.push(entry);
  }
  return entries;
}
