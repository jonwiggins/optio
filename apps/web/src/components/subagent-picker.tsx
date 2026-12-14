"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, Check, ChevronDown, CornerDownRight } from "lucide-react";
import { formatTokens, type SessionSubagent } from "@optio/shared";
import { cn } from "@/lib/utils";
import { AgentAvatar } from "./agent-avatar";
import { StateBadge } from "./state-badge";

export function subagentTokens({ usage }: SessionSubagent) {
  return (
    usage && usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  );
}

function AgentSummary({
  agent,
  detail,
  parent,
}: {
  agent: SessionSubagent;
  detail?: boolean;
  parent?: SessionSubagent;
}) {
  const tokens = subagentTokens(agent);
  const model = agent.usage?.model || (agent.runtime === "claude" ? "Claude Code" : "Codex");
  return (
    <>
      <AgentAvatar
        runtime={agent.runtime === "claude" ? "claude-code" : "codex"}
        className={detail ? "size-6" : "size-7"}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-1">
          <span
            className={cn(
              "text-sm font-semibold text-text-heading",
              detail ? "line-clamp-2 wrap-anywhere" : "truncate",
            )}
            title={agent.name}
          >
            {agent.name}
          </span>
          <StateBadge state={agent.status} />
        </span>
        <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-text-muted">
          <span className="truncate" title={model}>
            {model}
          </span>
          {detail && (
            <span className="tabular-nums">
              · {agent.toolCalls} tool {agent.toolCalls === 1 ? "call" : "calls"}
              {tokens != null && <> · {formatTokens(tokens)} tokens</>}
            </span>
          )}
        </span>
        {parent && (
          <span className="mt-1 flex items-center gap-1 text-xs text-text-muted">
            <CornerDownRight className="size-3 shrink-0" aria-hidden />
            <span className="truncate" title={parent.name}>
              From {parent.name}
            </span>
          </span>
        )}
      </span>
    </>
  );
}

/** Keep focus on the trigger. Arrowing around a live list must not load another transcript. */
export function SubagentPicker({
  agents,
  current,
  onSelect,
  onClose,
}: {
  agents: SessionSubagent[];
  current: SessionSubagent;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const listId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  // Undefined is closed. Null is the main session. Track the highlighted child
  // by ID so a newly discovered agent cannot shift Enter to a different row.
  const [highlight, setHighlight] = useState<string | null>();
  const typeahead = useRef({ text: "", time: 0 });
  const open = highlight !== undefined;
  const byId = new Map(agents.map((a) => [a.id, a]));
  const options = [null, ...agents];
  const active =
    highlight === null ? 0 : options.indexOf(byId.get(highlight ?? current.id) ?? current);
  const rowId = (index: number) => `${listId}-${index}`;
  const activeId = rowId(active);

  useEffect(() => {
    if (!open) return;
    function outside(e: PointerEvent) {
      if (!root.current?.contains(e.target as Node)) setHighlight(undefined);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  useEffect(() => {
    if (open) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeId]);

  if (agents.length === 1)
    return (
      <h2 className="mt-2 flex min-w-0 items-center gap-2.5">
        <AgentSummary agent={current} />
      </h2>
    );

  function choose(agent: SessionSubagent | null) {
    setHighlight(undefined);
    if (agent) {
      trigger.current?.focus({ preventScroll: true });
      onSelect(agent.id);
    } else onClose();
  }

  function keyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
    if (e.key === "Escape" && open) {
      e.preventDefault(); // Only the next Escape should close the inspector.
      setHighlight(undefined);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = open ? active + (e.key === "ArrowDown" ? 1 : -1) : active;
      setHighlight(options[Math.max(0, Math.min(next, agents.length))]?.id ?? null);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      setHighlight(e.key === "Home" ? null : agents[agents.length - 1]!.id);
    } else if ((e.key === "Enter" || e.key === " ") && open) {
      e.preventDefault();
      choose(options[active]!);
    } else if (e.key.length === 1 && e.key !== " ") {
      const now = Date.now();
      const { time, text } = typeahead.current;
      const prefix = (open && now - time < 650 ? text : "") + e.key.toLowerCase();
      typeahead.current = { time: now, text: prefix };
      const match = agents.find((a) => a.name.toLowerCase().startsWith(prefix));
      if (match) setHighlight(match.id);
    }
  }

  return (
    <div ref={root} className="relative mt-2">
      <button
        ref={trigger}
        type="button"
        role="combobox"
        aria-label="Subagent session"
        aria-description={`${current.name}, ${current.status}`}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? activeId : undefined}
        onClick={(e) => {
          e.currentTarget.focus({ preventScroll: true });
          setHighlight(open ? undefined : current.id);
        }}
        onKeyDown={keyDown}
        onBlur={() => setHighlight(undefined)}
        className="flex w-full min-w-0 items-center gap-2.5 rounded-xl border border-border bg-bg-card px-2.5 py-2 text-left transition-colors hover:border-primary/50 focus-visible:outline-2 focus-visible:outline-primary aria-expanded:border-primary/60"
      >
        <AgentSummary agent={current} />
        <ChevronDown
          aria-hidden
          className={cn("size-4 shrink-0 text-text-muted", open && "rotate-180 text-primary")}
        />
      </button>
      {open && (
        <div
          id={listId}
          role="listbox"
          aria-label="Subagent sessions"
          onMouseDown={(e) => e.preventDefault()}
          className="absolute inset-x-0 top-full z-30 mt-1.5 max-h-[min(30rem,calc(100dvh-12rem))] overflow-y-auto overscroll-contain rounded-xl border border-border bg-bg-card p-1 shadow-xl"
        >
          {options.map((agent, i) => {
            const selected = agent?.id === current.id;
            return (
              <button
                key={agent ? "child-" + agent.id : "main"}
                id={rowId(i)}
                type="button"
                role="option"
                aria-selected={selected}
                tabIndex={-1}
                onClick={() => choose(agent)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-lg border border-transparent p-2 text-left text-text hover:bg-bg-hover",
                  selected && "bg-primary/10",
                  active === i && "border-primary/50 bg-primary/5",
                )}
              >
                {agent ? (
                  <>
                    <AgentSummary
                      agent={agent}
                      detail
                      parent={agent.parentId ? byId.get(agent.parentId) : undefined}
                    />
                    {selected && <Check aria-hidden className="size-4 shrink-0 text-primary" />}
                  </>
                ) : (
                  <span className="flex items-center gap-2 py-0.5 text-xs font-medium text-text-muted">
                    <ArrowLeft className="size-4" aria-hidden /> Main session
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
