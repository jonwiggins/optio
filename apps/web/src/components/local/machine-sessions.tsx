"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { History, Import, Loader2, RefreshCw } from "lucide-react";
import type {
  LocalClaimAgent,
  LocalMachineSessionEntry,
  LocalMachineSessionsResponse,
} from "@optio/shared";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { useLocalHosts } from "@/hooks/use-local-hosts";
import { useMachineSessions } from "@/hooks/use-machine-sessions";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { inputClass } from "@/components/ui/input";
import { SearchField } from "@/components/ui/search-field";
import { Segmented } from "@/components/ui/segmented";
import { ClaimSessionWithHosts } from "./claim-session";
import { MachineSessionRow, machineSessionTitle } from "./machine-session-row";
import { MoveToPodButton } from "./move-to-pod";

/** Why a machine can't list its sessions right now, or null when it can. */
export function sessionsBlockedReason(host: {
  state?: string;
  listSessions?: boolean;
}): string | null {
  if (host.state !== "online") return "offline";
  if (!host.listSessions) return "update its Optio CLI to list its sessions";
  return null;
}

const plural = (n: number) => (n === 1 ? "1 more session" : `${n} more sessions`);

/** What the list leaves out, and why. */
function notListed(page: LocalMachineSessionsResponse): string[] {
  const { hiddenCount, missingCount, unverifiedCount, titlesHidden } = page;
  // The machine may still be going through its transcripts.
  const end = page.nextCursor ? " so far." : ".";
  const notes: string[] = [];
  if (hiddenCount === null)
    notes.push(
      "Sessions in folders this machine doesn't share, or that can't be resumed, aren't listed.",
    );
  if (hiddenCount) notes.push(`${plural(hiddenCount)} in folders this machine doesn't share${end}`);
  if (missingCount) notes.push(`${plural(missingCount)} in folders that no longer exist${end}`);
  if (unverifiedCount)
    notes.push(
      `${plural(unverifiedCount)} can't be resumed: damaged or incomplete transcripts${end}`,
    );
  if (titlesHidden) notes.push("This machine keeps session titles to itself.");
  return notes;
}

/**
 * "On this machine": the Claude Code and Codex sessions a paired machine
 * has, including ones started outside Optio, as its daemon lists them.
 * Resume goes through the claim, with all its checks.
 */
export function MachineSessionsList({ host, onOpened }: { host: any; onOpened?: () => void }) {
  const router = useRouter();
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [agent, setAgent] = useState<LocalClaimAgent | "all">("all");
  const [scripted, setScripted] = useState(false);
  const [resuming, setResuming] = useState<string | null>(null);
  const [refused, setRefused] = useState<{ sessionId: string; text: string } | null>(null);
  const { page, stalled, loading, error, refetch, loadMore } = useMachineSessions(host.id, {
    search: search || undefined,
    agent: agent === "all" ? undefined : agent,
    includeScripted: scripted,
  });

  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);

  async function resume(session: LocalMachineSessionEntry) {
    setResuming(session.sessionId);
    setRefused(null);
    try {
      const { terminal, reused } = await api.claimLocalSession(host.id, {
        key: session.sessionId,
        agent: session.agent,
      });
      toast.success(reused ? "That session is already in Optio" : "Session resumed");
      onOpened?.();
      router.push(`/work/${terminal.id}`);
    } catch (err) {
      setRefused({
        sessionId: session.sessionId,
        text: err instanceof Error ? err.message : String(err),
      });
      setResuming(null);
    }
  }

  const notes = page ? notListed(page) : [];
  const filtered = !!search || agent !== "all";
  return (
    <div className="rounded-lg border border-border/70 bg-bg">
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 p-3">
        <SearchField
          size="sm"
          label="Search sessions"
          value={typed}
          onChange={setTyped}
          className="min-w-[10rem] flex-1"
        />
        <Segmented
          aria-label="Agent"
          value={agent}
          onChange={setAgent}
          options={[
            { value: "all", label: "All" },
            { value: "claude-code", label: "Claude Code" },
            { value: "codex", label: "Codex" },
          ]}
        />
        <label className="flex items-center gap-1.5 text-xs text-text-muted">
          <input
            type="checkbox"
            checked={scripted}
            onChange={(e) => setScripted(e.target.checked)}
            className="accent-primary"
          />
          Scripted runs
        </label>
        <button
          type="button"
          onClick={refetch}
          aria-label="Refresh sessions"
          title="Refresh sessions"
          className="rounded-lg p-1.5 text-text-muted transition-colors hover:bg-bg-hover hover:text-text"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
        </button>
      </div>
      {error && (
        <p role="alert" className="px-4 py-3 text-xs text-error">
          {error}
        </p>
      )}
      {!page && loading && (
        <p className="flex items-center gap-2 px-4 py-3 text-xs text-text-muted" role="status">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Asking {host.name}…
        </p>
      )}
      {page && page.sessions.length === 0 && !page.nextCursor && !error && (
        <p className="px-4 py-3 text-xs text-text-muted">
          {filtered
            ? "No session matches."
            : "No Claude Code or Codex sessions in the folders this machine shares."}
        </p>
      )}
      {page && page.sessions.length > 0 && (
        <ul
          aria-label={`Sessions on ${host.name}`}
          className={cn("divide-y divide-border/60", loading && "opacity-60")}
        >
          {page.sessions.map((s) => (
            <MachineSessionRow
              key={s.sessionId}
              session={s}
              busy={resuming !== null}
              resuming={resuming === s.sessionId}
              error={refused?.sessionId === s.sessionId ? refused.text : null}
              onResume={() => void resume(s)}
              actions={
                host.exportSessions && (
                  <MoveToPodButton
                    size="sm"
                    variant="ghost"
                    hostId={host.id}
                    sessionId={s.sessionId}
                    agent={s.agent}
                    name={machineSessionTitle(s)}
                    disabled={resuming !== null || s.open}
                  />
                )
              }
            />
          ))}
        </ul>
      )}
      {page && stalled && !error && (
        <p
          role="status"
          className={cn(
            "px-4 py-3 text-xs text-text-muted",
            page.sessions.length > 0 && "border-t border-border/60",
          )}
        >
          Still checking the transcripts on {host.name}.{" "}
          {page.sessions.length ? "No older session to show yet." : "No session to show yet."}
        </p>
      )}
      {page?.nextCursor && (
        <div className="border-t border-border/60 px-4 py-2">
          <Button size="sm" variant="ghost" onClick={loadMore} disabled={loading}>
            {loading && <Loader2 className="animate-spin" />}
            {stalled ? "Keep checking" : "Show older sessions"}
          </Button>
        </div>
      )}
      {notes.length > 0 && (
        <div className="space-y-0.5 border-t border-border/60 px-4 py-2 text-[11px] text-text-muted">
          {notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
          {page?.titlesHidden && page.titlesCommand && (
            <p>
              To send them, run{" "}
              <code className="break-all font-mono text-text">{page.titlesCommand}</code> on it.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** The list for one of the caller's machines, picked at the top; pasting an id is the way around it. */
function MachineSessionsDialog({
  hosts,
  onClose,
  onPasteId,
}: {
  hosts: any[];
  onClose: () => void;
  onPasteId: () => void;
}) {
  const ordered = [...hosts].sort(
    (a, b) =>
      Number(!sessionsBlockedReason(b)) - Number(!sessionsBlockedReason(a)) ||
      String(a.name).localeCompare(String(b.name)),
  );
  const [hostId, setHostId] = useState<string>(ordered[0]?.id ?? "");
  const host = hosts.find((h) => h.id === hostId) ?? ordered[0];
  const blocked = sessionsBlockedReason(host);
  return (
    <Dialog
      wide
      title="On this machine"
      description="Claude Code and Codex sessions on your computer, including ones started outside Optio. Resume one to continue it here."
      onClose={onClose}
      footer={
        <Button variant="secondary" onClick={onPasteId}>
          <Import />
          Paste a session id
        </Button>
      }
    >
      <div className="space-y-4">
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-text-muted">Machine</span>
          <select
            className={inputClass()}
            value={host.id}
            onChange={(e) => setHostId(e.target.value)}
          >
            {ordered.map((h) => {
              const reason = sessionsBlockedReason(h);
              return (
                <option key={h.id} value={h.id}>
                  {h.name}
                  {reason ? ` (${reason})` : ""}
                </option>
              );
            })}
          </select>
        </label>
        {blocked ? (
          <p className="text-sm text-text-muted">
            {host.name}: {blocked}.
          </p>
        ) : (
          <MachineSessionsList key={host.id} host={host} onOpened={onClose} />
        )}
      </div>
    </Dialog>
  );
}

/** "On this machine" as a page action (the Work list), next to "Claim a session". */
export function MachineSessionsButton() {
  const [open, setOpen] = useState<"list" | "paste" | null>(null);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setOpen("list")}
        title="Claude Code and Codex sessions on your machines, to resume in Optio"
      >
        <History />
        On this machine
      </Button>
      {open === "list" && (
        <MachineSessionsWithHosts
          onClose={() => setOpen(null)}
          onPasteId={() => setOpen("paste")}
        />
      )}
      {open === "paste" && <ClaimSessionWithHosts onClose={() => setOpen(null)} />}
    </>
  );
}

function MachineSessionsWithHosts(props: { onClose: () => void; onPasteId: () => void }) {
  const { hosts, loading } = useLocalHosts();
  if (loading) return null;
  // The claim dialog says how to pair the first machine.
  if (hosts.length === 0) return <ClaimSessionWithHosts onClose={props.onClose} />;
  return <MachineSessionsDialog hosts={hosts} {...props} />;
}
