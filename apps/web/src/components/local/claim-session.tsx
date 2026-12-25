"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { FolderPlus, Loader2, Play } from "lucide-react";
import type { LocalClaimAgent, ParsedSessionKey } from "@optio/shared";
import { api } from "@/lib/api-client";
import { Button } from "@/components/ui/button";

/**
 * Why a machine can't take a claim right now, or null when it can. A claim
 * asks the machine's daemon to find the session, so the machine must be
 * online and its CLI new enough to answer.
 */
export function claimBlockedReason(host: {
  state?: string;
  claimSessions?: boolean;
}): string | null {
  if (host.state !== "online") return "offline";
  if (!host.claimSessions) return "update its Optio CLI to continue sessions";
  return null;
}

/** Why the last claim was refused; `outside` can be put right from here. */
export type ClaimProblem = { sessionId: string; text: string } & (
  { kind: "message" } | { kind: "outside"; cwd: string }
);

interface ClaimTarget {
  sessionId: string;
  /** What the machine is asked for: the id, or the pasted text holding it. */
  key: string;
  agent?: LocalClaimAgent;
}

/**
 * Continues a machine's session in Optio (`POST /api/local/hosts/:id/claim`):
 * its daemon finds it in the agent's own transcripts and Optio opens it as a
 * terminal resuming it, in the directory it ran in. Goes to it when done.
 */
export function useClaimSession(host: any, onHostChanged: (host: any) => void) {
  const router = useRouter();
  const [claiming, setClaiming] = useState<string | null>(null);
  const [problem, setProblem] = useState<ClaimProblem | null>(null);

  async function claim({ sessionId, key, agent }: ClaimTarget, share?: string) {
    if (claiming) return;
    setClaiming(sessionId);
    setProblem(null);
    try {
      if (share) {
        const { host: updated } = await api.addLocalHostDir(host.id, share);
        onHostChanged(updated);
        toast.success(`Added ${share} to ${host.name}`);
      }
      const { terminal, reused } = await api.claimLocalSession(host.id, { key, agent });
      toast.success(reused ? "That session is already in Optio" : "Session resumed");
      router.push(`/work/${terminal.id}`);
    } catch (err: any) {
      const text = err instanceof Error ? err.message : String(err);
      const cwd = err?.details === "outside_allowlist" && err?.body?.session?.cwd;
      setProblem(
        cwd && host.manageDirs
          ? { sessionId, text, kind: "outside", cwd }
          : { sessionId, text, kind: "message" },
      );
      setClaiming(null);
    }
  }

  return { claiming, problem, claim };
}

/** A refusal, where the session is; a folder that isn't shared can be added on the spot. */
export function ClaimRefusal({
  problem,
  onShare,
}: {
  problem: ClaimProblem;
  onShare: (dir: string) => void;
}) {
  return (
    <div role="alert" className="mt-2 space-y-2 text-xs text-error">
      <p className="break-words">{problem.text}</p>
      {problem.kind === "outside" && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => onShare(problem.cwd)}
          className="max-w-full"
        >
          <FolderPlus />
          <span className="truncate">Add {problem.cwd} and resume</span>
        </Button>
      )}
    </div>
  );
}

const NAMED: Record<LocalClaimAgent, string> = {
  "claude-code": "Claude Code session",
  codex: "Codex session",
};

/**
 * A pasted session that isn't in the list: the machine can still be asked for
 * it, which only happens on the button. Says nothing about whether it exists.
 */
export function ClaimPasted({
  session,
  host,
  busy,
  problem,
  onClaim,
  actions,
}: {
  session: ParsedSessionKey;
  host: any;
  busy: boolean;
  problem: ClaimProblem | null;
  onClaim: (share?: string) => void;
  /** More actions, before Resume. */
  actions?: ReactNode;
}) {
  const blocked = claimBlockedReason(host);
  const name = `${session.agent ? NAMED[session.agent] : "Session"} ${session.sessionId.slice(0, 8)}…`;
  return (
    <section
      aria-label={name}
      className="flex flex-wrap items-start gap-x-4 gap-y-3 rounded-xl border border-border/70 bg-bg-card/40 px-4 py-4 sm:px-5"
    >
      <div className="min-w-0 flex-1 basis-56">
        <h2 className="text-sm font-medium text-text-heading">{name}</h2>
        <p className="mt-1 text-xs leading-relaxed text-text-muted">
          {blocked
            ? `${host.name}: ${blocked}.`
            : `It isn't in the list, which leaves out folders ${host.name} doesn't share. Resume asks ${host.name} to find it and continue it here.`}
        </p>
        {busy && <ClaimProgress text={`Looking for it on ${host.name}…`} />}
        {problem && <ClaimRefusal problem={problem} onShare={onClaim} />}
      </div>
      {!blocked && (
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          {actions}
          <Button size="sm" onClick={() => onClaim()} aria-disabled={busy}>
            {busy ? <Loader2 className="animate-spin" /> : <Play />}
            Resume
          </Button>
        </div>
      )}
    </section>
  );
}

export function ClaimProgress({ text }: { text: string }) {
  return (
    <p role="status" className="mt-2 text-xs text-text">
      {text}
    </p>
  );
}
