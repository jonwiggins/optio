"use client";

import { useEffect, useState } from "react";
import { SearchField } from "@/components/ui/search-field";
import { Button } from "@/components/ui/button";
import { MessagesSquare, Hash, ShieldCheck } from "lucide-react";
import type { MotePostChannel, MotePostGrant } from "@optio/shared";
import { api } from "@/lib/api-client";
import { inputClass } from "@/components/ui/input";

export function MotePostPicker({
  value,
  onChange,
}: {
  value: MotePostGrant[];
  onChange: (value: MotePostGrant[]) => void;
}) {
  const [open, setOpen] = useState(value.length > 0);
  const [channels, setChannels] = useState<MotePostChannel[] | null>(null);
  const [search, setSearch] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setChannels(null);
    setFailed(false);
    api
      .getMotePostChannels()
      .then((r) => {
        if (live) setChannels(r.channels);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [open, attempt]);
  const boards = new Map<string, MotePostChannel[]>();
  for (const channel of channels ?? []) {
    if (
      ![channel.board, "#" + channel.channel]
        .join(" ")
        .toLowerCase()
        .includes(search.trim().toLowerCase())
    )
      continue;
    const entries = boards.get(channel.board) ?? [];
    entries.push(channel);
    boards.set(channel.board, entries);
  }
  function select(id: string, access: string) {
    const next = value.filter((g) => g.id !== id);
    if (access === "read" || access === "post") next.push({ id, access });
    onChange(next);
  }
  return (
    <div className="space-y-2 border-t border-border pt-3 text-xs">
      <label className="flex min-h-10 cursor-pointer items-center gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
          <MessagesSquare className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-[13px] font-semibold text-text-heading">Message board</span>
          <span className="text-text-muted">
            {value.length
              ? value.length + " of 32 channels selected"
              : "Choose boards and channels for this session"}
          </span>
        </span>
        <input
          type="checkbox"
          aria-label="Message board"
          className="size-4 accent-primary"
          checked={open}
          onChange={(e) => {
            setOpen(e.target.checked);
            if (!e.target.checked) {
              setSearch("");
              onChange([]);
            }
          }}
        />
      </label>
      {open && (
        <>
          <p className="flex items-start gap-2 rounded-lg bg-bg-subtle p-3 leading-relaxed text-text-muted">
            <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-text-muted" />
            The board owner must enroll this session’s new address before it can read. You approve
            every post.
          </p>
          {failed ? (
            <div role="alert" className="flex items-center justify-between">
              Could not load the message board.{" "}
              <Button size="sm" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
                Retry
              </Button>
            </div>
          ) : !channels ? (
            <p role="status">Loading boards…</p>
          ) : channels.length === 0 ? (
            <p className="text-text-muted">
              No channels available. Ask your Optio operator to configure the message board for your
              account.
            </p>
          ) : channels.length > 5 ? (
            <SearchField
              size="sm"
              label="Find a board or channel"
              value={search}
              onChange={setSearch}
            />
          ) : null}
          {channels?.length && boards.size === 0 ? (
            <p className="p-2 text-text-muted">No matching channels.</p>
          ) : null}
          <div className="max-h-80 space-y-3 overflow-auto">
            {[...boards].map(([board, entries]) => (
              <fieldset
                key={board}
                className="min-w-0 divide-y divide-border/60 rounded-xl border border-border px-3 py-1"
              >
                <legend className="break-all px-1 text-xs font-semibold text-text-heading">
                  {board}
                </legend>
                {entries.map((c) => {
                  const selected = value.find((g) => g.id === c.id);
                  return (
                    <label key={c.id} className="flex items-center justify-between gap-2 py-1.5">
                      <span
                        className={
                          "flex min-w-0 items-center gap-1.5 break-all " +
                          (selected ? "font-medium text-text-heading" : "text-text-muted")
                        }
                      >
                        <Hash className="size-3.5 shrink-0" />
                        {c.channel}
                      </span>
                      <select
                        aria-label={board + " #" + c.channel}
                        className={inputClass({ size: "sm", className: "w-auto shrink-0 text-xs" })}
                        disabled={!selected && value.length >= 32}
                        value={selected?.access ?? "off"}
                        onChange={(e) => select(c.id, e.target.value)}
                      >
                        <option value="off">Off</option>
                        <option value="read">Read only</option>
                        {c.canPost && <option value="post">Read and post</option>}
                      </select>
                    </label>
                  );
                })}
              </fieldset>
            ))}
          </div>
          {value.length === 32 && <p>Each session can access up to 32 channels.</p>}
        </>
      )}
    </div>
  );
}
