"use client";

import { useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

const POD_LEFT =
  "The chat text is deleted from Optio's database, but the pod that also has it couldn't be deleted.";

type Deleted = { session: any; podTextLeft: boolean };

/** Delete what was said in an ended session moved from a machine, after a confirmation. */
export function DeleteChatTextButton({
  sessionId,
  hostName,
  onDeleted,
}: {
  sessionId: string;
  hostName: string;
  onDeleted: (result: Deleted) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ledTeam, setLedTeam] = useState(false);

  function show(next: boolean) {
    setError(null);
    setOpen(next);
    if (next)
      api
        .getAgentTeams(sessionId)
        .then(({ teams }) => setLedTeam(teams.some((t) => t.root.id === sessionId)))
        // Then the dialog only says that what was passed to other work stays.
        .catch(() => {});
  }

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.deleteSessionChatText(sessionId);
      if (!result.podTextLeft) toast.success("Chat text deleted");
      setOpen(false);
      onDeleted(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  }

  return (
    <>
      <Button size="sm" variant="danger" onClick={() => show(true)}>
        <Trash2 />
        Delete chat text
      </Button>
      {open && (
        <Dialog
          title="Delete the chat text?"
          description="This can't be undone."
          onClose={() => show(false)}
          busy={busy}
          footer={
            <>
              <Button variant="secondary" onClick={() => show(false)} disabled={busy}>
                Cancel
              </Button>
              <Button variant="danger" onClick={() => void confirm()} disabled={busy}>
                {busy ? <Loader2 className="animate-spin" /> : <Trash2 />}
                Delete chat text
              </Button>
            </>
          }
        >
          <div className="space-y-3 text-sm leading-relaxed text-text-muted">
            <p>
              Optio deletes everything said in this session, and its pod with the copied
              conversation. Changes in the pod that were never pushed go too. The session, its cost
              and its pull requests stay in your history.
            </p>
            <p>Text the agent already posted, pushed or passed to other work stays.</p>
            {ledTeam && (
              <p>
                This session led a team of agents. The team&apos;s goals and reports are deleted.
                Its members&apos; own work, with their prompts and transcripts, stays.
              </p>
            )}
            <p>
              The original on {hostName} isn&apos;t touched. If it also ran there as an Optio Local
              session, that session keeps its own history.
            </p>
            <p>Backups of Optio&apos;s database may keep the text until they expire.</p>
            {error && (
              <p role="alert" className="text-error">
                {error}
              </p>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}

/** In place of the conversation, once its text is deleted. */
export function ChatTextDeleted({
  sessionId,
  at,
  hostName,
  podTextLeft,
  onDeleted,
}: {
  sessionId: string;
  at: string;
  hostName: string;
  podTextLeft: boolean;
  /** Unset for someone who can't retry. */
  onDeleted?: (result: Deleted) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function retry() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.deleteSessionChatText(sessionId);
      if (result.podTextLeft) setError("The pod still couldn't be deleted.");
      onDeleted?.(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  }

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-text-muted">
      <p className="max-w-md">
        The chat text was deleted on {new Date(at).toLocaleString()}. This session can&apos;t be
        read or resumed from Optio. The original on {hostName} wasn&apos;t touched.
      </p>
      {podTextLeft && (
        <>
          <p role="alert" className="max-w-md text-error">
            {POD_LEFT} {error}
          </p>
          {onDeleted && (
            <Button size="sm" variant="secondary" onClick={() => void retry()} disabled={busy}>
              {busy && <Loader2 className="animate-spin" />}
              Try again
            </Button>
          )}
        </>
      )}
    </div>
  );
}
