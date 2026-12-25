"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowUpRight, ChevronDown, Folder, GitBranch, Loader2, Play } from "lucide-react";
import { shortDir, type LocalMachineSessionEntry } from "@optio/shared";
import { sessionTime } from "@/lib/machine-session-groups";
import { cn } from "@/lib/utils";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button, ButtonLink } from "@/components/ui/button";
import { ClaimProgress, ClaimRefusal, type ClaimProblem } from "./claim-session";

const AGENT_NAME: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

/** The agent's own title for the session, else the agent and folder (never prompt text). */
export function machineSessionTitle(session: LocalMachineSessionEntry): string {
  if (session.title) return session.title;
  const folder = session.dir.split("/").filter(Boolean).at(-1) ?? session.dir;
  return `${AGENT_NAME[session.agent] ?? session.agent} in ${folder}`;
}

/**
 * One session on a machine, as a Work row: what it is, where it ran, and what
 * can be done with it. Resume claims it; one already in Optio opens instead;
 * one in use on the machine says so, and why when asked.
 */
export function MachineSessionRow({
  session,
  folder,
  hostName,
  busy = false,
  resuming = false,
  problem,
  recheck = false,
  onResume,
  actions,
}: {
  session: LocalMachineSessionEntry;
  /** Where it ran, by the shared folder's name. */
  folder: string;
  hostName: string;
  /** Another session is being resumed. */
  busy?: boolean;
  resuming?: boolean;
  /** Why the last try to resume this one was refused. */
  problem?: ClaimProblem | null;
  /** Offer Resume though the machine couldn't check whether it is open: the claim checks again. */
  recheck?: boolean;
  /** Resumes it, after sharing the folder `share` when given. */
  onResume: (share?: string) => void;
  /** More actions for the row, before Resume / Open. */
  actions?: ReactNode;
}) {
  const [explained, setExplained] = useState(false);
  const title = machineSessionTitle(session);
  // One that couldn't be checked has no action; the view says so once, for all of them.
  const inUse =
    session.work || session.openUnknown
      ? null
      : (session.live ?? (session.open ? `This session is open on ${hostName}` : null));
  const reasonId = `session-${session.sessionId}-reason`;
  return (
    <li
      aria-label={title}
      className="flex flex-wrap items-start gap-x-4 gap-y-3 bg-bg-card/40 px-4 py-4 transition-colors hover:bg-bg-card sm:px-5"
    >
      <AgentAvatar runtime={session.agent} />
      <div className="min-w-0 flex-1 basis-48">
        <div className="flex min-w-0 items-start gap-2">
          <h3
            className="line-clamp-2 min-w-0 text-sm font-medium text-text-heading sm:line-clamp-1"
            title={title}
          >
            {session.work ? (
              <Link href={`/work/${session.work.id}`} className="hover:underline">
                {title}
              </Link>
            ) : (
              title
            )}
          </h3>
          {session.scripted && (
            <span className="mt-0.5 shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[11px] text-text-muted">
              Scripted
            </span>
          )}
        </div>
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-text-muted">
          <span>{AGENT_NAME[session.agent] ?? session.agent}</span>
          <Attr icon={Folder} label={folder} title={shortDir(session.dir)!} className="text-text" />
          {session.branch && <Attr icon={GitBranch} label={session.branch} mono />}
          <time
            dateTime={session.lastActivityAt}
            title={new Date(session.lastActivityAt).toLocaleString()}
          >
            {sessionTime(session.lastActivityAt)}
          </time>
        </div>
        {inUse && explained && (
          <p id={reasonId} className="mt-2 text-xs leading-relaxed text-text-muted">
            {inUse[0].toUpperCase() + inUse.slice(1)}. Close it there, wait a minute, then refresh
            to resume it here.
          </p>
        )}
        {resuming && <ClaimProgress text={`Continuing on ${hostName}, in ${folder}…`} />}
        {problem && <ClaimRefusal problem={problem} onShare={onResume} />}
      </div>
      <div className="flex w-full flex-wrap items-center gap-2 pl-12 sm:w-auto sm:justify-end sm:pl-0">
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
        ) : inUse ? (
          <button
            type="button"
            aria-expanded={explained}
            aria-controls={explained ? reasonId : undefined}
            onClick={() => setExplained(!explained)}
            className="inline-flex items-center gap-1 rounded-md py-1.5 text-xs text-text-muted transition-colors hover:text-text"
          >
            {session.open ? "Open in another terminal" : "Can’t resume yet"}
            <ChevronDown
              aria-hidden
              className={cn("h-3.5 w-3.5 transition-transform", explained && "rotate-180")}
            />
          </button>
        ) : session.openUnknown && !recheck ? null : (
          <Button
            data-resume
            size="sm"
            variant="secondary"
            onClick={() => onResume()}
            disabled={busy}
            // Not `disabled`: the focus stays here for a refusal to be read from.
            aria-disabled={resuming}
            aria-label={`Resume ${title}`}
            title={`Continues this conversation on ${hostName}, in ${folder}`}
          >
            {resuming ? <Loader2 className="animate-spin" /> : <Play />}
            Resume
          </Button>
        )}
      </div>
    </li>
  );
}

function Attr({
  icon: Icon,
  label,
  title = label,
  mono,
  className,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  title?: string;
  mono?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn("inline-flex min-w-0 max-w-full items-center gap-1.5", className)}
      title={title}
    >
      <Icon className="h-3 w-3 shrink-0 text-text-muted" />
      <span className={cn("truncate", mono && "font-mono")}>{label}</span>
    </span>
  );
}
