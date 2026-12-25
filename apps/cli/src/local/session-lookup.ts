import { execFile } from "node:child_process";
import {
  createReadStream,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { basename, join, sep } from "node:path";
import {
  CLAIM_SESSION_ID_RE,
  type LocalClaimAgent,
  type LocalClaimableSession,
  type LocalSessionLookupError,
} from "@optio/shared";
import { codexHomeDir, findCodexRollout } from "./codex-sessions.js";
import { codexSessionMeta } from "./codex-transcript.js";
import { claudeConfigDir, findClaudeTranscript } from "./transcript-backfill.js";

/**
 * Claiming a session started outside Optio: the daemon's half. The person
 * pastes a resume key into Optio; the server asks this machine
 * (`session-lookup`) whether it has that session. The answer comes from the
 * agent CLIs' own files, read-only:
 *
 * - Claude Code keeps each session at
 *   `<config dir>/projects/<slug of the cwd>/<session id>.jsonl` and, while a
 *   `claude` process runs, `<config dir>/sessions/<pid>.json` naming its
 *   session id.
 * - Codex keeps each thread at
 *   `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`, its
 *   first line (`session_meta`) naming the cwd.
 *
 * Both CLIs find a session by id from any directory (`claude --resume <id>`,
 * `codex resume <id>`), but the conversation belongs to the directory it ran
 * in: Claude Code works in whatever directory it is started from, so the
 * claimed terminal is opened in the transcript's own `cwd` — and only when
 * that is inside one of the dirs this machine shares with Optio.
 *
 * Nothing here starts anything; the server spawns `claude --resume <id>` /
 * `codex resume <id>` as an ordinary agent terminal once the answer is in.
 */

/** A process on the machine: its pid and full command line. */
export interface ProcessInfo {
  pid: number;
  args: string;
}

/** What checking whether a session is open needs. */
export interface LiveCheckOptions {
  claudeDir?: string;
  now?: number;
  /** Every process on the machine (`ps`). Injected by tests. */
  listProcesses?: () => Promise<ProcessInfo[]>;
  /** The processes holding `path` open (`lsof`). Injected by tests. */
  openersOf?: (path: string) => Promise<ProcessInfo[]>;
  /** Whether `pid` is alive. Injected by tests. */
  isAlive?: (pid: number) => boolean;
  /** This daemon itself is never another terminal. */
  selfPid?: number;
}

export interface LiveState {
  open: boolean;
  reason: string;
  /** The check itself failed, so whether it is open isn't known. */
  unknown?: true;
}

export interface LookupOptions extends LiveCheckOptions {
  sessionId: string;
  /** Search only this agent's transcripts. */
  agent?: LocalClaimAgent;
  /** The daemon's allowlist. */
  allowedDirs: string[];
  codexHome?: string;
}

export type LookupResult =
  | { session: LocalClaimableSession; path: string; error?: undefined; code?: undefined }
  | {
      session?: LocalClaimableSession;
      error: string;
      code: LocalSessionLookupError;
    };

/** A session that was found, with what the daemon keeps to itself, like `path`. */
export type FoundSession = Extract<LookupResult, { path: string }> & {
  /** The file as it was checked. */
  stat: Stats;
  /** Every working directory it recorded, all of them shared. */
  directories: string[];
};

/** A transcript written to more recently than this looks open somewhere. */
const RECENT_WRITE_MS = 60_000;
const COMMAND_TIMEOUT_MS = 3000;

export async function lookupSession(
  opts: LookupOptions,
): Promise<FoundSession | Exclude<LookupResult, { path: string }>> {
  const sessionId = opts.sessionId.trim().toLowerCase();
  if (!CLAIM_SESSION_ID_RE.test(sessionId)) {
    return { error: "Not a session id", code: "not_found" };
  }
  const agents: LocalClaimAgent[] = opts.agent ? [opts.agent] : ["claude-code", "codex"];
  let found: { agent: LocalClaimAgent; path: string } | null = null;
  for (const agent of agents) {
    const path =
      agent === "codex"
        ? findCodexRollout(sessionId, opts.codexHome ?? codexHomeDir())
        : findClaudeTranscript(sessionId, opts.claudeDir ?? claudeConfigDir());
    if (path && ownRegularFile(path)) {
      found = { agent, path };
      break;
    }
  }
  const who = opts.agent ? AGENT_NAME[opts.agent] : "Claude Code or Codex";
  if (!found) {
    return {
      error: `No ${who} session ${sessionId} on this machine`,
      code: "not_found",
    };
  }
  const { agent, path } = found;
  const stat = lstatSync(path);
  const history = await sessionHistory(agent, path, sessionId);
  if ("error" in history) return { code: "not_found", error: history.error };
  const { cwd, directories } = history;
  let dir: string | null = null;
  for (const recorded of directories) {
    // Only the location needed to resolve the refusal may leave the daemon.
    const location = { agent, sessionId, cwd: recorded };
    let resolved: string;
    try {
      resolved = realpathSync(recorded);
    } catch {
      return {
        session: location,
        error: `The session ran in ${recorded}, which no longer exists on this machine`,
        code: "dir_missing",
      };
    }
    const allowed = allowlistedSpelling(resolved, opts.allowedDirs);
    if (!allowed) {
      return {
        session: location,
        error: `The session ran in ${recorded}, which this machine doesn't share with Optio`,
        code: "outside_allowlist",
      };
    }
    if (recorded === cwd) dir = allowed;
  }
  if (!dir) return { code: "not_found", error: "No working directory in this session" };
  const session: LocalClaimableSession = {
    agent,
    sessionId,
    cwd,
    dir,
    lastActivityAt: stat.mtime.toISOString(),
  };
  const live = (await liveState(agent, sessionId, path, stat.mtimeMs, opts))?.reason;
  const after = lstatSync(path);
  if (
    stat.dev !== after.dev ||
    stat.ino !== after.ino ||
    stat.ctimeMs !== after.ctimeMs ||
    stat.size !== after.size
  ) {
    session.live = "the transcript changed during lookup";
  } else if (live) {
    session.live = live;
  }
  return { session, path, stat, directories: [...directories] };
}

// A CLI may resume in a different directory. Check the whole history before
// streaming any turns. Read in chunks, bounding each line
// so a malformed file can't consume the daemon's memory.
async function sessionHistory(
  agent: LocalClaimAgent,
  path: string,
  sessionId: string,
): Promise<{ cwd: string; directories: Set<string> } | { error: string }> {
  const history = new SessionHistory(agent, sessionId);
  try {
    const input = createReadStream(path, { encoding: "utf8", flags: "r" });
    let carry = "";
    for await (const chunk of input) {
      const lines = (carry + chunk).split("\n");
      carry = lines.pop()!;
      if (carry.length > MAX_LINE) return UNVERIFIED;
      for (const line of lines) {
        const error = history.scan(line);
        if (error) return error;
      }
    }
    const error = history.scan(carry);
    if (error) return error;
  } catch {
    return UNVERIFIED;
  }
  return history.verified ? history : UNVERIFIED;
}

/** The longest transcript line read; a longer one leaves the session unverified. */
export const MAX_LINE = 16 * 1024 * 1024;
const UNVERIFIED = { error: "Could not verify the session's identity and working directory" };

/**
 * The identity and every working directory a transcript records, fed its
 * lines in order. The claim's check and the session list (session-list.ts)
 * read a transcript by these same rules.
 */
export class SessionHistory {
  readonly directories = new Set<string>();
  /** The latest directory. */
  cwd = "";
  private identified = false;

  constructor(
    private readonly agent: LocalClaimAgent,
    private readonly sessionId: string,
  ) {}

  get verified(): boolean {
    return this.identified && !!this.cwd;
  }

  /** Throws on a line that isn't JSON; an answer means the session is refused. */
  scan(line: string): { error: string } | undefined {
    const { agent, sessionId } = this;
    if (line.length > MAX_LINE) return UNVERIFIED;
    if (!line.trim()) return undefined;
    const data = JSON.parse(line);
    let dir: unknown;
    if (agent === "codex") {
      if (!this.identified || data.type === "session_meta") {
        const meta = codexSessionMeta(line);
        if (!meta || meta.id.toLowerCase() !== sessionId || !meta.cwd) return UNVERIFIED;
        if (meta.subagent)
          return { error: "That is a Codex subagent's thread — claim the session that started it" };
        this.identified = true;
        dir = meta.cwd;
      } else if (data.type === "turn_context") {
        dir = data.payload?.cwd;
      }
    } else {
      if (data.sessionId !== undefined) {
        if (typeof data.sessionId !== "string" || data.sessionId.toLowerCase() !== sessionId)
          return UNVERIFIED;
        this.identified = true;
      }
      dir = data.cwd;
    }
    if (dir !== undefined) {
      if (typeof dir !== "string" || !dir.startsWith("/")) return UNVERIFIED;
      this.directories.add(dir);
      this.cwd = dir;
    }
    return undefined;
  }
}

const AGENT_NAME: Record<LocalClaimAgent, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
};

/**
 * Only a plain file this user owns — not a symlink someone planted in the
 * agent's folder pointing at another file.
 */
function ownRegularFile(path: string): boolean {
  try {
    const st = lstatSync(path);
    if (!st.isFile()) return false;
    const uid = process.getuid?.();
    return uid === undefined || st.uid === uid;
  } catch {
    return false;
  }
}

/**
 * `resolved` (a real path) under one of the allowlisted dirs, spelled from
 * that dir — the server checks the spawn dir against the allowlist as
 * written, so `/tmp/x` stays `/tmp/x` though its real path is
 * `/private/tmp/x`. Null when it is under none of them.
 */
export function allowlistedSpelling(resolved: string, allowedDirs: string[]): string | null {
  for (const allowed of allowedDirs) {
    let real: string;
    try {
      real = realpathSync(allowed);
    } catch {
      continue;
    }
    const root = allowed.length > 1 && allowed.endsWith("/") ? allowed.slice(0, -1) : allowed;
    if (resolved === real) return root;
    if (resolved.startsWith(real.endsWith(sep) ? real : real + sep)) {
      const rest = resolved.slice(real.length).replace(/^\/+/, "");
      return `${root}/${rest}`;
    }
  }
  return null;
}

/**
 * Why the session looks open in another terminal right now, or null;
 * `open` when a process on the machine was found holding it.
 * A failed process check also blocks the claim. Signals include:
 *
 * - Claude Code registers every running `claude` in
 *   `<config dir>/sessions/<pid>.json` with the session it is in.
 * - A process whose command line names the session (`claude --resume <id>`,
 *   `codex resume <id>`).
 * - A Codex process holding the rollout open. A shared app-server may
 *   represent an idle client, so treat that as busy too.
 * - The transcript was written in the last minute.
 */
export async function liveState(
  agent: LocalClaimAgent,
  sessionId: string,
  path: string,
  mtimeMs: number,
  opts: LiveCheckOptions,
): Promise<LiveState | null> {
  return checkLive(agent, sessionId, path, mtimeMs, opts).catch(() => ({
    open: false,
    reason: "could not verify that this session has closed",
    unknown: true,
  }));
}

async function checkLive(
  agent: LocalClaimAgent,
  sessionId: string,
  path: string,
  mtimeMs: number,
  opts: LiveCheckOptions,
): Promise<LiveState | null> {
  const held = (reason: string) => ({ open: true, reason });
  const alive = opts.isAlive ?? pidAlive;
  const self = opts.selfPid ?? process.pid;
  if (agent === "claude-code") {
    const pid = registeredClaudePid(sessionId, opts.claudeDir ?? claudeConfigDir(), alive);
    if (pid !== null && pid !== self) return held(`Claude Code (pid ${pid}) has this session open`);
  }
  const processes = await (opts.listProcesses ?? listProcesses)();
  const named = processes.find(
    (p) => p.pid !== self && p.args.toLowerCase().includes(sessionId) && isAgentCommand(p.args),
  );
  if (named) return held(`${commandName(named.args)} (pid ${named.pid}) is running this session`);
  if (agent === "codex") {
    const openers = await (opts.openersOf ?? openersOf)(path);
    const holder = openers.find((p) => p.pid !== self);
    if (holder) return held(`Codex (pid ${holder.pid}) has this session open`);
  }
  const age = (opts.now ?? Date.now()) - mtimeMs;
  if (age < RECENT_WRITE_MS) {
    return {
      open: false,
      reason: `its transcript was written ${Math.max(1, Math.round(age / 1000))}s ago`,
    };
  }
  return null;
}

/** A `claude` whose registration names this session and is still running. */
export function registeredClaudePid(
  sessionId: string,
  configDir: string,
  alive: (pid: number) => boolean = pidAlive,
): number | null {
  const dir = join(configDir, "sessions");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const d = JSON.parse(readFileSync(join(dir, name), "utf-8")) as {
        pid?: unknown;
        sessionId?: unknown;
      };
      const pid = typeof d.pid === "number" ? d.pid : Number(name.slice(0, -5));
      if (String(d.sessionId).toLowerCase() === sessionId && alive(pid)) return pid;
    } catch (err) {
      if (alive(Number(name.slice(0, -5)))) throw err;
    }
  }
  return null;
}

function isAgentCommand(args: string): boolean {
  const [bin, script] = args.trim().split(/\s+/, 2);
  // A pasted command is an argument of optio itself, never its executable.
  const entry = /^(node|bun)$/i.test(basename(bin)) ? script : bin;
  return !!entry && /^(claude|codex)(?:[.-].*)?$/i.test(basename(entry));
}

function commandName(args: string): string {
  return /codex/i.test(args) ? "Codex" : "Claude Code";
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function run(file: string, args: string[], partialExit1 = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        // Only a clean lsof "no matches" exit is absence. Its warnings, such as a
        // network volume it can't stat, are about other files: `-w` turns them
        // off, and an error about a file asked for still comes on stderr. Never trust partial
        // output after a timeout or a buffer overflow.
        // Asked about several files, lsof also exits 1 when some are not open.
        const absent =
          file === "lsof" && err?.code === 1 && !err.killed && !stderr && (partialExit1 || !stdout);
        if (err && !absent) reject(err);
        else resolve(stdout);
      },
    );
  });
}

export async function listProcesses(): Promise<ProcessInfo[]> {
  const out = await run("ps", ["-axww", "-o", "pid=,args="]);
  const rows: ProcessInfo[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), args: m[2] });
  }
  if (!rows.length) throw new Error("No process table");
  return rows;
}

async function openersOf(path: string): Promise<ProcessInfo[]> {
  const out = await run("lsof", ["-w", "-t", "--", path]);
  if (!out.trim()) return [];
  const pids = out.trim().split("\n").map(Number);
  if (!pids.every((n) => Number.isInteger(n) && n > 0)) throw new Error("Unexpected lsof response");
  return pids.map((pid) => ({ pid, args: "codex" }));
}

/** `openersOf` for many files with one `lsof`: path → the pids holding it. */
export async function openersOfAll(paths: string[]): Promise<Map<string, number[]>> {
  const found = new Map<string, number[]>();
  if (!paths.length) return found;
  const out = await run("lsof", ["-w", "-Fn", "--", ...paths], true);
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n" && pid > 0) {
      const path = line.slice(1);
      found.set(path, [...(found.get(path) ?? []), pid]);
    }
  }
  return found;
}
