import type { WorkRow } from "@/lib/work-feed";
import { workHref } from "@/lib/work-href";

// Only execution pages take over the sidebar. A recurring definition, the
// New work form and the PR inbox still use the main app navigation.
export function railSessionId(pathname: string): string | null {
  return (
    /^\/(?:work|local|reviews|agents|jobs\/[0-9a-f-]{36}\/runs)\/([0-9a-f-]{36})$/i.exec(
      pathname,
    )?.[1] ?? null
  );
}

const kinds = {
  "pod-session": "Session",
  "repo-task": "Task",
  "persistent-agent": "Agent",
  standalone: "Job",
  review: "PR review",
};

type RailWork = Pick<
  WorkRow,
  | "id"
  | "name"
  | "href"
  | "where"
  | "who"
  | "origin"
  | "links"
  | "status"
  | "statusLabel"
  | "lastActivity"
  | "orderAt"
  | "ownerName"
  | "prUrl"
> & { source: keyof typeof kinds };

function workEntry(work: RailWork) {
  const { status } = work;
  const pod = work.where.target === "pod";
  return {
    id: work.id,
    work,
    href: workHref(work.href),
    title: work.name,
    kindLabel: kinds[work.source],
    location: pod ? "Optio pod" : (work.where.hostName ?? "Machine"),
    dir: work.where.dir ?? work.where.detail ?? work.who,
    state:
      status === "done"
        ? "exited"
        : status === "failed"
          ? "error"
          : status === "queued"
            ? "pending"
            : "running",
    exitCode: status === "done" ? 0 : null,
    attentionState:
      status === "needs_you" ? "needs_you" : status === "running" ? "working" : "idle",
    lastActivityAt: work.lastActivity,
    lastInteractedAt: work.orderAt ?? work.lastActivity,
    links: work.links ?? [],
  };
}

export function reviewEntry(review: {
  id: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  prUrl: string;
  state: string;
  updatedAt: string;
}) {
  return workEntry({
    id: review.id,
    source: "review",
    name: `Review PR #${review.prNumber}`,
    where: { target: "pod", detail: `${review.repoOwner}/${review.repoName}` },
    href: `/reviews/${review.id}`,
    who: "terminal",
    status: ["submitted", "cancelled"].includes(review.state)
      ? "done"
      : review.state === "failed"
        ? "failed"
        : ["ready", "stale"].includes(review.state)
          ? "needs_you"
          : "running",
    statusLabel: review.state,
    lastActivity: review.updatedAt,
    prUrl: review.prUrl,
  });
}

export function sessionEntries(rows: WorkRow[]) {
  return rows.flatMap((row) => {
    if (row.recurring) return [];
    switch (row.source) {
      case "pod-session":
      case "standalone":
      case "repo-task":
      case "persistent-agent":
        return [workEntry({ ...row, source: row.source })];
      default:
        return [];
    }
  });
}

// A linked terminal is the attempt of a task/job. Preserve the per-attempt
// controls and exact URL, without displaying its Work feed projection twice.
export function mergeRailEntries(local: any[], entries: ReturnType<typeof workEntry>[]) {
  const linked = new Set(local.flatMap((t) => [t.taskId, t.workflowRunId].filter(Boolean)));
  const jobs = new Map(
    entries
      .filter((entry) => entry.work.source === "standalone")
      .map((entry) => [entry.id, entry.href]),
  );
  return [
    ...local.map((t) => {
      const job = jobs.get(t.workflowRunId);
      return job ? { ...t, href: `${job}?session=${encodeURIComponent(t.id)}` } : t;
    }),
    ...entries.filter((entry) => !linked.has(entry.id)),
  ];
}
