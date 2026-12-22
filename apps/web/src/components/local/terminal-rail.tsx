"use client";
import { focusSessionPane } from "../work-detail/pane-controls";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { AgentAvatar } from "@/components/agent-avatar";
import { PodTerminalGroup } from "../pod-session-rail";
import { parsePodTerminals } from "../pod-terminal-panes";
import { mergeRailEntries, railSessionId } from "./session-rail-model";
import { usePodSearch, useRailTerminals, useSessionRailWork } from "./use-session-rail-work";
import { useWorkSession } from "@/components/work-detail/session-context";
import { terminalWorkHref } from "@/lib/work-href";
import { cn, formatRelativeTime } from "@/lib/utils";
import { api } from "@/lib/api-client";
import { deleteSession as stopAndDeleteSession, stopSession } from "./delete-session";
import {
  BellRing,
  Columns2,
  X,
  Pin,
  Laptop,
  Server,
  Zap,
  Trash2,
  Loader2,
  XCircle,
} from "lucide-react";
import { attentionLabel, dirTail } from "./terminal-card";
import { SESSION_DOT, sessionTone } from "./attention";
import { toast } from "sonner";
import { useLocalFeed, useLocalFeedStore } from "./local-feed";
import { useBellStore } from "./bell-store";
import { collectWorkLinks, WorkLinkBadges, workLinksSearchText } from "./work-links";
import { forgetSessionPane, rememberSessionLayout } from "@/hooks/use-session-layout";
import { addToSplit, parseSplit, splitHref, MAX_PANES } from "./split-state";
import { nextNeedsYou, isFinishedSession, isWaitingOnYou } from "./session-order";
import { useSessionOrder } from "./use-session-order";
import { LocalSessionIcon } from "./session-icon";
import { SubagentRailGroup } from "../subagent-navigation";
import { SessionRailScroll } from "./session-rail-scroll";
import { SessionRailHeader } from "./session-rail-header";
import { ConfirmPopover } from "@/components/ui/confirm-popover";

/**
 * One session list for Local and pod terminals, Tasks, Jobs, reviews
 * and agents. Jumping between sessions is one click or one
 * keystroke. Initial recency order is preserved until the rail closes,
 * live above Finished, so rows stay put while you type or agents flip
 * between working and needs-you; searchable by title, dir, host, or the
 * PR / ticket the session is working on.
 *
 * Keyboard (captured before xterm sees it):
 *   Ctrl/⌘ + Shift + ↑ / ↓   previous / next session in rail order
 *   Ctrl/⌘ + Shift + ↵       jump to the next "needs you" session (rail order)
 *
 * Split view: the row's ⧉ button (or Shift+click) opens a session beside the
 * current one; the extra panes ride along in ?split= as you switch primaries.
 */

type Group = { key: string; label: string; tone: string; items: any[] };

function dotFor(t: any): string {
  // The shared session scale: purple working, green needs-you, grey finished/idle.
  return SESSION_DOT[sessionTone(t)];
}

/**
 * Live sessions, then Finished — each in the stable order of
 * session-order.ts. Attention never regroups rows (that made them jump
 * under the pointer); it shows on the row and in the header count.
 */
function groupTerminals(terminals: any[]): Group[] {
  const live = terminals.filter((t) => !isFinishedSession(t));
  const finished = terminals.filter(isFinishedSession);
  return [
    { key: "live", label: "Live", tone: "text-text-muted", items: live },
    { key: "finished", label: "Finished", tone: "text-text-muted/70", items: finished },
  ].filter((g) => g.items.length > 0);
}

export function TerminalRail({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  const router = useRouter();
  const session = useWorkSession();
  const localId = session.pathname === pathname && session.local ? session.terminalId : null;
  const pageId = railSessionId(pathname);
  const activeId = localId ?? pageId;
  const entries = useSessionRailWork(pathname, localId ? null : pageId);
  const searchParams = useSearchParams();
  const podPanes = parsePodTerminals(searchParams);
  const splitState = useMemo(
    () => parseSplit(localId ? searchParams : null, localId ?? undefined),
    [searchParams, localId],
  );
  const shown = useMemo(
    () => new Set(activeId ? [activeId, ...splitState.split] : []),
    [activeId, splitState],
  );

  const { terminals: recent, hosts, loaded } = useLocalFeed();
  const feedTerminals = useRailTerminals(recent, localId, loaded);
  // A pin toggles the row's place at once; the feed's next refresh agrees.
  const [pinOverride, setPinOverride] = useState<Record<string, string | null>>({});
  const pinnedTerminals = useMemo(
    () =>
      feedTerminals.map((t: any) =>
        t.id in pinOverride ? { ...t, pinnedAt: pinOverride[t.id] } : t,
      ),
    [feedTerminals, pinOverride],
  );
  const combined = useMemo(
    () => mergeRailEntries(pinnedTerminals, entries),
    [pinnedTerminals, entries],
  );
  const terminals = useSessionOrder(combined);
  useEffect(() => {
    setPinOverride((prev) => {
      const next = { ...prev };
      for (const id of Object.keys(prev)) {
        const row = feedTerminals.find((t: any) => t.id === id);
        if (!row || !!row.pinnedAt === !!prev[id]) delete next[id];
      }
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [feedTerminals]);
  const togglePin = useCallback(async (t: any) => {
    const pin = !t.pinnedAt;
    setPinOverride((prev) => ({ ...prev, [t.id]: pin ? new Date().toISOString() : null }));
    try {
      if (pin) await api.pinLocalTerminal(t.id);
      else await api.unpinLocalTerminal(t.id);
    } catch {
      setPinOverride((prev) => {
        const next = { ...prev };
        delete next[t.id];
        return next;
      });
    }
  }, []);
  const [search, setSearch] = useState("");
  const podSearch = usePodSearch(!!search.trim());
  const listRef = useRef<HTMLDivElement>(null);

  const hostName = useMemo(() => new Map(hosts.map((h) => [h.id, h.name])), [hosts]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return terminals;
    return terminals.filter((t) =>
      [
        t.title,
        t.dir,
        t.kindLabel,
        t.location,
        t.work?.statusLabel,
        t.work?.who,
        t.work?.ownerName,
        t.work?.prUrl,
        hostName.get(t.hostId),
        podSearch.get(t.id),
        workLinksSearchText(collectWorkLinks(t)),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }, [terminals, search, hostName, podSearch]);

  const splitChildren = useMemo(
    () => splitState.split.map((id) => pinnedTerminals.find((t) => t.id === id)).filter(Boolean),
    [splitState.split, pinnedTerminals],
  );
  const groups = useMemo(() => {
    const parent = terminals.find((t) => t.id === activeId);
    // A session that was resumed hands its place to the resume (the same
    // session, continued) — unless it is the one open or in the split.
    const roots = filtered.filter(
      (t) =>
        (t.work || !splitState.split.includes(t.id)) &&
        (!t.resumedByTerminalId || t.id === activeId || shown.has(t.id)),
    );
    if (
      parent &&
      !roots.includes(parent) &&
      filtered.some((t) => splitState.split.includes(t.id))
    ) {
      roots.unshift(parent);
    }
    return groupTerminals(roots);
  }, [filtered, terminals, activeId, splitState.split, shown]);

  // Rows in the order the rail shows them, so "next" after a delete means the
  // row below (or, for the last row, the one above).
  const railOrder = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const patchFeedTerminal = (id: string, patch: Record<string, unknown>) =>
    useLocalFeedStore.setState((state) => ({
      terminals: state.terminals.map((t) => (t.id === id ? { ...t, ...patch } : t)),
    }));
  const killSession = async (terminal: any) => {
    setBusy(terminal.id);
    try {
      const stopped = await stopSession(terminal.id);
      patchFeedTerminal(terminal.id, { state: stopped.state, exitCode: stopped.exitCode });
      toast.success("Session stopped");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to stop session");
    } finally {
      setBusy(null);
    }
  };
  const deleteSession = async (terminal: any) => {
    setConfirmDeleteId(null);
    setBusy(terminal.id);
    try {
      await stopAndDeleteSession(terminal.id);
      forgetSessionPane(terminal.id);
      useLocalFeedStore.setState((state) => ({
        terminals: state.terminals.filter((t) => t.id !== terminal.id),
      }));
      if (terminal.id === activeId) {
        const at = railOrder.findIndex((t) => t.id === terminal.id);
        const next =
          (at >= 0 ? (railOrder[at + 1] ?? railOrder[at - 1]) : undefined) ??
          feedTerminals.find((t) => t.id !== terminal.id);
        router.push(next ? (next.href ?? terminalWorkHref(next)) : "/work");
      } else if (activeId && splitState.split.includes(terminal.id)) {
        router.replace(
          rememberSessionLayout(
            splitHref(
              activeId,
              splitState.split.filter((id) => id !== terminal.id),
              splitState.layout,
              `${pathname}?${searchParams}`,
            ),
          ),
        );
      }
      toast.success("Session deleted");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete session");
    } finally {
      setBusy(null);
    }
  };
  // A live row offers End session; once the session has stopped the same slot
  // offers Delete, which asks first (ending is reversible, deleting is not).
  const deleteButton = (terminal: any, child = false) => {
    const live = !isFinishedSession(terminal);
    return (
      <span
        className={cn(
          "inline-flex shrink-0 transition-opacity md:opacity-0 focus-within:opacity-100",
          child ? "md:group-hover/child:opacity-100" : "md:group-hover:opacity-100",
        )}
        // The confirm card's buttons must not also open the row.
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <ConfirmPopover
          open={!live && confirmDeleteId === terminal.id}
          onCancel={() => setConfirmDeleteId(null)}
          onConfirm={() => void deleteSession(terminal)}
          title="Delete this session?"
          confirmLabel="Delete"
          busy={busy === terminal.id}
        >
          <button
            type="button"
            aria-label={`${live ? "End" : "Delete"} ${terminal.title}`}
            title={live ? "End session" : "Delete session"}
            disabled={busy !== null}
            onClick={(event) => {
              event.stopPropagation();
              if (live) void killSession(terminal);
              else setConfirmDeleteId(terminal.id);
            }}
            onKeyDown={(event) => event.stopPropagation()}
            className="shrink-0 rounded-md p-1 text-text-muted/60 hover:bg-error/10 hover:text-error disabled:opacity-30 disabled:cursor-not-allowed"
          >
            {busy === terminal.id ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : live ? (
              <XCircle className="h-3.5 w-3.5" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
          </button>
        </ConfirmPopover>
      </span>
    );
  };
  const ordered = useMemo(
    () =>
      groups.flatMap((g) =>
        g.items.flatMap((t) => (t.id === activeId ? [t, ...splitChildren] : [t])),
      ),
    [groups, activeId, splitChildren],
  );
  const order = useMemo(() => ordered.map((t) => t.id), [ordered]);

  const go = useCallback(
    (id: string, opts: { split?: boolean } = {}) => {
      const target = terminals.find((t) => t.id === id);
      if (opts.split && localId && !target?.work && id !== localId) {
        if (shown.size >= MAX_PANES) return;
        router.push(
          rememberSessionLayout(
            splitHref(
              localId,
              addToSplit(localId, splitState, id),
              splitState.layout,
              `${pathname}?${searchParams}`,
            ),
          ),
        );
      } else if (id === activeId || (!target?.work && shown.has(id))) {
        const paneId = target?.work?.source === "pod-session" ? "pod-main" : id;
        focusSessionPane(paneId);
      } else {
        router.push(target?.href ?? terminalWorkHref(target ?? { id }));
      }
      onNavigate?.();
    },
    [router, onNavigate, activeId, localId, splitState, shown, pathname, searchParams, terminals],
  );

  // Keyboard switching. Capture phase on window so it wins over xterm's
  // textarea, which otherwise eats every keystroke while focused.
  // Install the handler for the new rows before paint. A passive effect
  // leaves a window in which the shortcut still sees the previous feed.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (order.length === 0) return;
        const focusedId =
          document.activeElement?.closest<HTMLElement>("[data-session-pane]")?.dataset
            .sessionPane ?? activeId;
        const idx =
          focusedId && order.includes(focusedId)
            ? order.indexOf(focusedId)
            : order.indexOf(activeId ?? "");
        const next =
          e.key === "ArrowDown"
            ? order[(idx + 1) % order.length]
            : order[(idx - 1 + order.length) % order.length];
        e.preventDefault();
        e.stopPropagation();
        go(next);
      } else if (e.key === "Enter") {
        const target = nextNeedsYou(ordered, activeId);
        if (!target) return;
        e.preventDefault();
        e.stopPropagation();
        go(target.id);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [order, ordered, activeId, go]);

  // Also scroll when a just-fetched row first becomes available.
  const hasActive = !!activeId && order.includes(activeId);
  // Keep the active row in view when switching by keyboard.
  useEffect(() => {
    if (!activeId || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-rail-id="${activeId}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeId, hasActive]);

  // Every live session waiting on you, across the
  // unfiltered list — the header count is how you find them now.
  const needsYouCount = useMemo(() => terminals.filter(isWaitingOnYou).length, [terminals]);
  const jumpToNeedsYou = () => {
    const target = nextNeedsYou(ordered, activeId);
    if (target) go(target.id);
  };
  const armed = useBellStore((s) => s.armed);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SessionRailHeader
        count={terminals.filter((t) => !isFinishedSession(t)).length}
        search={search}
        onSearch={setSearch}
        onNavigate={onNavigate}
      >
        {needsYouCount > 0 && (
          <button
            type="button"
            onClick={jumpToNeedsYou}
            title="Jump to the next session that needs you (⌃⇧↵)"
            data-testid="rail-needs-you"
            className="mt-2.5 w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-[11px] font-medium text-success bg-success/10 hover:bg-success/15 transition-colors"
          >
            <Zap className="w-3 h-3" />
            {needsYouCount} need{needsYouCount === 1 ? "s" : ""} you
            <span className="ml-auto font-mono opacity-70">⌃⇧↵</span>
          </button>
        )}
      </SessionRailHeader>

      <SessionRailScroll viewportRef={listRef} className="py-1.5">
        {groups.length === 0 && (
          <div className="px-3 py-6 text-xs text-text-muted text-center">
            {terminals.length === 0 ? "No sessions yet." : "Nothing matches."}
          </div>
        )}
        {groups.map((g) => (
          <div key={g.key} className="mb-2">
            <div
              className={cn(
                "px-3 pt-3 pb-2 text-[11px] font-medium flex items-center gap-2",
                g.tone,
              )}
            >
              {g.label}
              <span className="ml-auto text-[10px] tracking-normal tabular-nums opacity-60 font-normal">
                {g.items.length}
              </span>
            </div>
            <div className="px-1.5 space-y-0.5">
              {g.items.map((t) => {
                const active = t.id === activeId;
                const links = collectWorkLinks(t);
                const inSplit = !active && shown.has(t.id);
                const canSplit = !!localId && !t.work && !shown.has(t.id);
                const pod = t.work?.source === "pod-session";
                const groupedPanes = active && pod && podPanes.length > 0;
                const Row = t.work ? "a" : "div";
                const location = t.location ?? hostName.get(t.hostId) ?? "Machine";
                return (
                  <div
                    key={t.id}
                    className="relative group/session"
                    data-session-group={
                      groupedPanes || (active && splitChildren.length) ? t.id : undefined
                    }
                  >
                    <Row
                      href={t.work ? t.href : undefined}
                      role={t.work ? undefined : "button"}
                      tabIndex={0}
                      data-rail-id={t.id}
                      data-terminal-id={t.work ? undefined : t.id}
                      onClick={(e: React.MouseEvent) => {
                        if (t.work && (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)) return;
                        e.preventDefault();
                        go(t.id, { split: e.shiftKey });
                      }}
                      onKeyDown={(e: React.KeyboardEvent) => {
                        if (e.target !== e.currentTarget || t.work) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          go(t.id, { split: e.shiftKey });
                        }
                      }}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "relative block w-full text-left px-2.5 py-1.5 rounded-xl border transition-colors group cursor-pointer",
                        active
                          ? "text-text-heading border-transparent sidebar-link-active"
                          : inSplit
                            ? "border-primary/10 bg-primary/5 text-text"
                            : "border-transparent text-text-muted hover:bg-bg-hover/60 hover:text-text",
                      )}
                    >
                      <div className="flex items-start gap-2 min-w-0">
                        {t.work ? (
                          <AgentAvatar
                            runtime={t.work.who}
                            origin={t.work.origin}
                            className="mt-0.5 h-6 w-6"
                          />
                        ) : (
                          <LocalSessionIcon terminal={t} className="mt-0.5 h-6 w-6" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div
                            className={cn(
                              "flex min-w-0 items-center gap-1.5",
                              t.work ? "group-has-[[data-subagent-toggle]]/session:pr-18" : "pr-18",
                            )}
                          >
                            <span
                              data-session-status={t.id}
                              className={cn(
                                "h-2 w-2 shrink-0 rounded-full",
                                dotFor(t),
                                isWaitingOnYou(t) && "animate-pulse",
                              )}
                            />
                            <span className="truncate text-[13px] font-medium">{t.title}</span>
                            {inSplit && (
                              <Columns2
                                className="h-3 w-3 shrink-0 text-primary"
                                aria-label="Open in a split pane"
                              />
                            )}
                            {!t.work && armed.includes(t.id) && (
                              <BellRing
                                className="h-3 w-3 shrink-0 text-success/80"
                                aria-label="Will ping you when it needs you"
                              />
                            )}
                          </div>
                          <div
                            className="mt-0.5 truncate font-mono text-[10px] text-text-muted/80 group-has-[[data-subagent-toggle]]/session:pr-16"
                            title={t.dir}
                          >
                            {t.work ? t.dir : dirTail(t.dir)}
                          </div>
                        </div>
                      </div>
                      {!t.work && (
                        <div className="absolute right-1.5 top-1 flex items-center gap-0.5">
                          {deleteButton(t)}
                          {canSplit && shown.size < MAX_PANES && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                go(t.id, { split: true });
                              }}
                              title="Open side by side (Shift+click)"
                              aria-label={`Open ${t.title} side by side`}
                              className="p-1 rounded-md text-text-muted/70 hover:text-primary hover:bg-primary/10 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100 transition-opacity"
                            >
                              <Columns2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void togglePin(t);
                            }}
                            title={t.pinnedAt ? "Unpin" : "Pin to the top"}
                            aria-label={
                              t.pinnedAt ? `Unpin ${t.title}` : `Pin ${t.title} to the top`
                            }
                            aria-pressed={!!t.pinnedAt}
                            data-testid={`session-pin-${t.id}`}
                            className={cn(
                              "p-1 rounded-md transition-opacity",
                              t.pinnedAt
                                ? "text-text-heading hover:text-text-heading/80"
                                : "text-text-muted/70 hover:text-primary hover:bg-primary/10 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100",
                            )}
                          >
                            <Pin className={cn("w-3.5 h-3.5", t.pinnedAt && "fill-current")} />
                          </button>
                        </div>
                      )}
                      <div className="mt-1 flex min-w-0 items-center gap-2 text-[10px] text-text-muted/70 group-has-[[data-subagent-toggle]]/session:pr-16">
                        <span className="flex min-w-0 flex-1 items-center gap-1" title={location}>
                          {t.work?.where.target === "pod" ? (
                            <Server className="h-2.5 w-2.5 shrink-0" />
                          ) : (
                            <Laptop className="h-2.5 w-2.5 shrink-0" />
                          )}
                          <span className="truncate">
                            {t.work ? `${t.kindLabel} · ${location}` : location}
                          </span>
                        </span>
                        {t.lastActivityAt && (
                          <span className="shrink-0 tabular-nums">
                            {formatRelativeTime(t.lastActivityAt)}
                          </span>
                        )}
                      </div>
                      {isWaitingOnYou(t) && (
                        <div className="mt-1.5 text-[10px] text-success truncate">
                          {t.work?.statusLabel ?? attentionLabel(t.attentionReason)}
                        </div>
                      )}
                    </Row>
                    {groupedPanes && (
                      <PodTerminalGroup
                        id={t.id}
                        panes={podPanes}
                        shellOnly={t.work.who === "terminal"}
                        onNavigate={onNavigate}
                      />
                    )}
                    {links.length > 0 && (
                      <WorkLinkBadges
                        sessionId={t.id}
                        links={links}
                        size="xs"
                        max={2}
                        className="mx-2.5 mb-1.5"
                      />
                    )}
                    {(t.work
                      ? pod && (active || ["codex", "claude-code"].includes(t.work.who))
                      : active ||
                        t.subagentCount > 0 ||
                        (t.subagentCount == null && t.spec?.kind === "agent")) && (
                      <SubagentRailGroup
                        owner={t.id}
                        active={active || inSplit}
                        href={t.href ?? terminalWorkHref(t)}
                        count={t.subagentCount}
                        local={!t.work}
                        onNavigate={onNavigate}
                      />
                    )}
                    {active && splitChildren.length > 0 && (
                      <div
                        className="ml-5 mr-1 mt-1 mb-2 border-l border-primary/25 pl-2"
                        aria-label="Grouped sessions"
                      >
                        {splitChildren.map((child) => (
                          <div
                            key={child.id}
                            data-terminal-id={child.id}
                            className="group/child flex min-w-0 items-center rounded-md hover:bg-bg-hover/60"
                          >
                            <button
                              type="button"
                              onClick={() => go(child.id)}
                              className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-xs text-text-muted hover:text-text"
                              title={`Focus ${child.title}`}
                            >
                              <LocalSessionIcon terminal={child} className="mr-1 h-6 w-6" />
                              <span
                                data-session-status={child.id}
                                className={cn(
                                  "h-1.5 w-1.5 shrink-0 rounded-full",
                                  dotFor(child),
                                  isWaitingOnYou(child) && "animate-pulse",
                                )}
                              />
                              <span className="truncate">{child.title}</span>
                            </button>
                            {deleteButton(child, true)}
                            <button
                              type="button"
                              aria-label={`Ungroup ${child.title}`}
                              title="Remove from this view; keep the session running"
                              onClick={() =>
                                router.replace(
                                  rememberSessionLayout(
                                    splitHref(
                                      activeId!,
                                      splitState.split.filter((id) => id !== child.id),
                                      splitState.layout,
                                      `${pathname}?${searchParams}`,
                                    ),
                                  ),
                                )
                              }
                              className="shrink-0 rounded p-1 text-text-muted/60 hover:text-text md:opacity-0 md:group-hover/child:opacity-100 focus:opacity-100"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </SessionRailScroll>
    </div>
  );
}
