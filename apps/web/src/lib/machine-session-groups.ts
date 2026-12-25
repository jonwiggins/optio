/** How "Continue a session" sorts a machine's sessions: by day, and by shared folder. */

import { formatRelativeTime } from "@/lib/utils";

const DAYS = ["Today", "Yesterday", "This week", "Earlier"] as const;
type SessionDay = (typeof DAYS)[number];

/** The heading a session falls under, by the viewer's own calendar (weeks start on Monday). */
export function sessionDay(at: string, now = new Date()): SessionDay {
  const time = new Date(at).getTime();
  const daysAgo = (days: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).getTime();
  if (time >= daysAgo(0)) return "Today";
  if (time >= daysAgo(1)) return "Yesterday";
  if (time >= daysAgo((now.getDay() + 6) % 7)) return "This week";
  return "Earlier";
}

/** Within its heading: how long ago for today, else the date, with the year when it isn't this one. */
export function sessionTime(at: string, now = new Date()): string {
  if (sessionDay(at, now) === "Today") return formatRelativeTime(at);
  const date = new Date(at);
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== now.getFullYear() && { year: "numeric" }),
  });
}

/** `sessions` under their headings, in order, without the empty ones. */
export function groupByDay<T extends { lastActivityAt: string }>(
  sessions: T[],
  now = new Date(),
): Array<{ day: SessionDay; sessions: T[] }> {
  return DAYS.map((day) => ({
    day,
    sessions: sessions.filter((s) => sessionDay(s.lastActivityAt, now) === day),
  })).filter((g) => g.sessions.length > 0);
}

const parts = (path: string) => path.split("/").filter(Boolean);

export const isInFolder = (dir: string, folder: string) =>
  dir === folder || dir.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

/** A short name for each shared folder: its last part, with more of the path where two share it. */
export function folderNames(folders: string[]): Map<string, string> {
  const name = (path: string, depth: number) => parts(path).slice(-depth).join("/") || "/";
  return new Map(
    folders.map((path) => {
      let depth = 1;
      while (
        depth < parts(path).length &&
        folders.some((other) => other !== path && name(other, depth) === name(path, depth))
      )
        depth++;
      return [path, name(path, depth)];
    }),
  );
}

/** Where a session ran, from its shared folder down: `optio/apps/web`. */
export function folderLabel(dir: string, names: Map<string, string>): string {
  const folder = [...names.keys()]
    .filter((path) => isInFolder(dir, path))
    .sort((a, b) => b.length - a.length)[0];
  if (!folder) return parts(dir).at(-1) ?? dir;
  const below = parts(dir.slice(folder.length)).join("/");
  const name = names.get(folder)!;
  return !below ? name : name === "/" ? `/${below}` : `${name}/${below}`;
}
