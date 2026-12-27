"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AlertTriangle, CloudUpload, Loader2 } from "lucide-react";
import type { LocalClaimAgent, LocalSessionMovePreview } from "@optio/shared";
import { api } from "@/lib/api-client";
import { Button, ButtonLink } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { inputClass } from "@/components/ui/input";

type Target = {
  hostId: string;
  sessionId: string;
  agent?: LocalClaimAgent;
  /** Once the pod session has it, or is getting it. */
  onMoved?: () => void;
};

const repoName = (url: string) => url.replace(/^https?:\/\/(github\.com\/)?/, "");

/** What stays behind, or null when the pod gets the same code. */
export function leftBehind(move: LocalSessionMovePreview): string | null {
  const { dirty, unpushedCommits: commits, commit, remoteUrl } = move;
  const parts = [
    dirty && "uncommitted changes",
    !!commits && (commits === 1 ? "1 unpushed commit" : `${commits} unpushed commits`),
  ].filter(Boolean);
  if (parts.length)
    return `This folder has ${parts.join(" and ")}. They stay on ${move.hostName}: the pod won't have them.`;
  if ((remoteUrl || commit) && (dirty === null || commits === null))
    return `Optio couldn't check this folder for uncommitted changes or unpushed commits. Any there are stay on ${move.hostName}.`;
  return null;
}

/** Where the pod starts, when that isn't what the folder has checked out. */
export function startsFrom(move: LocalSessionMovePreview): string | null {
  const { machineBranch, branch, commit } = move;
  if (!move.repoUrl || machineBranch === branch) return null;
  if (machineBranch)
    return `${machineBranch} isn't on the remote, so the pod starts from ${branch}.`;
  if (!commit) return `The folder has no branch checked out, so the pod starts from ${branch}.`;
  return `The folder is on commit ${commit.slice(0, 10)} with no branch checked out. The pod starts from ${branch}, which may not have that commit.`;
}

const messages = (n: number) => (n === 1 ? "1 message" : `${n} messages`);

/** How the pod's copy and the machine's stand to each other, for one already moved. */
export function sinceTheMove(move: LocalSessionMovePreview): string | null {
  const { existing, hostName } = move;
  if (!existing) return null;
  const { lost, turns, machineChanged } = existing;
  if (lost)
    return (
      "Its pod no longer has the conversation. It can be copied there again, as it is now on " +
      `${hostName}.` +
      (turns
        ? ` The agent won't know about the ${messages(turns)} it answered in the pod, and changes it never pushed from there may be gone.`
        : "")
    );
  if (turns && machineChanged)
    return `Both have gone on since it was moved: the pod's and the one on ${hostName} are separate conversations now.`;
  if (turns)
    return `The agent has answered ${messages(turns)} in the pod. The conversation on ${hostName} doesn't have them: the two are separate now.`;
  if (machineChanged)
    return `The conversation on ${hostName} has gone on since it was moved. The pod doesn't have that part: the two are separate now.`;
  return null;
}

/** Whose account the conversation goes to the model under. */
function signsInWith(move: LocalSessionMovePreview, agent: string): string {
  const under = "so the conversation is sent to the model under that account.";
  if (move.signIn === "machine")
    return `The agent goes on with the ChatGPT sign-in on ${move.signInMachine ?? "your machine"}, which you let Optio use, ${under}`;
  if (move.signIn)
    return `The agent goes on with ${move.signIn === "own" ? "your own" : "your organization's"} ${agent} sign-in in Optio, not the one on ${move.hostName}, ${under}`;
  return `Optio can't tell which ${agent} sign-in the pod will use, or whether it has one. The conversation is sent to the model under whichever it is.`;
}

/** What happens to the conversation: said before anything is copied. */
export function whatIsCopied(move: LocalSessionMovePreview): string[] {
  const agent = move.agent === "codex" ? "Codex" : "Claude Code";
  return [
    "The conversation is copied to the pod. The text of up to 1,000 recent messages is also kept in Optio's database, even after the pod is gone. Only token formats Optio recognizes are masked there: any other secret in the chat stays readable. You can delete this text once the pod session has ended.",
    signsInWith(move, agent),
    "Code isn't copied. The agent waits for your next message.",
  ];
}

/**
 * "Move to a pod": continue a session from the caller's machine in a pod.
 * Nothing is copied until the person confirms, having seen which repo and
 * branch the pod gets and what stays behind.
 */
function MoveToPodDialog({
  hostId,
  sessionId,
  agent,
  onMoved,
  onClose,
}: Target & { onClose: () => void }) {
  const router = useRouter();
  const [move, setMove] = useState<LocalSessionMovePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A repo to use instead, or "" for none, when the folder's isn't here. */
  const [picked, setPicked] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    api
      .previewSessionMove(hostId, sessionId, agent)
      .then((res) => !gone && setMove(res.move))
      .catch((err) => !gone && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      gone = true;
    };
  }, [hostId, sessionId, agent]);

  async function confirm() {
    if (!move) return;
    setBusy(true);
    setError(null);
    try {
      const { session, reused } = await api.moveSessionToPod(hostId, sessionId, {
        agent: move.agent,
        ...(move.repoUrl || move.existing ? {} : { repoUrl: picked || null }),
      });
      if (reused) toast.success("That session is already in a pod");
      onClose();
      onMoved?.();
      router.push(`/work/${session.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const warning = move && leftBehind(move);
  const existing = move?.existing;
  const open = existing && !existing.lost;
  const from = move && startsFrom(move);
  const since = move && sinceTheMove(move);
  return (
    <Dialog
      title="Move to a pod"
      description="Continue this conversation in an Optio pod. The session on your machine stays as it is."
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          {open ? (
            <ButtonLink href={`/work/${existing.sessionId}`} onClick={onClose}>
              Open it
            </ButtonLink>
          ) : (
            <Button
              onClick={() => void confirm()}
              disabled={
                busy || !move || !!move.live || (!existing && !move.repoUrl && picked === null)
              }
            >
              {busy ? <Loader2 className="animate-spin" /> : <CloudUpload />}
              {existing ? "Copy again" : "Copy and move"}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-3 text-sm">
        {!move && !error && (
          <p role="status" className="flex items-center gap-2 text-text-muted">
            <Loader2 className="h-4 w-4 animate-spin" />
            Asking the machine…
          </p>
        )}
        {existing && <p>This session is already open in a pod.</p>}
        {since && <p className={open ? "text-text-muted" : undefined}>{since}</p>}
        {move && !open && (
          <>
            {existing ? null : move.repoUrl ? (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
                <dt className="text-text-muted">Repo</dt>
                <dd className="break-all font-mono text-xs leading-5">{repoName(move.repoUrl)}</dd>
                <dt className="text-text-muted">Branch</dt>
                <dd className="break-all font-mono text-xs leading-5">{move.branch}</dd>
              </dl>
            ) : (
              <label className="block">
                <span className="mb-1.5 block text-text-muted">
                  {move.remoteUrl
                    ? `This workspace has no repo a pod can use for ${repoName(move.remoteUrl)}.`
                    : "The session's folder has no git remote."}{" "}
                  Choose what the pod checks out.
                </span>
                <select
                  className={inputClass()}
                  aria-label="Repo"
                  value={picked === null ? "unset" : picked}
                  onChange={(e) => setPicked(e.target.value === "unset" ? null : e.target.value)}
                  disabled={busy}
                >
                  <option value="unset" disabled>
                    Choose…
                  </option>
                  <option value="">No repo</option>
                  {move.repos.map((url) => (
                    <option key={url} value={url}>
                      {repoName(url)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!existing && from && <p className="break-words text-text-muted">{from}</p>}
            {warning && (
              <p className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                {warning}
              </p>
            )}
            {whatIsCopied(move).map((line) => (
              <p key={line} className="text-text-muted">
                {line}
              </p>
            ))}
            {move.live && (
              <p role="alert" className="text-error">
                It still looks open on {move.hostName}: {move.live}. Close it there first.
              </p>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-error">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** The action, wherever a machine's session is shown. */
export function MoveToPodButton({
  hostId,
  sessionId,
  agent,
  onMoved,
  name,
  label = "Move to a pod",
  ...button
}: Target & { /** Which session, for a list of them. */ name?: string; label?: string } & Pick<
    ComponentProps<typeof Button>,
    "size" | "variant" | "disabled"
  >) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        {...button}
        onClick={() => setOpen(true)}
        title="Continue this conversation in an Optio pod"
        aria-label={name ? `Move ${name} to a pod` : undefined}
      >
        <CloudUpload />
        {label}
      </Button>
      {open && (
        <MoveToPodDialog
          hostId={hostId}
          sessionId={sessionId}
          agent={agent}
          onMoved={onMoved}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
