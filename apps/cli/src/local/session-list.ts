import { constants, realpathSync } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  CLAIM_SESSION_ID_RE,
  type LocalClaimAgent,
  type LocalMachineSession,
  type LocalMachineSessionPage,
  type LocalMachineSessionQuery,
} from "@optio/shared";
import { codexHomeDir, findCodexRollout } from "./codex-sessions.js";
import { codexSessionMeta, codexThreadIdFromPath } from "./codex-transcript.js";
import {
  MAX_LINE,
  SessionHistory,
  allowlistedSpelling,
  listProcesses,
  liveState,
  openersOfAll,
  type ProcessInfo,
} from "./session-lookup.js";
import { claudeConfigDir } from "./transcript-backfill.js";

/**
 * The Claude Code and Codex sessions on this machine, newest first, for
 * "Continue a session" in Optio (`session-list`). Read-only, from the agents'
 * own files (see session-lookup.ts for where they are); resuming one goes
 * through the claim, which checks everything again.
 *
 * What may leave the machine: a session whose every recorded directory is
 * inside a shared folder. Of the others, only how many there are. A title
 * is the agent CLI's own record, never prompt text, and only when the
 * machine sends titles.
 *
 * A session nobody has checked to be shared must not show from outside in
 * any other way either. So every session is checked before it is compared
 * with a search, the cursor names only a session that was returned, and a
 * page that ran out of time says no more than that.
 *
 * What it costs: discovery stats every transcript; the head and tail of each
 * are read once per change. A directory can be recorded anywhere in a
 * transcript and the claim refuses one with any line it can't read, so one
 * that may be listed is also read whole, by the claim's own rules
 * (`SessionHistory`), once: appended bytes are all that is read again. A
 * listing stops after `VERIFY_BUDGET_MS`; the next one goes on from what
 * this one learned.
 */

/** How much of each end of a transcript is read for its title, folder and branch. */
const EDGE_BYTES = 64 * 1024;
/** The longest first line read whole (a Codex `session_meta` carries its instructions). */
const FIRST_LINE_MAX = 4 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const INDEX_MAX = 4 * 1024 * 1024;
/** How many sessions' ends one listing reads (scripted runs left out don't count). */
const READ_AHEAD = 1000;
const PARALLEL = 16;
const VERIFY_BUDGET_MS = 5000;
const MAX_WAITING = 4;
const PAGE_DEFAULT = 25;
const PAGE_MAX = 50;
const TITLE_MAX = 200;
const BRANCH_MAX = 120;
const DIR_MAX = 1000;
const SEARCH_MAX = 200;
const CURSOR_RE = /^(\d{1,16}):([0-9a-f-]{36})$/;
/** The cursor of a first page that returned nothing yet: before every session. */
const START = `${Number.MAX_SAFE_INTEGER}:ffffffff-ffff-ffff-ffff-ffffffffffff`;

export interface ListOptions extends LocalMachineSessionQuery {
  /** The daemon's allowlist. */
  allowedDirs: string[];
  /** Send the agents' titles (and search them). */
  titles: boolean;
  /** False for a session that belongs to another pairing: as if it weren't there. */
  available?: (sessionId: string) => boolean;
  /** Stop early: nobody waits for the answer any more. */
  active?: () => boolean;
  claudeDir?: string;
  codexHome?: string;
  now?: number;
  verifyBudgetMs?: number;
  /** Injected by tests, as for the lookup. */
  listProcesses?: () => Promise<ProcessInfo[]>;
  openersOfAll?: (paths: string[]) => Promise<Map<string, number[]>>;
  isAlive?: (pid: number) => boolean;
}

interface Found {
  agent: LocalClaimAgent;
  sessionId: string;
  path: string;
  size: number;
  mtimeMs: number;
  ino: number;
}

/** What the two ends of a transcript say. */
interface Edges {
  /** A Codex subagent's thread. */
  skip: boolean;
  scripted: boolean;
  title: string | null;
  branch: string | null;
  dirs: Set<string>;
}

/** The reading of a whole transcript by the claim's rules, resumable at `offset`. */
interface Scan {
  history: SessionHistory;
  offset: number;
  /** The bytes before `offset`: the file was only appended to while they match. */
  mark: Buffer;
  refused: boolean;
}

interface Entry extends Found {
  edges: Edges;
  scan: Scan | null;
  /** What reading all of it said, for the file as it is now; null before that. */
  checked: "ok" | "refused" | null;
}

/** `unverified`: a claim would refuse it, for a line it can't read or another session's. */
type Place = "shared" | "hidden" | "missing" | "unverified" | "unknown";

/** Control characters, and the marks that reorder or hide text. */
const UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** `text` for a terminal or a table: no control or direction characters. */
export const printable = (text: string) => text.replace(UNSAFE_RE, " ");

function clean(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value
    .slice(0, max * 8)
    .replace(UNSAFE_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...text].slice(0, max).join("") || null;
}

/** A regular file of this user's, not a symlink; the caller closes it. */
async function openOwn(path: string): Promise<{ file: FileHandle; size: number; ino: number }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!own(st)) throw new Error("Not a file of this user's");
    return { file, size: st.size, ino: st.ino };
  } catch (err) {
    await file.close();
    throw err;
  }
}

function own(st: { isFile(): boolean; uid: number }): boolean {
  const uid = process.getuid?.();
  return st.isFile() && (uid === undefined || st.uid === uid);
}

async function readAt(file: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await file.read(buf, read, length - read, offset + read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  return buf.subarray(0, read);
}

async function inBatches<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += PARALLEL)
    out.push(...(await Promise.all(items.slice(i, i + PARALLEL).map(run))));
  return out;
}

/** Real subdirectories only: a symlinked one could lead anywhere. */
async function subdirs(dir: string, name = /./): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && name.test(e.name)).map((e) => join(dir, e.name));
}

async function jsonlFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
    .map((e) => join(dir, e.name));
}

/** Every session's transcript, newest first. */
async function discover(opts: ListOptions): Promise<Found[]> {
  let files: Array<Pick<Found, "agent" | "sessionId" | "path">> = [];
  if (opts.agent !== "codex") {
    const seen = new Set<string>();
    for (const project of await subdirs(join(opts.claudeDir ?? claudeConfigDir(), "projects"))) {
      for (const path of await jsonlFiles(project)) {
        const sessionId = path.slice(project.length + 1, -".jsonl".length).toLowerCase();
        // The first folder that has an id is the one a claim reads.
        if (!CLAIM_SESSION_ID_RE.test(sessionId) || seen.has(sessionId)) continue;
        seen.add(sessionId);
        files.push({ agent: "claude-code", sessionId, path });
      }
    }
  }
  if (opts.agent !== "claude-code") {
    for (const year of await subdirs(join(opts.codexHome ?? codexHomeDir(), "sessions"), /^\d{4}$/))
      for (const month of await subdirs(year, /^\d{2}$/))
        for (const day of await subdirs(month, /^\d{2}$/))
          for (const path of await jsonlFiles(day)) {
            const sessionId = codexThreadIdFromPath(path)?.toLowerCase();
            if (sessionId && CLAIM_SESSION_ID_RE.test(sessionId))
              files.push({ agent: "codex", sessionId, path });
          }
    // A thread can have several rollouts: the one a claim reads stands for it.
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const { sessionId } of files) (seen.has(sessionId) ? twice : seen).add(sessionId);
    for (const id of twice) {
      const path = findCodexRollout(id, opts.codexHome ?? codexHomeDir());
      files = files.filter((f) => f.agent !== "codex" || f.sessionId !== id || f.path === path);
    }
  }
  const found = await inBatches(files, async (f): Promise<Found | null> => {
    const st = await lstat(f.path).catch(() => null);
    return st && own(st)
      ? { ...f, size: st.size, mtimeMs: Math.floor(st.mtimeMs), ino: st.ino }
      : null;
  });
  return found.filter((f) => f !== null).sort(newestFirst);
}

type Position = Pick<Found, "mtimeMs" | "sessionId">;

function newestFirst(a: Position, b: Position): number {
  return (
    b.mtimeMs - a.mtimeMs || (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0)
  );
}

function parse(line: string): Record<string, any> | null {
  try {
    const data = JSON.parse(line);
    return data && typeof data === "object" ? data : null;
  } catch {
    return null; // cut off by the edge, or not a record
  }
}

const noEdges = (): Edges => ({
  skip: false,
  scripted: false,
  title: null,
  branch: null,
  dirs: new Set(),
});

/** Reads the two ends of a transcript for what the list shows. */
async function readEdges(found: Found): Promise<Edges> {
  const edges = noEdges();
  const { file, size } = await openOwn(found.path);
  try {
    let head = await readAt(file, 0, Math.min(size, EDGE_BYTES));
    if (found.agent === "codex" && head.indexOf(10) < 0 && size > head.length)
      head = await readAt(file, 0, Math.min(size, FIRST_LINE_MAX));
    const from = Math.max(head.length, size - EDGE_BYTES);
    const tail = await readAt(file, from, size - from);
    const lines =
      `${head.toString("utf8")}${from > head.length ? "\n" : ""}${tail.toString("utf8")}`
        .split("\n")
        .filter((l) => l.trim());
    if (found.agent === "codex") codexEdges(edges, lines);
    else claudeEdges(edges, lines);
  } finally {
    await file.close();
  }
  return edges;
}

function recordDir(edges: Edges, dir: unknown): void {
  // Any other makes a claim refuse the session, and could mean any folder.
  if (typeof dir === "string" && dir.startsWith("/")) edges.dirs.add(dir);
}

function claudeEdges(edges: Edges, lines: string[]): void {
  let custom: string | null = null;
  let generated: string | null = null;
  let summary: string | null = null;
  let interactive = false;
  let sdk = false;
  for (const line of lines) {
    const d = parse(line);
    if (!d) continue;
    recordDir(edges, d.cwd);
    if (typeof d.gitBranch === "string") edges.branch = clean(d.gitBranch, BRANCH_MAX);
    if (typeof d.entrypoint === "string") {
      // `sdk-cli` is `claude -p`; one picked up by hand later is not scripted.
      if (d.entrypoint.startsWith("sdk-")) sdk = true;
      else interactive = true;
    }
    if (d.type === "custom-title") custom = clean(d.customTitle, TITLE_MAX);
    else if (d.type === "ai-title") generated = clean(d.aiTitle, TITLE_MAX) ?? generated;
    else if (d.type === "summary") summary = clean(d.summary, TITLE_MAX) ?? summary;
  }
  edges.title = custom ?? generated ?? summary;
  edges.scripted = sdk && !interactive;
  if (edges.branch === "HEAD") edges.branch = null; // detached
}

function codexEdges(edges: Edges, lines: string[]): void {
  const first = lines[0] ?? "";
  const meta = codexSessionMeta(first);
  if (!meta) return;
  if (meta.subagent) {
    edges.skip = true;
    return;
  }
  const payload = parse(first)?.payload;
  edges.scripted = payload.source === "exec";
  edges.branch = clean(payload.git?.branch, BRANCH_MAX);
  recordDir(edges, meta.cwd);
  for (const line of lines.slice(1)) {
    if (!line.includes('"turn_context"')) continue;
    const d = parse(line);
    if (d?.type === "turn_context") recordDir(edges, d.payload?.cwd);
  }
}

/**
 * Reads the rest of a transcript by the claim's rules. "later" when the time
 * ran out (what was read is kept); "refused" when a claim would find it
 * isn't a readable transcript of this session.
 */
async function verify(entry: Entry, stop: () => boolean): Promise<"ok" | "refused" | "later"> {
  const { file, size, ino } = await openOwn(entry.path);
  try {
    let scan = entry.scan;
    if (scan) {
      const mark = await readAt(file, scan.offset - scan.mark.length, scan.mark.length);
      if (ino !== entry.ino || size < scan.offset || !mark.equals(scan.mark)) scan = null;
    }
    scan ??= {
      history: new SessionHistory(entry.agent, entry.sessionId),
      offset: 0,
      mark: Buffer.alloc(0),
      refused: false,
    };
    entry.scan = scan;
    const { history } = scan;
    const refuses = (lines: Buffer): boolean => {
      try {
        return lines
          .toString("utf8")
          .split("\n")
          .some((line) => history.scan(line));
      } catch {
        return true; // not JSON
      }
    };
    let carry: Buffer = Buffer.alloc(0);
    while (!scan.refused) {
      if (stop()) return "later";
      const chunk = await readAt(file, scan.offset + carry.length, CHUNK);
      if (!chunk.length) {
        // A last line without its newline: read again if the file grows.
        if (refuses(carry)) return "refused";
        break;
      }
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const end = data.lastIndexOf(10) + 1;
      if (end) {
        const lines = data.subarray(0, end);
        scan.refused = refuses(lines);
        scan.offset += end;
        scan.mark = Buffer.from(lines.subarray(-256));
      }
      carry = data.subarray(end);
      if (carry.length > MAX_LINE && carry.toString("utf8").length > MAX_LINE) scan.refused = true;
    }
    return scan.refused || !history.verified ? "refused" : "ok";
  } finally {
    await file.close();
  }
}

/** Codex's own names for its threads. */
async function readThreadNames(path: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    const { file, size } = await openOwn(path);
    try {
      const from = Math.max(0, size - INDEX_MAX);
      for (const line of (await readAt(file, from, size - from)).toString("utf8").split("\n")) {
        const d = line.trim() ? parse(line) : null;
        const name = clean(d?.thread_name, TITLE_MAX);
        if (typeof d?.id === "string" && name) names.set(d.id.toLowerCase(), name);
      }
    } finally {
      await file.close();
    }
  } catch {
    // none yet
  }
  return names;
}

const AGENT_WORDS: Record<LocalClaimAgent, string> = {
  "claude-code": "claude code claude-code",
  codex: "codex",
};

/**
 * Lists the machine's sessions, one listing at a time, remembering what it
 * read between them.
 */
export class SessionLister {
  private entries = new Map<string, Entry>();
  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  list(opts: ListOptions): Promise<LocalMachineSessionPage> {
    if (this.waiting >= MAX_WAITING)
      return Promise.reject(new Error("This machine is already listing its sessions"));
    this.waiting++;
    const run = this.queue.then(() => this.run(opts)).finally(() => this.waiting--);
    this.queue = run.catch(() => {});
    return run;
  }

  private async run(opts: ListOptions): Promise<LocalMachineSessionPage> {
    const active = opts.active ?? (() => true);
    if (!active()) throw new Error("Cancelled");
    const words = (opts.search ?? "")
      .slice(0, SEARCH_MAX)
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    // Asked for by its id: that one alone, however old, scripted or not.
    const id = words.length === 1 && CLAIM_SESSION_ID_RE.test(words[0]) ? words[0] : null;
    const started = Date.now();
    const budget = opts.verifyBudgetMs ?? VERIFY_BUDGET_MS;
    const { entries, complete } = await this.load(opts, id, started + budget / 2);
    if (!active()) throw new Error("Cancelled");
    const names =
      opts.titles && opts.agent !== "claude-code"
        ? await readThreadNames(join(opts.codexHome ?? codexHomeDir(), "session_index.jsonl"))
        : new Map<string, string>();
    const titleOf = (e: Entry) =>
      !opts.titles ? null : e.agent === "codex" ? (names.get(e.sessionId) ?? null) : e.edges.title;

    const spelled = new Map<string, string | Exclude<Place, "shared" | "unknown">>();
    const spell = (dir: string) => {
      let to = spelled.get(dir);
      if (to === undefined) {
        try {
          to = allowlistedSpelling(realpathSync(dir), opts.allowedDirs) ?? "hidden";
        } catch {
          to = "missing";
        }
        spelled.set(dir, to);
      }
      return to;
    };
    const place = (e: Entry): Place => {
      const places = [...e.edges.dirs, ...(e.scan?.history.directories ?? [])].map(spell);
      if (places.includes("hidden")) return "hidden";
      if (places.includes("missing")) return "missing";
      if (e.checked === "refused") return "unverified";
      if (e.checked !== "ok") return "unknown";
      // A path that can't be shown as it is isn't shown at all.
      const dir = spell(e.scan!.history.cwd);
      return dir.length > DIR_MAX || printable(dir) !== dir ? "unverified" : "shared";
    };

    const start = CURSOR_RE.exec(opts.cursor ?? "");
    const from: Position | null = start && { mtimeMs: Number(start[1]), sessionId: start[2] };
    const limit = Math.min(PAGE_MAX, Math.max(1, Math.floor(opts.limit ?? PAGE_DEFAULT)));
    const matches = (e: Entry) => {
      if (!words.length) return true;
      const text = [
        titleOf(e),
        e.scan?.history.cwd,
        e.edges.branch,
        AGENT_WORDS[e.agent],
        e.sessionId,
      ]
        .join("\n")
        .toLowerCase();
      return words.every((w) => text.includes(w));
    };

    const stop = () => Date.now() > started + budget || !active();
    const page: Entry[] = [];
    let more = !complete;
    for (const e of entries) {
      if (from && newestFirst(from, e) >= 0) continue;
      if (place(e) === "unknown") {
        const result = await verify(e, stop).catch(() => "refused" as const);
        if (result === "later") {
          more = true;
          break;
        }
        e.checked = result;
      }
      // Only now: what a search does with a session must not depend on one that isn't shared.
      if (place(e) !== "shared" || !matches(e)) continue;
      if (page.length === limit) {
        more = true;
        break;
      }
      page.push(e);
    }
    if (!active()) throw new Error("Cancelled");

    const last = page.at(-1);
    const resume = last ? `${last.mtimeMs}:${last.sessionId}` : from ? opts.cursor! : START;
    const counts = { hidden: 0, missing: 0, unverified: 0, shared: 0, unknown: 0 };
    for (const e of entries) counts[place(e)]++;
    const processes = memo(opts.listProcesses ?? listProcesses);
    const openers = memo(() =>
      (opts.openersOfAll ?? openersOfAll)(
        page.filter((e) => e.agent === "codex").map((e) => realpathSync(e.path)),
      ),
    );
    const sessions = await Promise.all(
      page.map(async (e): Promise<LocalMachineSession> => {
        const dir = spell(e.scan!.history.cwd);
        const live = await liveState(e.agent, e.sessionId, e.path, e.mtimeMs, {
          claudeDir: opts.claudeDir,
          now: opts.now,
          isAlive: opts.isAlive,
          listProcesses: processes,
          openersOf: async (path) =>
            ((await openers()).get(realpathSync(path)) ?? []).map((pid) => ({
              pid,
              args: "codex",
            })),
        });
        const title = titleOf(e);
        return {
          agent: e.agent,
          sessionId: e.sessionId,
          dir,
          ...(e.edges.branch ? { branch: e.edges.branch } : {}),
          ...(title ? { title } : {}),
          lastActivityAt: new Date(e.mtimeMs).toISOString(),
          open: live?.open ?? false,
          ...(live ? { live: live.reason } : {}),
          ...(live?.unknown ? { openUnknown: true } : {}),
          ...(e.edges.scripted ? { scripted: true } : {}),
        };
      }),
    );
    return {
      sessions,
      // An id was looked for and is here or isn't; to say "not checked yet" would say it exists.
      nextCursor: more && !id ? resume : null,
      // Nor do counts say anything about the one session asked for.
      hiddenCount: id ? null : counts.hidden,
      missingCount: id ? null : counts.missing,
      unverifiedCount: id ? null : counts.unverified,
      titlesHidden: !opts.titles,
    };
  }

  /**
   * The sessions to list or count, newest first, with what their ends say,
   * reading only what changed; `complete` is false when there are more that
   * weren't read this time.
   */
  private async load(
    opts: ListOptions,
    id: string | null,
    deadline: number,
  ): Promise<{ entries: Entry[]; complete: boolean }> {
    const found = await discover(opts);
    const paths = new Set(found.map((f) => f.path));
    for (const [path, e] of this.entries)
      if ((!opts.agent || e.agent === opts.agent) && !paths.has(path)) this.entries.delete(path);
    const files = found.filter(
      (f) => (!id || f.sessionId === id) && (opts.available?.(f.sessionId) ?? true),
    );
    const known = (f: Found) => {
      const e = this.entries.get(f.path);
      return e && e.size === f.size && e.mtimeMs === f.mtimeMs && e.ino === f.ino ? e : null;
    };
    const entries: Entry[] = [];
    let read = 0;
    for (let i = 0; i < files.length; i += PARALLEL) {
      const batch = files.slice(i, i + PARALLEL);
      const fresh = new Set(batch.filter((f) => !known(f)));
      if (fresh.size && (read >= READ_AHEAD || Date.now() > deadline))
        return { entries, complete: false };
      const loaded = await Promise.all(
        batch.map(async (f): Promise<Entry> => {
          const cached = known(f);
          if (cached) return cached;
          const scan = this.entries.get(f.path)?.scan ?? null;
          try {
            return { ...f, edges: await readEdges(f), scan, checked: null };
          } catch {
            return { ...f, edges: noEdges(), scan: null, checked: "refused" };
          }
        }),
      );
      batch.forEach((f, n) => {
        const e = loaded[n];
        this.entries.set(e.path, e);
        if (e.edges.skip || (e.edges.scripted && !opts.includeScripted && !id)) return;
        if (fresh.has(f)) read++;
        entries.push(e);
      });
    }
    return { entries, complete: true };
  }
}

function memo<T>(run: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => (result ??= run());
}

/** The machine's one lister, shared by its pairings. */
export const machineSessions = new SessionLister();
