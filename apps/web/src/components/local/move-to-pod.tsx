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

type Target = { hostId: string; sessionId: string; agent?: LocalClaimAgent };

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

/**
 * "Move to a pod": continue a session from the caller's machine in a pod.
 * Nothing is copied until the person confirms, having seen which repo and
 * branch the pod gets and what stays behind.
 */
function MoveToPodDialog({ hostId, sessionId, agent, onClose }: Target & { onClose: () => void }) {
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
        ...(move.repoUrl ? {} : { repoUrl: picked || null }),
      });
      if (reused) toast.success("That session is already in a pod");
      onClose();
      router.push(`/work/${session.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const warning = move && leftBehind(move);
  const open = move?.existingSessionId;
  const branchMoved = move?.repoUrl && move.machineBranch && move.branch !== move.machineBranch;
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
            <ButtonLink href={`/work/${open}`} onClick={onClose}>
              Open it
            </ButtonLink>
          ) : (
            <Button
              onClick={() => void confirm()}
              disabled={busy || !move || !!move.live || (!move.repoUrl && picked === null)}
            >
              {busy ? <Loader2 className="animate-spin" /> : <CloudUpload />}
              Copy and move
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
        {move && open && <p>This session is already open in a pod.</p>}
        {move && !open && (
          <>
            {move.repoUrl ? (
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
            {branchMoved && (
              <p className="text-text-muted">
                <code className="break-all font-mono text-xs">{move.machineBranch}</code> isn&apos;t
                on the remote, so the pod starts from{" "}
                <code className="break-all font-mono text-xs">{move.branch}</code>.
              </p>
            )}
            {warning && (
              <p className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                {warning}
              </p>
            )}
            <p className="text-text-muted">
              The conversation, with anything secret said in it, will be copied to Optio&apos;s pod.
              Code isn&apos;t copied. The agent waits for your next message.
            </p>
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
  name,
  ...button
}: Target & { /** Which session, for a list of them. */ name?: string } & Pick<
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
        Move to a pod
      </Button>
      {open && (
        <MoveToPodDialog
          hostId={hostId}
          sessionId={sessionId}
          agent={agent}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
