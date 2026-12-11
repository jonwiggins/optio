import { sanitizeJson, type AgentLogEntry } from "@optio/shared";
import { subagentBatchSchema } from "../schemas/subagent.js";

/** Use existing scoped run logs and their replay cursor, independently of billing. */
export function subagentLog(raw: unknown, taskId: string): AgentLogEntry[] {
  const parsed = subagentBatchSchema.safeParse(raw);
  if (!parsed.success) return [];
  const { agent, entries } = sanitizeJson(parsed.data);
  return [
    {
      taskId,
      timestamp: new Date().toISOString(),
      type: "system",
      content: `Subagent · ${agent.name} · ${agent.status} · ${entries.at(-1)?.seq ?? agent.entryCount}`,
      metadata: { subagent: { agent, entries } },
    },
  ];
}
