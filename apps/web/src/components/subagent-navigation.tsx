"use client";

import Link from "next/link";
import { useEffect, useState, useSyncExternalStore } from "react";
import { ChevronDown, ChevronRight, GitFork } from "lucide-react";
import { create } from "zustand";
import type { SessionSubagent } from "@optio/shared";
import { cn } from "@/lib/utils";
import { SubagentStatus, subagentCost } from "./subagent-picker";
import { AgentAvatar } from "./agent-avatar";
import { api } from "@/lib/api-client";

const event = "optio:subagent-pane";
function subscribe(notify: () => void) {
  window.addEventListener(event, notify);
  window.addEventListener("popstate", notify);
  return () => {
    window.removeEventListener(event, notify);
    window.removeEventListener("popstate", notify);
  };
}
export function useSubagentSelection() {
  const search = useSyncExternalStore(
    subscribe,
    () => window.location.search,
    () => "",
  );
  const params = new URLSearchParams(search);
  return { id: params.get("subagents"), owner: params.get("childOf") };
}
function subagentHref(base: string, owner: string, id: string | null) {
  const url = new URL(base, window.location.origin);
  if (id) {
    url.searchParams.set("subagents", id);
    url.searchParams.set("childOf", owner);
  } else {
    url.searchParams.delete("subagents");
    url.searchParams.delete("childOf");
  }
  return url.pathname + url.search + url.hash;
}
export function selectSubagent(owner: string, id: string | null) {
  const href = subagentHref(window.location.href, owner, id);
  window.history.replaceState(window.history.state, "", href);
  window.dispatchEvent(new Event(event));
}

// The header already follows the open pane's agents. Let the rail use that
// same snapshot; a closed session only fetches its children when expanded.
export const useSubagentDirectory = create<{ sources: Record<string, SessionSubagent[]> }>(() => ({
  sources: {},
}));
export function SubagentRailGroup({
  owner,
  href,
  active,
  onNavigate,
  local,
  count,
}: {
  owner: string;
  href: string;
  active: boolean;
  local?: boolean;
  onNavigate?: () => void;
  count?: number;
}) {
  const known = useSubagentDirectory((s) => s.sources[owner]);
  const selection = useSubagentSelection();
  const ownsSelection = active && !!selection.id && (!selection.owner || selection.owner === owner);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const [loaded, setLoaded] = useState<SessionSubagent[] | null>(null);
  const [error, setError] = useState(false);
  const open = expanded ?? ownsSelection;
  useEffect(() => {
    if (!open || known) return;
    let cancelled = false;
    const request = local ? api.getLocalSubagents(owner) : api.getPodSubagents(owner);
    request
      .then((page) => {
        if (!cancelled) {
          setLoaded(page.agents);
          setError(false);
        }
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open, owner, known, local, count]);
  const agents = known ?? loaded;
  const total = agents?.length ?? count;
  if (total === 0 && !open) return null;
  return (
    <>
      <button
        type="button"
        data-subagent-toggle=""
        aria-label={total == null ? "Subagents" : `Subagents ${total}`}
        title={open ? "Hide subagents" : "Show subagents"}
        aria-expanded={open}
        onClick={() => setExpanded(!open)}
        className={cn(
          "absolute right-2 flex h-6 max-w-16 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium tabular-nums text-text-muted hover:bg-bg-hover hover:text-text focus-visible:ring-2 focus-visible:ring-primary aria-expanded:bg-primary/10 aria-expanded:text-text-heading",
          local ? "top-7" : "top-3",
        )}
      >
        <GitFork className="size-3 shrink-0" />
        {total != null && <span className="truncate">{total}</span>}
        {open ? (
          <ChevronDown className="size-3 shrink-0" />
        ) : (
          <ChevronRight className="size-3 shrink-0" />
        )}
      </button>
      {open && (
        <div className="ml-5 my-1 border-l border-border/70 pl-1.5">
          {agents?.length === 0 && (
            <span className="text-xs text-text-muted">No recorded subagents</span>
          )}
          {!agents && (
            <span className="text-xs text-text-muted">
              {error ? "Could not load subagents" : "Loading…"}
            </span>
          )}
          {agents?.map((a, i) => {
            const selected =
              ownsSelection && (selection.id === a.id || (selection.id === "1" && i === 0));
            const row = (
              <>
                <AgentAvatar
                  runtime={a.runtime === "claude" ? "claude-code" : "codex"}
                  className="mt-0.5 h-4 w-4 self-start"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-text-heading" title={a.name}>
                    {a.name}
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] tabular-nums text-text-muted">
                    <SubagentStatus status={a.status} />
                    <span>
                      {a.toolCalls} {a.toolCalls === 1 ? "tool call" : "tool calls"}
                    </span>
                    {a.usage?.costUsd != null && (
                      <span title="Estimated cost" className="ml-auto">
                        {subagentCost(a.usage.costUsd)}
                      </span>
                    )}
                  </span>
                </span>
              </>
            );
            const style = cn(
              "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs",
              a.parentId && "pl-4",
              selected
                ? "bg-primary/10 ring-1 ring-inset ring-primary/35"
                : "text-text-muted hover:bg-bg-hover hover:text-text",
            );
            return active ? (
              <button
                type="button"
                key={a.id}
                aria-current={selected ? "true" : undefined}
                className={style}
                onClick={() => {
                  selectSubagent(owner, a.id);
                  onNavigate?.();
                }}
              >
                {row}
              </button>
            ) : (
              <Link
                key={a.id}
                className={style}
                href={subagentHref(href, owner, a.id)}
                onClick={onNavigate}
              >
                {row}
              </Link>
            );
          })}
        </div>
      )}
    </>
  );
}
