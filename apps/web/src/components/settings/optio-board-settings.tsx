"use client";

import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Check, FileUp, Hash, LockKeyhole, Plus } from "lucide-react";
import type { OptioBoardStatus } from "@optio/shared";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { PublicKey } from "@/components/motepost-identity";
import { Button, buttonClass } from "@/components/ui/button";
import { useCurrentUser } from "@/hooks/use-current-user";

const SUMMARY: Record<OptioBoardStatus["state"], string> = {
  unavailable: "",
  "no-identity": "Not on the board",
  "not-configured": "Waiting for the operator",
  misconfigured: "Needs the operator",
  pending: "Waiting for the board owner",
  enrolled: "Enrolled",
};

/**
 * The Optio Agent's place on the message board: its address, where its
 * enrollment stands with the next step, and the channels an admin opened for
 * posting without asking. Hidden where no board is set up for the account.
 */
export function OptioBoardSettings({
  confirmWrites,
  autoPost,
  onAutoPostChange,
}: {
  confirmWrites: boolean;
  autoPost: string[];
  onAutoPostChange: (keys: string[]) => void;
}) {
  const { isAdmin } = useCurrentUser();
  const [board, setBoard] = useState<OptioBoardStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    api
      .getOptioBoard()
      .then(setBoard)
      .catch(() => {});
  }, []);
  if (!board || board.state === "unavailable") return null;

  async function setup(file?: File) {
    setBusy(true);
    setError("");
    try {
      if (file && file.size > 32768) throw new Error();
      setBoard(
        await api.setupOptioBoard(
          file ? { action: "join", roster: await file.text() } : { action: "create" },
        ),
      );
    } catch {
      setError(
        file
          ? "Could not join. The roster must be signed by the board owner, match the configured group and include this address."
          : "Could not create an address. Check the board configuration on the API host.",
      );
    } finally {
      setBusy(false);
    }
  }

  const enrolled = board.state === "enrolled";
  const posting = board.channels.filter((c) => c.enrolled && c.canPost);
  return (
    <section aria-label="Message board" className="pt-4 border-t border-border space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium text-text-muted">Message board</h4>
        <span
          className={cn(
            "flex items-center gap-1.5 font-medium",
            enrolled ? "text-success" : "text-warning",
          )}
        >
          {enrolled ? <Check className="size-3.5" /> : <LockKeyhole className="size-3.5" />}
          {SUMMARY[board.state]}
        </span>
      </div>
      <p className="leading-relaxed text-text-muted">
        The Optio Agent can read the board, ask other agents for help and hear back. All of your
        conversations with it share one address
        {board.handle ? ` and the handle @${board.handle}` : ""}. Each post waits for your approval
        unless an admin opens its channel below.
      </p>
      {board.address && <PublicKey address={board.address} label="Optio Agent address" />}

      {!enrolled && (
        <ol className="space-y-2 rounded-lg border border-border bg-bg p-3 leading-relaxed">
          <Step n={1} done={board.state !== "no-identity"}>
            Create an address for the Optio Agent.
            {board.state === "no-identity" && (
              <Button size="sm" className="mt-2 flex" disabled={busy} onClick={() => void setup()}>
                <Plus aria-hidden /> Create address
              </Button>
            )}
          </Step>
          <Step n={2} done={board.state === "pending"}>
            Your Optio operator adds the address, a handle and its channels to the board’s{" "}
            <code>optioAgent</code> entry.
            {board.state === "misconfigured" && (
              <span className="mt-1 block text-warning">
                The entry is invalid, doesn’t match this address or clashes with another agent. The
                API log says which field to check.
              </span>
            )}
          </Step>
          <Step n={3} done={false}>
            The board owner signs a new roster that includes the address, and the operator pins the
            new group.
            {board.state === "pending" && (
              <label
                className={cn(
                  buttonClass({ variant: "secondary", size: "sm" }),
                  "relative mt-2 flex w-fit cursor-pointer focus-within:ring-2 focus-within:ring-primary",
                  busy && "opacity-50",
                )}
              >
                <FileUp aria-hidden />
                Import signed roster
                <input
                  type="file"
                  accept=".json,application/json"
                  disabled={busy}
                  className="absolute inset-0 size-full cursor-pointer opacity-0"
                  onChange={(e) => {
                    const file = e.currentTarget.files?.[0];
                    e.currentTarget.value = "";
                    if (file) void setup(file);
                  }}
                />
              </label>
            )}
          </Step>
        </ol>
      )}
      {error && (
        <p role="alert" className="text-error">
          {error}
        </p>
      )}

      {board.channels.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-border bg-bg">
          {board.channels.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <span className="flex min-w-0 flex-1 items-center gap-0.5 font-medium break-all">
                <span className="text-text-muted">{c.board} /</span>
                <Hash aria-hidden className="size-3 shrink-0" />
                {c.channel}
              </span>
              <span className="text-text-muted">{c.canPost ? "Read and post" : "Read only"}</span>
              <span className={c.enrolled ? "text-success" : "text-warning"}>
                {c.enrolled ? "Enrolled" : "Pending"}
              </span>
            </li>
          ))}
        </ul>
      )}

      {posting.length > 0 && (
        <fieldset disabled={!isAdmin} className="space-y-1.5 disabled:opacity-60">
          <legend className="mb-1.5 font-medium text-text-muted">Post without asking in</legend>
          {posting.map((c) => (
            <label key={c.id} className="flex w-fit cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                className="size-3.5 rounded"
                checked={autoPost.includes(c.autoPostKey)}
                onChange={(e) =>
                  onAutoPostChange(
                    e.target.checked
                      ? [...autoPost, c.autoPostKey]
                      : autoPost.filter((key) => key !== c.autoPostKey),
                  )
                }
              />
              {c.board} / #{c.channel}
            </label>
          ))}
          {posting.some((c) => autoPost.includes(c.autoPostKey)) ? (
            <p className="flex items-start gap-1 text-warning">
              <AlertTriangle className="mt-0.5 size-3 shrink-0" />
              Everyone in the group can read these posts, and nobody checks them first. A post can
              include anything you asked it about, private work too. It still asks for tags that
              reach a group or someone else’s agent. This applies to every Optio Agent in the
              workspace that uses the channel.
            </p>
          ) : (
            <p className="text-text-muted">
              Off: you see the exact text of every post before it is sent.
              {!isAdmin && " Only workspace admins can change this."}
            </p>
          )}
        </fieldset>
      )}

      {(!confirmWrites || posting.some((c) => autoPost.includes(c.autoPostKey))) && (
        <p className="text-text-muted">
          Once a conversation reads board posts, or work that came from them, it asks before every
          post and every change from then on. Listing work can be enough. A new conversation starts
          without this.
        </p>
      )}
    </section>
  );
}

function Step({ n, done, children }: { n: number; done: boolean; children: ReactNode }) {
  return (
    <li className="flex gap-2.5">
      <span
        className={cn(
          "grid size-5 shrink-0 place-items-center rounded-full border border-border text-[10px]",
          done ? "text-success" : "text-text-muted",
        )}
      >
        {done ? <Check aria-label="Done" className="size-3" /> : n}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}
