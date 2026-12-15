import Link from "next/link";
import { Activity, CircleAlert, Clock3, Hourglass, Laptop, Server } from "lucide-react";
import { runtimeLabel } from "@/components/agent-choice-model";
import { WorkLinkBadges } from "@/components/local/work-links";
import { ManagedChip } from "@/components/ui/managed-chip";
import { OwnerChip } from "@/components/ui/owner-chip";
import { WorkAvatar, WorkRowMeta } from "@/components/work-row";
import { cn } from "@/lib/utils";
import type { WorkRow } from "@/lib/work-feed";
import { workHref } from "@/lib/work-href";

const COLUMNS = [
  {
    status: "needs_you",
    label: "Needs you",
    icon: CircleAlert,
    tone: "text-success",
    empty: "No input needed",
  },
  {
    status: "running",
    label: "Running",
    icon: Activity,
    tone: "text-info",
    empty: "Nothing running",
  },
  {
    status: "queued",
    label: "Queued",
    icon: Hourglass,
    tone: "text-warning",
    empty: "Queue is empty",
  },
  {
    status: "waiting",
    label: "Waiting",
    icon: Clock3,
    tone: "text-text-muted",
    empty: "Nothing waiting",
  },
] as const;

/** The Active list already owns filtering and polling. Keep the feed order
 * within each column and let refreshed statuses move cards between them. */
export function ActiveWorkBoard({ rows, viewerId }: { rows: WorkRow[]; viewerId: string | null }) {
  return (
    <div className="@container" role="group" aria-label="Active work board">
      <div className="grid gap-3 @min-[32rem]:grid-cols-2 @min-[60rem]:grid-cols-4">
        {COLUMNS.map(({ status, label, icon: Icon, tone, empty }) => {
          const cards = rows.filter((row) => row.status === status);
          return (
            <section
              key={status}
              aria-label={label}
              className="min-w-0 rounded-xl border border-border/70 bg-bg-subtle/70 p-2"
            >
              <h2 className="flex items-center gap-2 px-1.5 py-2 mb-1.5 text-sm font-medium text-text-heading">
                <Icon aria-hidden className={cn("size-4", tone)} />
                {label}
                <span className="ml-auto rounded-md bg-bg-hover px-1.5 py-0.5 text-[11px] tabular-nums text-text-muted">
                  {cards.length}
                </span>
              </h2>
              <div className="space-y-2">
                {cards.length === 0 && (
                  <p className="rounded-lg border border-dashed border-border py-5 text-center text-xs text-text-muted">
                    {empty}
                  </p>
                )}
                {cards.map((row) => (
                  <WorkCard key={row.key} row={row} viewerId={viewerId} />
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function WorkCard({ row, viewerId }: { row: WorkRow; viewerId: string | null }) {
  const machine = row.where.target === "machine";
  const WhereIcon = machine ? Laptop : Server;
  const place = row.where.detail ?? (machine ? "Machine" : "Optio pod");
  return (
    <article className="relative min-w-0 rounded-lg border border-border bg-bg-card p-3 transition-colors hover:border-border-strong hover:bg-bg-card-hover">
      <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
        <WorkAvatar row={row} className="size-5" />
        <span className="truncate">
          {row.who === "terminal" ? "Terminal" : runtimeLabel(row.who)}
        </span>
        <OwnerChip row={row} viewerId={viewerId} className="max-w-full overflow-hidden" />
        <ManagedChip managedBy={row.managedBy} />
      </div>
      <Link
        href={workHref(row.href)}
        className="mt-3 block text-sm font-medium text-text-heading [overflow-wrap:anywhere] after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-primary"
      >
        {row.name}
      </Link>
      {row.note && (
        <p
          title={row.note}
          className="mt-1 line-clamp-2 text-xs text-text-muted [overflow-wrap:anywhere]"
        >
          {row.note}
        </p>
      )}
      <div className="mt-2 flex min-w-0 items-center gap-1.5 text-xs text-text-muted" title={place}>
        <WhereIcon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate font-mono">{place}</span>
      </div>
      <WorkLinkBadges
        sessionId={row.id}
        links={row.links ?? []}
        size="xs"
        max={2}
        className="relative z-10 mt-2"
      />
      <WorkRowMeta row={row} className="mt-3 flex-wrap border-t border-border/70 pt-2" />
    </article>
  );
}
