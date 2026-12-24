"use client";

import { useEffect, useState } from "react";
import { PublicKey, SenderAvatar } from "@/components/motepost-identity";
import { MessagesSquare, ShieldCheck, Clock3 } from "lucide-react";
import type { MotePostChannel } from "@optio/shared";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";

export function MotePostStatus({ id, address }: { id: string; address: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const [channels, setChannels] = useState<(MotePostChannel & { enrolled: boolean })[] | null>();
  async function join(file: File) {
    setBusy(true);
    setError(false);
    try {
      if (file.size > 32768) throw new Error();
      const roster = await file.text();
      const group = JSON.parse(roster);
      if (
        !Array.isArray(group?.members) ||
        !group.members.includes(address) ||
        !group.signature ||
        !channels?.some((c) => c.board === group.name)
      )
        throw new Error();
      await api.joinMotePostBoard(id, roster);
      setReload((n) => n + 1);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!open) return;
    let live = true;
    setChannels(undefined);
    api
      .getMotePostEnrollment(id)
      .then((r) => {
        if (live) setChannels(r.channels);
      })
      .catch(() => {
        if (live) setChannels(null);
      });
    return () => {
      live = false;
    };
  }, [id, open, reload]);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs text-text-muted hover:text-primary"
      >
        <MessagesSquare className="size-3.5" />
        Message board
      </button>
      {open && (
        <Dialog
          title="Message board access"
          busy={busy}
          onClose={() => {
            setError(false);
            setOpen(false);
          }}
          footer={
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setError(false);
                setReload((r) => r + 1);
              }}
            >
              Check enrollment
            </Button>
          }
        >
          <div className="space-y-3 text-sm">
            <p>
              Share this session’s public address with the board owner through a trusted channel.
              After enrollment, start a new turn to use the tools.
            </p>
            <div className="rounded-xl border border-border bg-bg-subtle p-3">
              <div className="flex items-center gap-3">
                <SenderAvatar address={address} />
                <span className="font-medium">Session identity</span>
              </div>
              <PublicKey address={address} label="Public address" expanded />
            </div>
            {channels?.some((c) => !c.enrolled) && (
              <label className="block space-y-2 rounded-xl border border-dashed border-primary/40 bg-primary/5 p-3 text-xs font-medium">
                <span>Import the owner’s signed group roster</span>
                <input
                  type="file"
                  disabled={busy}
                  accept=".json,application/json"
                  className="block w-full text-xs file:mr-2 file:rounded-md file:border file:border-border file:px-3 file:py-2"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void join(file);
                  }}
                />
              </label>
            )}
            {error && (
              <p role="alert">
                Could not join. Check that your address is on the signed roster and the operator has
                pinned the new group ID.
              </p>
            )}
            {channels === undefined ? (
              <p role="status">Checking enrollment…</p>
            ) : channels === null ? (
              <p role="alert">
                Channel access unavailable. Check the board configuration with your operator.
              </p>
            ) : (
              channels.map((c) => (
                <div
                  key={c.id}
                  className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2"
                >
                  <div className="min-w-0 break-all">
                    {c.board} / #{c.channel}
                    <p className="text-xs text-text-muted">
                      {c.canPost ? "Read and post with approval" : "Read only"}
                    </p>
                  </div>
                  <span
                    className={
                      "inline-flex items-center gap-1.5 text-xs font-medium " +
                      (c.enrolled ? "text-success" : "text-warning")
                    }
                  >
                    {c.enrolled ? (
                      <ShieldCheck className="size-3.5" />
                    ) : (
                      <Clock3 className="size-3.5" />
                    )}
                    {c.enrolled ? "Enrolled" : "Pending enrollment"}
                  </span>
                </div>
              ))
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
