"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, GitFork, PanelRightClose } from "lucide-react";
import {
  formatTokens,
  formatUsd,
  type LocalTranscriptEntry,
  type SessionSubagent,
} from "@optio/shared";
import { api } from "@/lib/api-client";
import { AgentAvatar } from "./agent-avatar";
import { TranscriptView } from "./local/transcript-view";
import { selectSubagent, useSubagentDirectory, useSubagentSelection } from "./subagent-navigation";

export function SubagentInspector({
  owner,
  agents,
  history,
  primary = true,
}: {
  owner: string;
  agents: SessionSubagent[];
  history: (agent: SessionSubagent) => ReactNode;
  primary?: boolean;
}) {
  const selection = useSubagentSelection();
  const trigger = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => setSlot(document.getElementById("subagent-pane-slot")), []);
  useEffect(() => {
    useSubagentDirectory.setState((s) => ({ sources: { ...s.sources, [owner]: agents } }));
    return () =>
      useSubagentDirectory.setState((s) => {
        const sources = { ...s.sources };
        delete sources[owner];
        return { sources };
      });
  }, [owner, agents]);
  const agent =
    agents.find((a) => a.id === selection.id) ??
    (selection.id === "1" && primary ? agents[0] : undefined);
  const open = !!agent && (!selection.owner || selection.owner === owner);
  function close() {
    selectSubagent(owner, null);
    trigger.current?.focus({ preventScroll: true });
  }
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        selectSubagent(owner, null);
        trigger.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open, owner]);
  if (!agents.length) return null;
  const usage = agent?.usage;
  const total =
    usage &&
    usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const duration =
    agent?.startedAt && agent.lastActivityAt
      ? Math.max(0, (Date.parse(agent.lastActivityAt) - Date.parse(agent.startedAt)) / 1000)
      : null;
  const parent = agents.find((a) => a.id === agent?.parentId);
  function resize(next: number) {
    if (!slot?.parentElement) return;
    const available =
      slot.parentElement.clientWidth -
      (slot.parentElement.querySelector("aside")?.clientWidth ?? 0);
    setWidth(Math.max(280, Math.min(next, available - 300, window.innerWidth * 0.62)));
  }
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls="subagent-detail"
        onClick={() => (open ? close() : selectSubagent(owner, agents[0]!.id))}
        className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs text-text hover:bg-bg-hover"
      >
        <GitFork className="size-3.5" /> Subagents{" "}
        <span className="tabular-nums text-text-muted">{agents.length}</span>
      </button>
      {open &&
        agent &&
        slot &&
        createPortal(
          <aside
            id="subagent-detail"
            aria-label="Subagent details"
            className="subagent-detail relative flex h-full min-h-0 flex-col border-l border-border bg-bg"
            style={width ? { width } : undefined}
          >
            <div
              role="separator"
              aria-label="Resize subagent pane"
              aria-orientation="vertical"
              tabIndex={0}
              aria-valuemin={280}
              aria-valuemax={Math.round(window.innerWidth * 0.62)}
              aria-valuenow={Math.round(width ?? slot.clientWidth)}
              className="absolute -left-1 inset-y-0 z-10 hidden w-2 cursor-col-resize touch-none hover:bg-primary/25 focus-visible:bg-primary/40 md:block"
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                e.preventDefault();
              }}
              onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId))
                  resize(slot.getBoundingClientRect().right - e.clientX);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                  e.preventDefault();
                  resize(slot.clientWidth + (e.key === "ArrowLeft" ? 24 : -24));
                }
              }}
              onDoubleClick={() => setWidth(null)}
            />
            <header className="shrink-0 border-b border-border/70 bg-bg-card/40 px-4 pt-3 pb-3">
              <div className="flex items-center justify-between gap-2 text-xs text-text-muted">
                <span className="inline-flex items-center gap-1.5">
                  <GitFork className="size-3.5" />
                  Subagent{parent && ` · ${parent.name}`}
                </span>
                <button
                  type="button"
                  aria-label="Close subagent pane"
                  title="Close subagent pane (Esc)"
                  onClick={close}
                  className="rounded p-1.5 hover:bg-bg-hover hover:text-text"
                >
                  <PanelRightClose className="size-4" />
                </button>
              </div>
              <div className="mt-2 flex min-w-0 items-center gap-2.5">
                <AgentAvatar
                  runtime={agent.runtime === "claude" ? "claude-code" : "codex"}
                  className="size-8 shrink-0"
                />
                <div className="min-w-0">
                  {agents.length > 1 ? (
                    <select
                      aria-label="Subagent session"
                      className="max-w-full truncate bg-transparent text-sm font-semibold text-text-heading"
                      value={agent.id}
                      onChange={(e) => selectSubagent(owner, e.target.value)}
                    >
                      {agents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <h2
                      className="truncate text-sm font-semibold text-text-heading"
                      title={agent.name}
                    >
                      {agent.name}
                    </h2>
                  )}
                  <div className="mt-0.5 flex items-center gap-1.5 text-xs text-text-muted">
                    <span
                      className={`size-1.5 rounded-full ${agent.status === "running" ? "bg-primary" : agent.status === "failed" ? "bg-error" : "bg-text-muted/50"}`}
                    />
                    {agent.status} ·{" "}
                    {usage?.model ?? (agent.runtime === "claude" ? "Claude Code" : "Codex")}
                  </div>
                </div>
              </div>
            </header>
            <details className="group shrink-0 border-b border-border/70">
              <summary
                aria-label="Usage details"
                className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-xs text-text-muted hover:bg-bg-hover"
              >
                <span>
                  {agent.toolCalls} tool {agent.toolCalls === 1 ? "call" : "calls"}
                </span>{" "}
                ·{" "}
                <span>{total != null ? `${formatTokens(total)} tokens` : "Usage unavailable"}</span>
                {usage?.costUsd != null && (
                  <>
                    {" "}
                    · <span title="Estimated cost">{formatUsd(usage.costUsd)} est.</span>
                  </>
                )}
                <ChevronDown className="ml-auto size-3.5 group-open:rotate-180" />
                <span className="sr-only">Usage details</span>
              </summary>
              <dl className="grid grid-cols-2 gap-2 px-4 pb-3 text-xs">
                {[
                  ["Uncached input", usage?.inputTokens],
                  ["Output tokens", usage?.outputTokens],
                  ["Cache read", usage?.cacheReadTokens],
                  ["Cache write", usage?.cacheWriteTokens],
                  ["API calls", usage?.turns],
                  ["Active span", duration == null ? null : `${duration.toFixed(1)} s`],
                  [
                    "Estimated cost",
                    usage?.costUsd == null ? null : `$${usage.costUsd.toFixed(4)}`,
                  ],
                  ["Recorded entries", agent.entryCount],
                ].map(([k, v]) => (
                  <div
                    key={k}
                    className="flex justify-between gap-2 border-b border-border/40 py-1"
                  >
                    <dt className="text-text-muted">{k}</dt>
                    <dd className="tabular-nums">{v?.toLocaleString() ?? "Unavailable"}</dd>
                  </div>
                ))}
              </dl>
            </details>
            <div className="min-h-0 flex-1">{history(agent)}</div>
          </aside>,
          slot,
        )}
    </>
  );
}

export function ChildTranscript({
  entries,
  runtime,
}: {
  entries: LocalTranscriptEntry[];
  runtime: SessionSubagent["runtime"];
}) {
  if (!entries.length)
    return <p className="text-sm text-text-muted">No child transcript has been recorded.</p>;
  return (
    <div className="h-full min-h-0 overflow-hidden">
      <TranscriptView
        runtime={runtime === "claude" ? "claude-code" : "codex"}
        entries={
          entries[0]?.role === "user" && !entries[0].source
            ? [{ ...entries[0], source: "prompt" }, ...entries.slice(1)]
            : entries
        }
        live={false}
        compact
      />
    </div>
  );
}

function LocalHistory({ terminalId, agent }: { terminalId: string; agent: SessionSubagent }) {
  const [entries, setEntries] = useState<LocalTranscriptEntry[]>([]);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const after = entries.at(-1)?.seq ?? 0;
  useEffect(() => {
    if (after >= agent.entryCount) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const page = await api.getLocalSubagentHistory(terminalId, agent.id, after);
        if (stopped) return;
        setError(false);
        if (page.entries.length) setEntries((prev) => [...prev, ...page.entries]);
        else timer = setTimeout(read, 2000);
      } catch {
        if (!stopped) setError(true);
      }
    }
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [terminalId, agent.id, agent.entryCount, after, retry]);
  return (
    <>
      {error && <button onClick={() => setRetry((r) => r + 1)}>Retry loading history</button>}
      {entries.length || !agent.entryCount ? (
        <ChildTranscript runtime={agent.runtime} entries={entries} />
      ) : (
        !error && <p>Loading history…</p>
      )}
    </>
  );
}

export function LocalSubagents({
  terminalId,
  live,
  primary = true,
}: {
  terminalId: string;
  live: boolean;
  primary?: boolean;
}) {
  const [agents, setAgents] = useState<SessionSubagent[]>([]);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const started = Date.now();
    async function read() {
      let again = live;
      try {
        const res = await api.getLocalSubagents(terminalId);
        if (stopped) return;
        setAgents(res.agents);
        again ||= res.backfilling && Date.now() - started < 30000;
      } catch {
        again ||= Date.now() - started < 15000;
      }
      if (again && !stopped) timer = setTimeout(read, live ? 4000 : 1500);
    }
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [terminalId, live]);
  return (
    <SubagentInspector
      owner={terminalId}
      agents={agents}
      primary={primary}
      history={(agent) => <LocalHistory key={agent.id} terminalId={terminalId} agent={agent} />}
    />
  );
}
