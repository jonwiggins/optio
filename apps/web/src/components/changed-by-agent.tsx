"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Bot } from "lucide-react";
import type { WorkStartedBy } from "@optio/shared";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";

/** The line about it on the Work list. */
export function StartedByLine({ by }: { by: WorkStartedBy }) {
  const name = (
    <Link href={by.href} className="relative z-10 hover:text-primary hover:underline">
      {by.name}
    </Link>
  );
  return (
    <p
      className={cn("mt-1 text-xs", by.changedUntil ? "text-warning" : "truncate text-text-muted")}
    >
      {by.changedUntil ? (
        <>Changed by {name}, limited with its team until you save it</>
      ) : (
        <>
          {by.role ? `${by.role}, started by ` : "Started by "}
          {name}
        </>
      )}
    </p>
  );
}

/**
 * The notice on the page of a person's own work that an agent changed by
 * itself (docs/agent-teams.md). `version` is anything that changes when the
 * page reloads its work, so saving it makes the notice go away.
 */
export function ChangedByAgentBanner({
  workId,
  version,
  className,
}: {
  workId: string;
  version: unknown;
  className?: string;
}) {
  const [by, setBy] = useState<WorkStartedBy | null>(null);
  useEffect(() => {
    let current = true;
    api
      .getWork(workId)
      .then(({ row }) => current && setBy(row.startedBy ?? null))
      // The page has its own way of saying the work can't be read.
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [workId, version]);
  if (!by?.changedUntil) return null;
  return (
    <div
      role="note"
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-xs text-text-muted",
        className,
      )}
    >
      <Bot className="w-3.5 h-3.5 shrink-0 text-warning" />
      <span className="min-w-0 flex-1 basis-64">
        <span className="font-medium text-text-heading">
          Changed by{" "}
          <Link href={by.href} className="hover:text-primary hover:underline">
            {by.name}
          </Link>
          , limited with its team until you save it.
        </span>{" "}
        If you don&apos;t, it goes back to how it was when that agent&apos;s team ends, by{" "}
        {new Date(by.changedUntil).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}{" "}
        at the latest.
      </span>
      <Link
        href={`/work/${workId}/edit`}
        className="rounded border border-border px-2 py-1 text-text-heading hover:bg-bg-hover"
      >
        Review and save
      </Link>
    </div>
  );
}
