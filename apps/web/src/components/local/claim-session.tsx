"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { FolderPlus, Import, Loader2 } from "lucide-react";
import { parseSessionKey } from "@optio/shared";
import { api } from "@/lib/api-client";
import { useLocalHosts } from "@/hooks/use-local-hosts";
import { Button, ButtonLink } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { inputClass } from "@/components/ui/input";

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
  if (!host.claimSessions) return "update its Optio CLI to claim sessions";
  return null;
}

/** What the pasted text says, as a hint under the field. */
export function describeSessionKey(key: string): string | null {
  if (!key.trim()) return null;
  const parsed = parseSessionKey(key);
  if (!parsed)
    return "No session id in that — paste the id from `claude --resume <id>` or `codex resume <id>`";
  if (parsed.agent === "codex") return `Codex session ${parsed.sessionId.slice(0, 8)}…`;
  if (parsed.agent === "claude-code") return `Claude Code session ${parsed.sessionId.slice(0, 8)}…`;
  return `Session ${parsed.sessionId.slice(0, 8)}… — the machine finds whether it is Claude Code's or Codex's`;
}

/** A refusal the person can act on from the dialog. */
type Problem =
  | { kind: "message"; text: string }
  | { kind: "live"; text: string }
  | { kind: "outside"; text: string; cwd: string; canAdd: boolean };

/**
 * "Claim a session": bring a Claude Code or Codex conversation started in a
 * terminal outside Optio into Optio. The person pastes its resume key; the
 * machine's daemon finds it in the agent's own transcripts and Optio opens
 * it as a terminal resuming it (`claude --resume <id>` / `codex resume <id>`)
 * in the directory it ran in. Opens the session when done.
 */
export function ClaimSessionDialog({
  hosts,
  defaultHostId,
  onClose,
  onHostChanged,
}: {
  hosts: any[];
  defaultHostId?: string;
  onClose: () => void;
  /** A directory was added to a machine on the way (the host row it returned). */
  onHostChanged?: (host: any) => void;
}) {
  const router = useRouter();
  const ordered = useMemo(
    () =>
      [...hosts].sort(
        (a, b) =>
          Number(!claimBlockedReason(b)) - Number(!claimBlockedReason(a)) ||
          String(a.name).localeCompare(String(b.name)),
      ),
    [hosts],
  );
  const [hostId, setHostId] = useState<string>(
    defaultHostId ?? ordered.find((h) => !claimBlockedReason(h))?.id ?? ordered[0]?.id ?? "",
  );
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const host = hosts.find((h) => h.id === hostId);
  const blocked = host ? claimBlockedReason(host) : "pick a machine";
  const hint = describeSessionKey(key);
  const parsed = parseSessionKey(key);

  async function claim(opts: { force?: boolean } = {}) {
    if (!host || !parsed) return;
    setBusy(true);
    setProblem(null);
    try {
      const { terminal, reused } = await api.claimLocalSession(host.id, {
        key,
        ...(opts.force ? { force: true } : {}),
      });
      toast.success(reused ? "That session is already in Optio" : "Session claimed");
      onClose();
      router.push(`/work/${terminal.id}`);
    } catch (err: any) {
      const text = err instanceof Error ? err.message : String(err);
      const session = err?.body?.session;
      if (err?.details === "session_live") setProblem({ kind: "live", text });
      else if (err?.details === "outside_allowlist" && session?.cwd)
        setProblem({ kind: "outside", text, cwd: session.cwd, canAdd: !!host.manageDirs });
      else setProblem({ kind: "message", text });
    } finally {
      setBusy(false);
    }
  }

  async function addDirAndClaim(cwd: string) {
    if (!host) return;
    setBusy(true);
    try {
      const { host: updated } = await api.addLocalHostDir(host.id, cwd);
      onHostChanged?.(updated);
      toast.success(`Added ${cwd} to ${host.name}`);
    } catch (err) {
      setBusy(false);
      setProblem({ kind: "message", text: err instanceof Error ? err.message : String(err) });
      return;
    }
    await claim();
  }

  return (
    <Dialog
      title="Claim a session"
      description={
        <>
          Started Claude Code or Codex in your own terminal? Paste its session id and continue it
          here — Optio resumes it on that machine, in the directory it ran in, so you can watch and
          chat with it from anywhere.
        </>
      }
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            onClick={() => claim()}
            disabled={busy || !parsed || !!blocked}
            title={blocked ? `${host?.name ?? "Machine"}: ${blocked}` : undefined}
          >
            {busy ? <Loader2 className="animate-spin" /> : <Import />}
            Claim
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && parsed && !blocked) void claim();
        }}
      >
        <label className="block">
          <span className="block text-xs font-medium text-text-muted mb-1.5">Machine</span>
          <select
            className={inputClass()}
            value={hostId}
            onChange={(e) => {
              setHostId(e.target.value);
              setProblem(null);
            }}
            disabled={busy}
          >
            {ordered.map((h) => {
              const reason = claimBlockedReason(h);
              return (
                <option key={h.id} value={h.id}>
                  {h.name}
                  {reason ? ` (${reason})` : ""}
                </option>
              );
            })}
          </select>
        </label>
        <label className="block">
          <span className="block text-xs font-medium text-text-muted mb-1.5">Session</span>
          <input
            autoFocus
            className={inputClass({ className: "font-mono" })}
            placeholder="claude --resume 8672b843-… or codex resume 01a2678a-…"
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setProblem(null);
            }}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
            aria-describedby="claim-session-hint"
          />
          <span id="claim-session-hint" className="block text-[11px] text-text-muted mt-1.5">
            {hint ??
              "Claude Code prints it when you exit (`claude --resume <id>`); Codex's is in `codex resume`. The id alone works too."}
          </span>
        </label>
        {problem && (
          <div
            role="alert"
            className="rounded-lg border border-error/20 bg-error/5 px-3 py-2 text-sm text-error space-y-2"
          >
            <p>{problem.text}</p>
            {problem.kind === "live" && (
              <Button size="sm" variant="danger" onClick={() => claim({ force: true })}>
                Claim anyway
              </Button>
            )}
            {problem.kind === "outside" && problem.canAdd && (
              <Button size="sm" variant="secondary" onClick={() => addDirAndClaim(problem.cwd)}>
                <FolderPlus />
                Add {problem.cwd} and claim
              </Button>
            )}
          </div>
        )}
      </form>
    </Dialog>
  );
}

/**
 * "Claim a session" as a page action (the Work list): loads the caller's
 * machines only once opened.
 */
export function ClaimSessionButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setOpen(true)}
        title="Continue a Claude Code or Codex session you started outside Optio"
      >
        <Import />
        Claim a session
      </Button>
      {open && <ClaimSessionWithHosts onClose={() => setOpen(false)} />}
    </>
  );
}

function ClaimSessionWithHosts({ onClose }: { onClose: () => void }) {
  const { hosts, loading, replaceHost } = useLocalHosts();
  if (loading) return null;
  if (hosts.length === 0) {
    return (
      <Dialog
        title="Claim a session"
        description="A session is claimed on the machine it runs on, through Optio Local — and no machine is paired yet."
        onClose={onClose}
        footer={
          <ButtonLink href="/machines?pair=1" onClick={onClose}>
            Pair a machine
          </ButtonLink>
        }
      >
        <p className="text-sm text-text-muted">
          Run <code className="font-mono">optio local up</code> on the computer where you started
          Claude Code or Codex, then claim the session from here.
        </p>
      </Dialog>
    );
  }
  return <ClaimSessionDialog hosts={hosts} onClose={onClose} onHostChanged={replaceHost} />;
}
