"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowLeftRight, Plus } from "lucide-react";
import { useWorkFeed } from "@/hooks/use-work-feed";
import { matchesWork } from "@/lib/work-feed";
import { workHref } from "@/lib/work-href";
import { IfCanMutate } from "@/components/role-gate";
import { Dialog } from "@/components/ui/dialog";
import { SearchField } from "@/components/ui/search-field";

export function WorkSwitcher({ inSession = false }: { inSession?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label="Switch work"
        title="Switch work"
        className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-text-muted hover:bg-bg-hover hover:text-text"
        onClick={() => setOpen(true)}
      >
        <ArrowLeftRight className="h-3.5 w-3.5" />{" "}
        <span className={inSession ? "hidden @3xl:inline" : undefined}>Switch work</span>
      </button>
      {open && <WorkDialog close={() => setOpen(false)} />}
    </>
  );
}

// Only subscribe while open. The feed already applies workspace visibility
// and puts work needing attention first.
function WorkDialog({ close }: { close: () => void }) {
  const [query, setQuery] = useState("");
  const { rows, loading, error, refetch } = useWorkFeed();
  const matches = rows.filter((row) => matchesWork(row, query));
  return (
    <Dialog
      title="Switch work"
      onClose={close}
      footer={
        <>
          <Link
            href="/work"
            className="mr-auto text-sm text-primary hover:underline"
            onClick={close}
          >
            All work
          </Link>
          <IfCanMutate>
            <Link
              href="/work/new"
              className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
              onClick={close}
            >
              <Plus className="h-4 w-4" />
              New work
            </Link>
          </IfCanMutate>
        </>
      }
    >
      <SearchField
        autoFocus
        label="Search work"
        placeholder="Search by name, location, runtime or status…"
        value={query}
        onChange={setQuery}
      />
      <div className="mt-3 max-h-[50dvh] overflow-y-auto text-sm text-text-muted">
        {loading ? (
          <p role="status">Loading work…</p>
        ) : error ? (
          <p role="alert">
            Couldn’t load work.{" "}
            <button onClick={refetch} className="text-primary underline">
              Try again
            </button>
          </p>
        ) : matches.length === 0 ? (
          <p role="status">No matching work</p>
        ) : (
          matches.map((row) => (
            <Link
              key={row.key}
              href={workHref(row.href)}
              onClick={close}
              className="block rounded-lg px-3 py-2 hover:bg-bg-hover focus-visible:bg-bg-hover"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium text-text">{row.name}</span>
                <span className="shrink-0 text-xs">{row.statusLabel}</span>
              </div>
              <div className="truncate text-xs">
                {[
                  row.recurring ? "Recurring" : null,
                  row.who,
                  row.where.target === "pod" ? "Optio pod" : "Machine",
                  row.where.detail,
                  row.then.replaceAll("-", " "),
                  row.ownerName,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </Link>
          ))
        )}
      </div>
    </Dialog>
  );
}
