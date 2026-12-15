"use client";
import { WorkSwitcher } from "../work-detail/work-switcher";

import { LocalSubagents } from "../subagent-inspector";

import { isWaitingOnYou } from "./session-order";
import { forgetSessionPane } from "@/hooks/use-session-layout";
import { OpenTerminalButton } from "@/components/open-terminal-button";
import { useLocalFeedStore } from "./local-feed";
import { MAX_PANES } from "./split-state";
import { SessionRecoveryStatus } from "@/components/session-recovery-status";
import { SessionShareButton } from "@/components/session-share-button";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import { api } from "@/lib/api-client";
import { deleteSession } from "./delete-session";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  ArrowLeft,
  Bell,
  BellRing,
  Briefcase,
  FolderOpen,
  Columns2,
  GitPullRequest,
  Laptop,
  Loader2,
  Maximize2,
  PanelLeftOpen,
  Play,
  RotateCcw,
  Rows2,
  Terminal,
  Trash2,
  X,
  XCircle,
  Pin,
} from "lucide-react";
import { StatusDot, attentionLabel, statusDescriptor } from "./terminal-card";
import { ErrorBoundary } from "@/components/error-boundary";
import { collectWorkLinks, WorkLinkBadges } from "./work-links";
import type { SplitLayout } from "./split-state";
import { useRailStore } from "./rail-store";
import { useBellStore } from "./bell-store";
import { ensureNotificationPermission } from "./attention-watcher";
import type { ConnState } from "./conn-state";
import { QueueActions, isQueued, queuePlace } from "./queue-actions";
import { TitleEditor } from "./title-editor";
import { LocalSessionIcon } from "./session-icon";
import { SessionLimitsPills, SessionUsageChip } from "./usage-chips";
import { useLocalTranscript } from "./use-transcript";
import { TranscriptView } from "./transcript-view";
import { SessionViewToggle } from "./session-view-toggle";
import { canShowChat, resolveSessionView, type SessionView } from "./session-view";
import { LocalChatComposer } from "./chat-composer";
import { useNarrow } from "./use-narrow";
import { Button } from "@/components/ui/button";
import { ConfirmPopover } from "@/components/ui/confirm-popover";

const LocalTerminal = dynamic(() => import("./local-terminal").then((m) => m.LocalTerminal), {
  ssr: false,
  loading: () => (
    <div className="h-full bg-[#09090b] flex items-center justify-center text-text-muted text-sm">
      Loading terminal...
    </div>
  ),
});

export interface PaneChrome {
  /** Number of panes on screen; the layout toggle appears above 1. */
  paneCount: number;
  layout: SplitLayout;
  onLayout: (layout: SplitLayout) => void;
  /** Extra panes only: drop this pane / swap it into the primary slot. */
  onClose?: () => void;
  onFocus?: () => void;
  onOpenTerminal?: (id: string) => void;
}

/**
 * One terminal with its own data, actions, and xterm stream. `variant`
 * picks the chrome: every pane keeps its identity and controls together,
 * with focus / close controls on extra panes.
 */
export function TerminalPane({
  terminalId,
  variant,
  hosts,
  chrome,
  onDeleted,
  onTitle,
  onTerminal,
  embedded = false,
}: {
  terminalId: string;
  variant: "primary" | "split";
  hosts: any[];
  chrome: PaneChrome;
  /** Primary pane: navigate away after a delete. */
  onDeleted?: () => void;
  onTerminal?: (terminal: any) => void;
  onTitle?: (title: string) => void;
  /** A task workspace supplies the identity and workflow actions above this session. */
  embedded?: boolean;
}) {
  const router = useRouter();
  const [terminal, setTerminal] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [openingTerminal, setOpeningTerminal] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [conn, setConn] = useState<ConnState>("connecting");
  const [connectionMessage, setConnectionMessage] = useState<string | null>(null);
  // True once the stream has painted real bytes into the xterm: live output,
  // or the final screen the daemon recorded at exit. `streamSettled` marks
  // the stream's end (exit frame, or a stop with nothing more to come) — only
  // then do we know a dead terminal has no screen to show. See the render.
  const [streamedOutput, setStreamedOutput] = useState(false);
  const [streamSettled, setStreamSettled] = useState(false);
  const handleOutput = useCallback(() => setStreamedOutput(true), []);
  const handleConn = useCallback((next: ConnState, message?: string | null) => {
    setConn(next);
    setConnectionMessage(message ?? null);
    if (next === "disconnected") setStreamSettled(true);
  }, []);
  // Resume/restart parks the terminal in `pending` and remounts the xterm
  // fresh — forget the old screen so a second exit falls back to the preview.
  useEffect(() => {
    if (terminal?.state === "pending") {
      setStreamedOutput(false);
      setStreamSettled(false);
    }
  }, [terminal?.state]);
  // The conversation behind an agent session (empty for shells and rows
  // from before transcripts were recorded). A finished session opens on it;
  // the toggle switches to the recorded screen and back.
  const [viewChoice, setViewChoice] = useState<SessionView | null>(null);
  const narrow = useNarrow();
  const viewRef = useRef<SessionView | null>(null);
  const terminalAlive =
    terminal != null && terminal.state !== "exited" && terminal.state !== "error";
  const transcript = useLocalTranscript(terminalId, terminalAlive);
  // Watching a session end keeps the face you were watching; only a
  // session opened after it finished lands on the conversation.
  const wasAlive = useRef(false);
  useEffect(() => {
    if (terminalAlive) wasAlive.current = true;
    else if (wasAlive.current) setViewChoice((c) => c ?? viewRef.current ?? "screen");
  }, [terminalAlive]);
  const railCollapsed = useRailStore((s) => s.collapsed);
  const bellArmed = useBellStore((s) => s.armed.includes(terminalId));

  const toggleBell = async () => {
    if (bellArmed) {
      useBellStore.getState().setArmed(terminalId, false);
      return;
    }
    const perm = await ensureNotificationPermission();
    if (perm === "unsupported") {
      toast.error("This browser can't show notifications");
      return;
    }
    if (perm === "denied") {
      toast.error(
        "Notifications are blocked for this site — allow them in the browser's site settings",
      );
      return;
    }
    useBellStore.getState().setArmed(terminalId, true);
    toast.success("You'll be pinged when this session needs you");
  };

  useEffect(() => {
    if (terminal) onTerminal?.(terminal);
  }, [terminal, onTerminal]);

  const fetchTerminal = useCallback(async () => {
    try {
      const res = await api.getLocalTerminal(terminalId);
      setTerminal(res.terminal);
      onTitle?.(res.terminal.title);
      return res.terminal;
    } catch {
      return null;
    }
  }, [terminalId, onTitle]);

  useEffect(() => {
    setLoading(true);
    fetchTerminal().finally(() => setLoading(false));
  }, [fetchTerminal]);

  // Poll as a fallback — the stream WS pushes status while attached.
  useEffect(() => {
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") fetchTerminal();
    }, 5000);
    return () => clearInterval(interval);
  }, [fetchTerminal]);

  const host = terminal ? hosts.find((h) => h.id === terminal.hostId) : null;

  // A terminal that executes a Job run / Repo Task links back to that run's
  // page. Job runs live under their job, so resolve the workflow id once.
  const [runHref, setRunHref] = useState<{ href: string; label: string } | null>(null);
  const hasTerminal = !!terminal;
  const linkedTaskId = terminal?.taskId;
  const linkedRunId = terminal?.workflowRunId;
  useEffect(() => {
    if (!hasTerminal || embedded) return;
    if (linkedTaskId) {
      setRunHref({ href: `/work/${linkedTaskId}`, label: "Open task" });
      return;
    }
    if (linkedRunId) {
      let cancelled = false;
      api
        .getWorkflowRun(linkedRunId)
        .then((res) => {
          if (!cancelled) {
            setRunHref({
              href: `/jobs/${res.run.workflowId}/runs/${res.run.id}?session=${terminalId}`,
              label: "Open run",
            });
          }
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }
    setRunHref(null);
    return undefined;
  }, [hasTerminal, linkedTaskId, linkedRunId, embedded, terminalId]);

  const handleStart = async () => {
    setBusy(true);
    try {
      const res = await api.startLocalTerminal(terminalId);
      setTerminal(res.terminal);
      toast.success("Starting terminal…");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start terminal");
    }
    setBusy(false);
  };

  const handleResume = async () => {
    setBusy(true);
    try {
      const res = await api.resumeLocalTerminal(terminalId);
      const next = res.terminal;
      if (next.state === "pending" && next.pendingReason === "host_offline") {
        toast.info(
          `${host?.name ?? "The machine"} is offline — the chat starts when it reconnects`,
        );
      } else if (next.state === "pending" && next.pendingReason === "capacity") {
        toast.info(
          `${host?.name ?? "The machine"} is running as many agents as it allows — the chat starts when one finishes`,
        );
      } else {
        toast.success(
          res.reused ? "Opening the chat already resumed" : "Resuming session in a new terminal",
        );
      }
      router.push(`/work/${next.id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to resume");
    }
    setBusy(false);
  };

  const handleOpenTerminal = async () => {
    if (!terminal || openingTerminal || chrome.paneCount >= MAX_PANES) return;
    setOpeningTerminal(true);
    try {
      const { terminal: next } = await api.createLocalTerminal({
        hostId: terminal.hostId,
        dir: terminal.dir,
        spec: { kind: "shell" },
      });
      await useLocalFeedStore.getState().refetch();
      chrome.onOpenTerminal?.(next.id);
      if (next.pendingReason === "host_offline") {
        toast.info("The terminal will open when the machine reconnects");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not open a terminal here");
    } finally {
      setOpeningTerminal(false);
    }
  };

  const handleEnd = async () => {
    setBusy(true);
    try {
      await api.killLocalTerminal(terminalId);
      toast.success("Ending the session");
      fetchTerminal();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to end the session");
    }
    setBusy(false);
  };

  const handleDelete = async () => {
    setConfirmDelete(false);
    setBusy(true);
    try {
      await deleteSession(terminalId);
      forgetSessionPane(terminalId);
      toast.success("Terminal deleted");
      if (variant === "primary") onDeleted?.();
      else chrome.onClose?.();
      return;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete terminal");
    }
    setBusy(false);
  };

  const handleStatus = useCallback(
    (state: string, attentionState: string, attentionReason?: string | null) => {
      setTerminal((prev: any) =>
        prev
          ? {
              ...prev,
              state,
              attentionState,
              ...(attentionReason !== undefined ? { attentionReason } : {}),
            }
          : prev,
      );
    },
    [],
  );

  const handleExit = useCallback(
    (exitCode: number | null) => {
      // The exit frame is the last thing the stream sends (after any
      // recorded screen), so from here `streamedOutput` is final.
      setStreamSettled(true);
      setTerminal((prev: any) =>
        prev && prev.state !== "exited" && prev.state !== "error"
          ? { ...prev, state: "exited", exitCode }
          : prev,
      );
      fetchTerminal();
    },
    [fetchTerminal],
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full text-text-muted">
        <Loader2 className="w-5 h-5 animate-spin mr-2" />
        Loading terminal...
      </div>
    );
  }

  if (!terminal) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-text-muted gap-3">
        <Terminal className="w-8 h-8 opacity-30" />
        <p className="text-sm">Terminal not found</p>
        {variant === "primary" ? (
          <Link href="/work" className="text-xs text-primary hover:underline">
            Back to Work
          </Link>
        ) : (
          <button onClick={chrome.onClose} className="text-xs text-primary hover:underline">
            Close pane
          </button>
        )}
      </div>
    );
  }

  // Parked-on-offline-host terminals spawn themselves on reconnect, and ones
  // waiting for an agent slot when another agent finishes; Start would only 409.
  const canStart = terminal.state === "pending" && terminal.pendingReason === "hold";
  const canKill = terminal.state === "running" || terminal.state === "launching";
  const isDead = terminal.state === "exited" || terminal.state === "error";
  // A run whose agent reported its own session id can be picked up as a chat.
  const canResume =
    terminal.state === "exited" &&
    terminal.spec?.kind === "agent" &&
    (terminal.spec.agent === "claude-code" || terminal.spec.agent === "codex") &&
    !!terminal.agentSessionId;
  const links = collectWorkLinks(terminal);
  const hasTranscript = transcript.entries.length > 0;
  // A finished session's machine may still be reading its conversation off
  // disk: hold the default view until the first entries land (or it gives up).
  const readingTranscript = transcript.backfilling && !hasTranscript;
  const view = resolveSessionView(viewChoice, {
    isDead,
    hasTranscript,
    loaded: transcript.loaded && !readingTranscript,
    narrow,
  });
  // The face shown while it ran — what a session you watched end stays on.
  if (!isDead) viewRef.current = view;
  const parked = terminal.state === "pending" && terminal.pendingReason === "host_offline";
  // Waiting for a free agent slot on its machine: no PTY to stream yet.
  const queued = isQueued(terminal);
  // The likeliest reason a machine never comes back: it's online under a new name.
  const onlineElsewhere = hosts.find((h) => h.id !== terminal.hostId && h.state === "online");
  const compact = chrome.paneCount > 1;
  const viewToggle = canShowChat(terminal, hasTranscript) && view && (
    <SessionViewToggle
      view={view}
      onChange={setViewChoice}
      compact={compact}
      className="@max-sm:[&_span]:hidden"
    />
  );

  const layoutToggle = chrome.paneCount > 1 && (
    <div
      className="hidden md:flex items-center p-0.5 rounded-lg bg-bg border border-border/70"
      role="radiogroup"
      aria-label="Split layout"
    >
      {(
        [
          ["cols", Columns2, "Side by side"],
          ["rows", Rows2, "Stacked"],
        ] as Array<[SplitLayout, typeof Columns2, string]>
      ).map(([value, Icon, label]) => (
        <button
          key={value}
          role="radio"
          aria-checked={chrome.layout === value}
          aria-label={label}
          title={label}
          onClick={() => chrome.onLayout(value)}
          className={cn(
            "p-1.5 rounded-md transition-colors",
            chrome.layout === value
              ? "bg-primary/15 text-primary"
              : "text-text-muted hover:text-text",
          )}
        >
          <Icon className="w-3.5 h-3.5" />
        </button>
      ))}
    </div>
  );

  const iconButton =
    "inline-flex shrink-0 items-center justify-center gap-1.5 h-8 px-2 rounded-lg text-xs font-medium text-text-muted hover:text-text hover:bg-bg-hover/70 disabled:opacity-50 transition-colors";

  const terminalButton = chrome.onOpenTerminal && host && (
    <OpenTerminalButton
      onClick={handleOpenTerminal}
      busy={openingTerminal}
      disabled={chrome.paneCount >= MAX_PANES}
    />
  );

  const actions = (
    <>
      {runHref && !embedded && (
        <Link
          href={runHref.href}
          className={iconButton}
          title={runHref.label}
          aria-label={runHref.label}
        >
          {terminal.taskId ? (
            <GitPullRequest className="w-3.5 h-3.5" />
          ) : (
            <Briefcase className="w-3.5 h-3.5" />
          )}
          <span className="hidden @3xl:inline">{runHref.label}</span>
        </Link>
      )}
      {canStart && (
        <Button size="sm" onClick={handleStart} disabled={busy}>
          {busy ? <Loader2 className="animate-spin" /> : <Play />}
          <span>Start</span>
        </Button>
      )}
      {queued && <QueueActions terminal={terminal} host={host} onChanged={setTerminal} compact />}
      {canResume && (
        <Button
          size="sm"
          onClick={handleResume}
          disabled={busy}
          title="Open this session again as an interactive chat"
          aria-label="Resume chat"
        >
          {busy ? <Loader2 className="animate-spin" /> : <RotateCcw />}
          <span>Resume chat</span>
        </Button>
      )}
      {canKill && (
        <button
          onClick={handleEnd}
          disabled={busy}
          title="End session"
          aria-label="End session"
          className={cn(iconButton, "hover:text-error")}
        >
          <XCircle className="w-3.5 h-3.5" />
        </button>
      )}
      <ConfirmPopover
        open={confirmDelete}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={handleDelete}
        title="Delete this session?"
        detail="Its record and transcript go with it."
        confirmLabel="Delete"
        busy={busy}
      >
        <button
          onClick={() => setConfirmDelete(true)}
          disabled={busy}
          title="Delete session"
          aria-label="Delete"
          className={cn(iconButton, "hover:text-error")}
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </ConfirmPopover>
    </>
  );

  const bellButton = !isDead && (
    <button
      type="button"
      onClick={toggleBell}
      aria-pressed={bellArmed}
      title={
        bellArmed
          ? "Pinging you when this session needs you — click to stop"
          : "Ping me when this session needs me"
      }
      aria-label={
        bellArmed ? "Stop pinging for this session" : "Ping me when this session needs me"
      }
      className={cn(
        iconButton,
        "px-1.5",
        bellArmed && "text-success hover:text-success bg-success/10 hover:bg-success/15",
      )}
    >
      {bellArmed ? <BellRing className="w-3.5 h-3.5" /> : <Bell className="w-3.5 h-3.5" />}
    </button>
  );

  const pinned = !!terminal.pinnedAt;
  const togglePin = async () => {
    try {
      const res = pinned
        ? await api.unpinLocalTerminal(terminal.id)
        : await api.pinLocalTerminal(terminal.id);
      setTerminal(res.terminal);
      await useLocalFeedStore.getState().refetch();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to change the pin");
    }
  };
  const pinButton = (
    <button
      type="button"
      onClick={togglePin}
      aria-pressed={pinned}
      title={pinned ? "Unpin" : "Pin to the top"}
      aria-label={pinned ? "Unpin this session" : "Pin this session to the top"}
      className={cn(iconButton, "px-1.5", pinned && "text-primary hover:text-primary")}
    >
      <Pin className={cn("w-3.5 h-3.5", pinned && "fill-current")} />
    </button>
  );

  const status = statusDescriptor(terminal);
  const usage = (
    <div className="flex shrink-0 items-center gap-1.5" aria-label="Session usage">
      <SessionUsageChip usage={terminal.usage} collapsible />
      <SessionLimitsPills terminal={terminal} host={host} collapsible />
    </div>
  );

  const header = (
    <header
      className="shrink-0 border-b border-border/70 bg-bg-card/40"
      data-testid="local-session-header"
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-3 py-1.5 @xl:px-4">
        <div className="col-span-2 flex min-w-0 items-center gap-1.5 @3xl:col-span-1">
          {variant === "primary" && railCollapsed && (
            <button
              type="button"
              onClick={() => useRailStore.getState().setCollapsed(false)}
              title="Show sessions (⌃⇧B)"
              aria-label="Show sessions"
              className={cn(iconButton, "hidden md:inline-flex")}
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>
          )}
          {variant === "primary" && (
            <Link
              href="/work"
              className={cn(iconButton, !railCollapsed && "md:hidden")}
              aria-label="Back to Work"
            >
              <ArrowLeft className="h-4 w-4" />
            </Link>
          )}
          {variant === "primary" && <WorkSwitcher />}
          <LocalSessionIcon terminal={terminal} className="mr-2 h-7 w-7" />
          <h1 className="flex min-w-0 overflow-hidden">
            <TitleEditor
              terminalId={terminalId}
              title={terminal.title}
              onSaved={(t) => {
                setTerminal(t);
                onTitle?.(t.title);
              }}
              inputClassName={cn(
                "font-semibold tracking-tight text-text-heading",
                compact ? "text-sm" : "text-base",
              )}
            />
          </h1>
          <div className="flex shrink-0 items-center gap-1 text-[11px] text-text-muted">
            <StatusDot terminal={terminal} />
            <span
              className={cn(
                "hidden @4xl:inline max-w-32 truncate",
                isWaitingOnYou(terminal) && "text-success",
              )}
            >
              {isWaitingOnYou(terminal) ? attentionLabel(terminal.attentionReason) : status.label}
            </span>
            {terminal.state === "exited" && terminal.exitCode != null && (
              <span className={cn("hidden @md:inline", terminal.exitCode !== 0 && "text-warning")}>
                · exit {terminal.exitCode}
              </span>
            )}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {variant === "primary" ? (
              <SessionShareButton kind="local" id={terminal.id} ownerId={terminal.userId} />
            ) : (
              <>
                <button
                  onClick={chrome.onFocus}
                  title="Make this the main pane"
                  aria-label="Focus pane"
                  className={iconButton}
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </button>
                <button
                  onClick={chrome.onClose}
                  title="Close pane"
                  aria-label="Close pane"
                  className={iconButton}
                >
                  <X className="h-4 w-4" />
                </button>
              </>
            )}
          </div>
        </div>
        <div className="col-span-2 row-start-2 flex min-w-0 items-center gap-3">
          <div
            className="flex min-w-0 flex-1 items-center gap-2 text-[11px] text-text-muted"
            data-testid="local-session-location"
          >
            {host && (
              <Link
                href="/machines"
                title={host.name}
                className="inline-flex min-w-0 max-w-[40%] items-center gap-1.5 hover:text-text"
              >
                <Laptop className="h-3 w-3 shrink-0" />
                <span className="truncate">{host.name}</span>
              </Link>
            )}
            {host && (
              <span aria-hidden className="text-border">
                /
              </span>
            )}
            <span className="inline-flex min-w-0 items-center gap-1.5" title={terminal.dir}>
              <FolderOpen className="h-3 w-3 shrink-0" />
              <span className="truncate font-mono">{terminal.dir}</span>
            </span>
            {terminal.command && (
              <span
                className="hidden @4xl:inline max-w-[30%] truncate font-mono text-text-muted/70"
                title={terminal.command}
              >
                {terminal.command}
              </span>
            )}
          </div>
          {usage}
        </div>
        <div
          className="col-span-2 row-start-3 flex flex-wrap items-center gap-x-3 gap-y-1 @3xl:col-span-1 @3xl:col-start-2 @3xl:row-start-1"
          aria-label="Session controls"
        >
          <LocalSubagents
            key={terminal.id}
            terminalId={terminal.id}
            live={!isDead}
            primary={variant === "primary"}
          />
          {viewToggle ?? (
            <span className="inline-flex h-8 items-center gap-1.5 text-xs font-medium text-text-muted">
              <Terminal className="h-3.5 w-3.5" />
              Terminal
            </span>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {terminalButton}
            {layoutToggle}
            {pinButton}
            {bellButton}
            {actions}
          </div>
        </div>
      </div>
      {(links.length > 0 || (isDead && terminal.errorMessage)) && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border/50 px-3 py-1.5 @xl:px-4">
          <WorkLinkBadges sessionId={terminal.id} links={links} size="xs" max={4} />
          {isDead && terminal.errorMessage && (
            <p className="text-xs text-warning break-words">{terminal.errorMessage}</p>
          )}
        </div>
      )}
    </header>
  );

  return (
    // `@container`: header chrome hides by the PANE's width (container
    // queries), not the window's — a three-way split on a big screen is
    // three narrow panes.
    <div className="@container h-full flex flex-col min-w-0 min-h-0">
      {embedded ? (
        <header
          className="shrink-0 border-b border-border/70 bg-bg-card/40 px-3 py-2"
          data-testid="local-session-header"
        >
          <div className="flex flex-wrap items-center gap-2" aria-label="Session controls">
            {variant === "primary" && railCollapsed && (
              <button
                type="button"
                onClick={() => useRailStore.getState().setCollapsed(false)}
                aria-label="Show sessions"
                className={iconButton}
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}
            <LocalSubagents
              key={terminal.id}
              terminalId={terminal.id}
              live={!isDead}
              primary={variant === "primary"}
            />
            {viewToggle ?? <span className="text-xs text-text-muted">Terminal</span>}
            <div className="flex items-center gap-1.5 text-xs text-text-muted">
              <StatusDot terminal={terminal} />
              {isWaitingOnYou(terminal) ? attentionLabel(terminal.attentionReason) : status.label}
            </div>
            <div className="ml-auto flex flex-wrap items-center gap-1">
              {terminalButton}
              {layoutToggle}
              {pinButton}
              {bellButton}
              {actions}
              {variant === "primary" ? (
                <SessionShareButton kind="local" id={terminal.id} ownerId={terminal.userId} />
              ) : (
                <>
                  <button onClick={chrome.onFocus} aria-label="Focus pane" className={iconButton}>
                    <Maximize2 className="h-3.5 w-3.5" />
                  </button>
                  <button onClick={chrome.onClose} aria-label="Close pane" className={iconButton}>
                    <X className="h-4 w-4" />
                  </button>
                </>
              )}
            </div>
          </div>
          <div
            className="mt-1.5 flex min-w-0 items-center gap-2 text-[11px] text-text-muted"
            data-testid="local-session-location"
          >
            <Laptop className="h-3 w-3 shrink-0" />
            {host && (
              <Link href="/machines" className="shrink-0 hover:text-text">
                {host.name}
              </Link>
            )}
            <span className="min-w-0 flex-1 truncate font-mono" title={terminal.dir}>
              {terminal.dir}
            </span>
            {usage}
          </div>
          {links.length > 0 && (
            <div className="mt-2">
              <WorkLinkBadges sessionId={terminal.id} links={links} size="xs" max={4} />
            </div>
          )}
          {isDead && terminal.errorMessage && (
            <p className="mt-2 text-xs text-warning break-words">{terminal.errorMessage}</p>
          )}
        </header>
      ) : (
        header
      )}
      <SessionRecoveryStatus
        kind="local"
        id={terminal.id}
        stream={
          view === "screen" && !isDead && !parked && !queued
            ? { state: conn, message: connectionMessage }
            : undefined
        }
      />
      <div className="flex-1 min-h-0 flex flex-col">
        {/* A finished agent session opens on its conversation (see
            resolveSessionView); the branches below are the screen view.
            A finished terminal replays the screen the daemon recorded at exit
            into the xterm, at the grid it ran at, so it reads the way it did
            live. Only when the stream has ended without a byte — a row from
            before screens were recorded — does the persisted text preview
            (the last lines of output) take the terminal's place, full height,
            so "review the result" still has a result. Never stack the two:
            that squeezes the xterm into a few unreadable rows. */}
        {view === null ? (
          <div className="flex-1 min-h-0 bg-[#09090b] flex items-center justify-center text-text-muted text-sm">
            <Loader2 className="w-4 h-4 animate-spin mr-2" />
            {readingTranscript
              ? `Reading the conversation from ${host?.name ?? "its machine"}…`
              : "Loading session…"}
          </div>
        ) : view === "transcript" ? (
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="flex-1 min-h-0">
              <TranscriptView
                runtime={terminal.spec?.kind === "agent" ? terminal.spec.agent : undefined}
                entries={transcript.entries}
                live={!isDead}
                compact={compact}
              />
            </div>
            {terminal.state === "running" && (
              <LocalChatComposer
                entries={transcript.entries}
                terminalId={terminal.id}
                working={terminal.attentionState === "working"}
                compact={compact}
              />
            )}
          </div>
        ) : queued ? (
          <div
            className="flex-1 min-h-0 bg-[#09090b] flex flex-col items-center justify-center gap-2 px-6 text-center"
            data-testid="local-session-queued"
          >
            <Laptop className="w-6 h-6 text-text-muted/60" />
            <p className="text-sm text-text">
              Queued on {host?.name ?? "its machine"} — {queuePlace(terminal)}
            </p>
            <p className="text-xs text-text-muted max-w-sm">
              {host?.name ?? "The machine"} is running as many agents as it allows
              {host?.maxConcurrentAgents ? ` (${host.maxConcurrentAgents} at once)` : ""}. This
              session starts when one finishes, in queue order — or jump the line.
            </p>
            <QueueActions
              terminal={terminal}
              host={host}
              onChanged={setTerminal}
              className="mt-2"
              buttonClassName="h-9 px-3"
            />
            <Link href="/machines" className="text-xs text-text-muted hover:text-text">
              Change the machine&apos;s limit on Machines
            </Link>
          </div>
        ) : parked ? (
          <div className="flex-1 min-h-0 bg-[#09090b] flex flex-col items-center justify-center gap-2 px-6 text-center">
            <Laptop className="w-6 h-6 text-text-muted/60" />
            <p className="text-sm text-text">Waiting for {host?.name ?? "its machine"}</p>
            <p className="text-xs text-text-muted max-w-sm">
              This session starts on its own when that machine&apos;s daemon reconnects (
              <code className="font-mono">optio local up</code>).
            </p>
            {onlineElsewhere && (
              <p className="text-xs text-text-muted max-w-sm">
                Is {onlineElsewhere.name} the same computer under a new name?{" "}
                <Link href="/machines" className="text-primary hover:underline">
                  Merge them on Machines
                </Link>
              </p>
            )}
          </div>
        ) : isDead && streamSettled && !streamedOutput && terminal.preview ? (
          <div className="flex-1 min-h-0 flex flex-col bg-[#09090b] px-4 py-3">
            <div className="shrink-0 text-[10px] uppercase tracking-wide text-text-muted mb-1.5">
              Last output
            </div>
            <pre className="flex-1 min-h-0 font-mono text-xs leading-5 whitespace-pre-wrap break-all text-[#d4d4d8] overflow-auto">
              {terminal.preview}
            </pre>
          </div>
        ) : (
          <div className="flex-1 min-h-0">
            <ErrorBoundary label="Local terminal">
              {/* Remount on leaving `pending` — the stream WS only attaches to a
                  terminal that is already launching/running when it connects. */}
              <LocalTerminal
                key={terminal.state === "pending" ? "held" : "live"}
                terminalId={terminalId}
                onStatus={handleStatus}
                onExit={handleExit}
                onConn={handleConn}
                onOutput={handleOutput}
                connectionStatus="external"
              />
            </ErrorBoundary>
          </div>
        )}
      </div>
    </div>
  );
}
