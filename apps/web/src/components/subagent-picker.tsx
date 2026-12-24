"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, Check, ChevronDown, CornerDownRight, Clock3 } from "lucide-react";
import { formatTokens, formatUsd, type SessionSubagent } from "@optio/shared";
import { cn, formatDuration } from "@/lib/utils";
import { AgentAvatar } from "./agent-avatar";

export function subagentTokens({ usage }: SessionSubagent) {
  return (
    usage && usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  );
}

export function subagentCost(usd: number) {
  const price = formatUsd(usd);
  return price.startsWith("<") ? price : "~" + price;
}

const statusStyle = {
  running: "text-info",
  completed: "text-success",
  interrupted: "text-warning",
  failed: "text-error",
  unknown: "text-text-muted",
};

export function SubagentStatus({ status }: Pick<SessionSubagent, "status">) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-[11px] font-medium",
        statusStyle[status],
      )}
    >
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {status[0]!.toUpperCase() + status.slice(1)}
    </span>
  );
}

function AgentSummary({
  agent,
  detail,
  parent,
  selected,
}: {
  agent: SessionSubagent;
  detail?: boolean;
  parent?: SessionSubagent;
  selected?: boolean;
}) {
  const tokens = subagentTokens(agent);
  const { usage, startedAt, lastActivityAt } = agent;
  const model = usage?.model || (agent.runtime === "claude" ? "Claude Code" : "Codex");
  const duration =
    startedAt && lastActivityAt && Date.parse(lastActivityAt) >= Date.parse(startedAt)
      ? formatDuration(startedAt, lastActivityAt)
      : null;
  return (
    <>
      <AgentAvatar
        runtime={agent.runtime === "claude" ? "claude-code" : "codex"}
        className="h-5 w-5 self-start mt-0.5"
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-start gap-2">
          <span
            className={cn(
              "min-w-0 flex-1 text-sm font-semibold leading-5 text-text-heading",
              detail ? "line-clamp-2 wrap-anywhere" : "truncate",
            )}
            title={agent.name}
          >
            {agent.name}
          </span>
          {selected && <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-text-heading" />}
        </span>
        <span className="mt-0.5 flex items-center gap-2 text-xs text-text-muted">
          <SubagentStatus status={agent.status} />
          <span className="truncate" title={model}>
            {model}
          </span>
          {detail && usage?.costUsd != null && (
            <span
              className="ml-auto shrink-0 font-medium tabular-nums text-text"
              title="Estimated cost"
            >
              {subagentCost(usage.costUsd)}
            </span>
          )}
        </span>
        {detail && (
          <span className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] leading-4 tabular-nums text-text-muted">
            <span>
              {agent.toolCalls} tool {agent.toolCalls === 1 ? "call" : "calls"}
            </span>
            {tokens != null && <span>· {formatTokens(tokens)} tokens</span>}
            {duration && (
              <span
                className="inline-flex items-center gap-1"
                title="First to last recorded activity"
              >
                <Clock3 aria-hidden className="size-3" />
                <span className="sr-only">Active span </span>
                {duration}
              </span>
            )}
          </span>
        )}
        {parent && (
          <span className="mt-1 flex items-center gap-1 text-[11px] text-text-muted">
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
          className="absolute inset-x-0 top-full z-30 mt-1.5 max-h-[min(30rem,calc(100dvh-12rem))] overflow-y-auto overscroll-contain rounded-xl border border-border-strong bg-bg-card p-1.5 shadow-xl"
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
                  "flex w-full items-center gap-2 rounded-lg border border-transparent px-2 py-2.5 text-left text-text hover:bg-bg-hover",
                  selected && "bg-primary/10",
                  active === i && "border-primary/60",
                )}
              >
                {agent ? (
                  <>
                    <AgentSummary
                      agent={agent}
                      detail
                      selected={selected}
                      parent={agent.parentId ? byId.get(agent.parentId) : undefined}
                    />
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
