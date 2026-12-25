"use client";

import type { ReactNode } from "react";
import { ArrowUpRight, Loader2, Play } from "lucide-react";
import { shortDir, type LocalMachineSessionEntry } from "@optio/shared";
import { cn, formatRelativeTime } from "@/lib/utils";
import { AgentIcon } from "@/components/brand-icon";
import { Button, ButtonLink } from "@/components/ui/button";

const AGENT_NAME: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

/** The agent's own title for the session, else the agent and folder (never prompt text). */
export function machineSessionTitle(session: LocalMachineSessionEntry): string {
  if (session.title) return session.title;
  const folder = session.dir.split("/").filter(Boolean).at(-1) ?? session.dir;
  return `${AGENT_NAME[session.agent] ?? session.agent} in ${folder}`;
}

/**
 * One session on a machine: what it is, where it ran, and what can be done
 * with it. Resume claims it; one already in Optio opens instead; one that is
 * open on the machine says so.
 */
export function MachineSessionRow({
  session,
  busy = false,
  resuming = false,
  error,
  onResume,
  actions,
}: {
  session: LocalMachineSessionEntry;
  /** Another row is being resumed. */
  busy?: boolean;
  resuming?: boolean;
  /** Why the last try to resume this one was refused. */
  error?: string | null;
  onResume: () => void;
  /** More actions for the row, before Resume / Open. */
  actions?: ReactNode;
}) {
  const title = machineSessionTitle(session);
  const blocked = session.work ? null : (session.live ?? null);
  const reasonId = `session-${session.sessionId}-reason`;
  return (
    <li
      aria-label={title}
      className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-3"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <AgentIcon runtime={session.agent} colored className="mt-0.5 h-4 w-4" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm text-text-heading" title={title}>
              {title}
            </span>
            {session.open && <Chip className="bg-success/10 text-success">Open now</Chip>}
            {session.scripted && <Chip>Scripted</Chip>}
          </div>
          <p className="mt-0.5 truncate text-[11px] text-text-muted" title={session.dir}>
            {AGENT_NAME[session.agent] ?? session.agent}
            {" · "}
            {shortDir(session.dir)}
            {session.branch && ` · ${session.branch}`}
            {" · "}
            <time dateTime={session.lastActivityAt}>
              {formatRelativeTime(session.lastActivityAt)}
            </time>
          </p>
          {blocked && (
            <p id={reasonId} className="mt-1 text-[11px] text-text-muted">
              Can&apos;t resume yet: {blocked}. Close it there, wait a minute, then refresh.
            </p>
          )}
          {error && (
            <p role="alert" className="mt-1 text-[11px] text-error">
              {error}
            </p>
          )}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 pl-7 sm:pl-0">
        {actions}
        {session.work ? (
          <ButtonLink
            size="sm"
            variant="secondary"
            href={`/work/${session.work.id}`}
            aria-label={`Open ${title}`}
            title={`Already in Optio as “${session.work.title}”`}
          >
            <ArrowUpRight />
            Open
          </ButtonLink>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            onClick={onResume}
            disabled={busy || resuming || !!blocked}
            aria-label={`Resume ${title}`}
            aria-describedby={blocked ? reasonId : undefined}
          >
            {resuming ? <Loader2 className="animate-spin" /> : <Play />}
            Resume
          </Button>
        )}
      </div>
    </li>
  );
}

function Chip({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <span
      className={cn(
        "shrink-0 rounded-full bg-bg-hover px-2 py-0.5 text-[10px] font-medium text-text-muted",
        className,
      )}
    >
      {children}
    </span>
  );
}
