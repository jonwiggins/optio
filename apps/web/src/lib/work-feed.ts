/**
 * The Work list's vocabulary on the web. The server builds the rows
 * (`GET /api/work`, see `hooks/use-work-feed.ts`); the types and view helpers
 * are shared with it through @optio/shared.
 */

import type { WorkRow } from "@optio/shared";

export {
  countWork,
  inView,
  shortDir,
  sortWork,
  type WorkRow,
  type WorkStatus,
  type WorkTrigger,
  type WorkView,
} from "@optio/shared";

/** The Sessions shortcut opens a session with a rail. Prefer the one that
 * has waited on you longest, then live sessions, then the latest recording. */
export function sessionScreenTarget(rows: WorkRow[]): WorkRow | null {
  const sessions = rows.filter((r) => r.source === "local-terminal" || r.source === "pod-session");
  const at = (r: WorkRow) => (r.lastActivity ? Date.parse(r.lastActivity) : 0);
  const oldestFirst = (a: WorkRow, b: WorkRow) => at(a) - at(b);
  const newestFirst = (a: WorkRow, b: WorkRow) => at(b) - at(a);
  return (
    sessions.filter((r) => r.status === "needs_you").sort(oldestFirst)[0] ??
    sessions
      .filter((r) => r.status === "running" || r.status === "waiting" || r.status === "queued")
      .sort(newestFirst)[0] ??
    [...sessions].sort(newestFirst)[0] ??
    null
  );
}

/** The list and the in-session switcher search the same work attributes. */
export function matchesWork(row: WorkRow, query: string) {
  const needle = query.trim().toLowerCase();
  return (
    !needle ||
    [
      row.name,
      row.where.detail,
      row.where.target === "pod" ? "Optio pod" : "Machine",
      row.who,
      row.then.replaceAll("-", " "),
      row.when,
      row.ownerName,
      row.recurring ? "Recurring" : null,
      row.statusLabel,
      row.note,
      row.prUrl,
      ...(row.links ?? []).flatMap((link) => [link.label, link.url]),
    ].some((value) => value?.toLowerCase().includes(needle))
  );
}
