import { useMemo } from "react";
import type { LogEntry } from "@/hooks/use-logs";
import type { SubagentBatch, LocalTranscriptEntry } from "@optio/shared";
import { ChildTranscript, SubagentInspector } from "../subagent-inspector";

// Child batches belong to the inspector, never to the parent's transcript.
export function useLogSubagents(allLogs: LogEntry[], owner?: string) {
  const { logs, children } = useMemo(() => {
    const logs: LogEntry[] = [];
    const children = new Map<
      string,
      { agent: SubagentBatch["agent"]; entries: Map<number, LocalTranscriptEntry> }
    >();
    for (const log of allLogs) {
      const frame = log.metadata?.frame as { type?: string; batch?: SubagentBatch } | undefined;
      const batch = (log.metadata?.subagent ?? (frame?.type === "subagent" && frame.batch)) as
        SubagentBatch | undefined;
      if (!batch?.agent?.id || !Array.isArray(batch.entries)) {
        logs.push(log);
        continue;
      }
      const child = children.get(batch.agent.id) ?? { agent: batch.agent, entries: new Map() };
      child.agent = batch.agent;
      for (const entry of batch.entries) child.entries.set(entry.seq, entry);
      children.set(child.agent.id, child);
    }
    return { logs, children };
  }, [allLogs]);
  const childAgents = useMemo(() => Array.from(children.values(), (c) => c.agent), [children]);
  return {
    logs,
    inspector: children.size > 0 && (
      <SubagentInspector
        owner={owner ?? children.keys().next().value!}
        agents={childAgents}
        history={(agent) => (
          <ChildTranscript
            runtime={agent.runtime}
            entries={Array.from(children.get(agent.id)!.entries.values()).sort(
              (a, b) => a.seq - b.seq,
            )}
          />
        )}
      />
    ),
  };
}
