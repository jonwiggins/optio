import { execFile } from "node:child_process";
import {
  closeSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join, sep } from "node:path";
import {
  CLAIM_SESSION_ID_RE,
  type LocalClaimAgent,
  type LocalClaimableSession,
  type LocalSessionLookupError,
} from "@optio/shared";
import { codexHomeDir, codexRolloutCwd, findCodexRollout } from "./codex-sessions.js";
import { codexSessionMeta, entriesFromCodexLine } from "./codex-transcript.js";
import { claudeConfigDir, findClaudeTranscript, transcriptCwd } from "./transcript-backfill.js";
import { entriesFromLine } from "./transcript-tracker.js";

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
interface ProcessInfo {
  pid: number;
  args: string;
}

export interface LookupOptions {
  sessionId: string;
  /** Search only this agent's transcripts. */
  agent?: LocalClaimAgent;
  /** The daemon's allowlist. */
  allowedDirs: string[];
  claudeDir?: string;
  codexHome?: string;
  now?: number;
  /** Every process on the machine (`ps`). Injected by tests. */
  listProcesses?: () => Promise<ProcessInfo[]>;
  /** The processes holding `path` open (`lsof`). Injected by tests. */
  openersOf?: (path: string) => Promise<ProcessInfo[]>;
  /** Whether `pid` is alive. Injected by tests. */
  isAlive?: (pid: number) => boolean;
  /** This daemon's pid and its ancestors' are never "another terminal". */
  selfPid?: number;
}

export type LookupResult =
  | { session: LocalClaimableSession; error?: undefined; code?: undefined }
  | {
      session?: LocalClaimableSession;
      error: string;
      code: LocalSessionLookupError;
    };

/** A transcript written to more recently than this looks open somewhere. */
const RECENT_WRITE_MS = 60_000;
/** How far into a transcript to look for its first prompt. */
const TITLE_SCAN_MAX = 4 * 1024 * 1024;
/** How much of a Claude transcript's end to read for a later title. */
const TITLE_TAIL = 512 * 1024;
const TITLE_MAX = 80;
const COMMAND_TIMEOUT_MS = 3000;

export async function lookupSession(opts: LookupOptions): Promise<LookupResult> {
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
  if (agent === "codex") {
    const meta = codexSessionMeta(firstLineOf(path) ?? "");
    // A subagent's thread is part of another conversation: claim that one.
    if (meta?.subagent) {
      return {
        error: "That is a Codex subagent's thread — claim the session that started it",
        code: "not_found",
      };
    }
  }
  const cwd = agent === "codex" ? codexRolloutCwd(path) : transcriptCwd(path);
  if (!cwd || !cwd.startsWith("/")) {
    return { error: "The session's transcript names no working directory", code: "not_found" };
  }
  const stat = lstatSync(path);
  const session: LocalClaimableSession = {
    agent,
    sessionId,
    cwd,
    lastActivityAt: stat.mtime.toISOString(),
  };
  const title = sessionTitle(agent, path);
  if (title) session.title = title;

  let resolved: string;
  try {
    resolved = realpathSync(cwd);
  } catch {
    return {
      session,
      error: `The session ran in ${cwd}, which no longer exists on this machine`,
      code: "dir_missing",
    };
  }
  const dir = allowlistedSpelling(resolved, opts.allowedDirs);
  if (!dir) {
    return {
      session,
      error: `The session ran in ${cwd}, which this machine doesn't share with Optio — add it (or a folder above it) to the machine's directories`,
      code: "outside_allowlist",
    };
  }
  session.dir = dir;

  const live = await liveReason(agent, sessionId, path, stat.mtimeMs, opts);
  if (live) session.live = live;
  return { session };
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

/** The first line of a file (bounded), or null. */
function firstLineOf(path: string): string | null {
  const head = readHead(path, 4 * 1024 * 1024);
  if (head === null) return null;
  const nl = head.indexOf("\n");
  return nl === -1 ? head : head.slice(0, nl);
}

function readHead(path: string, max: number): string | null {
  return readRange(path, 0, max);
}

function readRange(path: string, start: number, max: number): string | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.allocUnsafe(max);
    let total = 0;
    while (total < max) {
      const n = readSync(fd, buf, total, max - total, start + total);
      if (n <= 0) break;
      total += n;
    }
    return buf.toString("utf-8", 0, total);
  } finally {
    closeSync(fd);
  }
}

/**
 * A title for the claimed terminal: the name the person gave the session
 * (Claude Code's `/rename`), else its AI title, else its first prompt.
 */
export function sessionTitle(agent: LocalClaimAgent, path: string): string | null {
  const head = readHead(path, TITLE_SCAN_MAX) ?? "";
  if (agent === "claude-code") {
    let size = 0;
    try {
      size = lstatSync(path).size;
    } catch {
      // keep 0
    }
    const tail =
      size > TITLE_SCAN_MAX
        ? (readRange(path, Math.max(0, size - TITLE_TAIL), TITLE_TAIL) ?? "")
        : "";
    const named = lastTitle(head + "\n" + tail);
    if (named) return clipTitle(named);
  }
  for (const line of head.split("\n")) {
    if (!line.trim()) continue;
    const entries = agent === "codex" ? entriesFromCodexLine(line) : entriesFromLine(line);
    const prompt = entries?.find(
      (e) => e.role === "user" && e.kind === "text" && (!e.source || e.source === "prompt"),
    );
    if (prompt?.text.trim()) return clipTitle(prompt.text);
  }
  return null;
}

/** The last custom title in Claude Code transcript text, else its last AI title. */
function lastTitle(text: string): string | null {
  let custom: string | null = null;
  let ai: string | null = null;
  for (const line of text.split("\n")) {
    if (!line.includes("-title")) continue;
    try {
      const d = JSON.parse(line) as { type?: unknown; customTitle?: unknown; aiTitle?: unknown };
      if (d.type === "custom-title" && typeof d.customTitle === "string") custom = d.customTitle;
      if (d.type === "ai-title" && typeof d.aiTitle === "string") ai = d.aiTitle;
    } catch {
      // a torn line
    }
  }
  return (custom ?? ai)?.trim() || null;
}

function clipTitle(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > TITLE_MAX ? `${one.slice(0, TITLE_MAX - 1)}…` : one;
}

/**
 * Why the session looks open in another terminal right now, or null.
 * Claiming it then would put two agents on one transcript, so the server
 * asks the person first. Best effort, in order of certainty:
 *
 * - Claude Code registers every running `claude` in
 *   `<config dir>/sessions/<pid>.json` with the session it is in.
 * - A process whose command line names the session (`claude --resume <id>`,
 *   `codex resume <id>`).
 * - A Codex process holding the rollout open (Codex before 0.160; since then
 *   a machine-wide app server holds every loaded rollout, which says
 *   nothing, so it is not counted).
 * - The transcript was written in the last minute.
 */
async function liveReason(
  agent: LocalClaimAgent,
  sessionId: string,
  path: string,
  mtimeMs: number,
  opts: LookupOptions,
): Promise<string | null> {
  const alive = opts.isAlive ?? pidAlive;
  const self = opts.selfPid ?? process.pid;
  if (agent === "claude-code") {
    const pid = registeredClaudePid(sessionId, opts.claudeDir ?? claudeConfigDir(), alive);
    if (pid !== null && pid !== self) return `Claude Code (pid ${pid}) has this session open`;
  }
  const processes = await (opts.listProcesses ?? listProcesses)().catch(() => []);
  const named = processes.find(
    (p) => p.pid !== self && p.args.toLowerCase().includes(sessionId) && isAgentCommand(p.args),
  );
  if (named) return `${commandName(named.args)} (pid ${named.pid}) is running this session`;
  if (agent === "codex") {
    const openers = await (opts.openersOf ?? openersOf)(path).catch(() => []);
    const holder = openers.find((p) => p.pid !== self && !/\bapp-server\b/.test(p.args));
    if (holder) return `Codex (pid ${holder.pid}) has this session open`;
  }
  const age = (opts.now ?? Date.now()) - mtimeMs;
  if (age >= 0 && age < RECENT_WRITE_MS) {
    return `its transcript was written ${Math.max(1, Math.round(age / 1000))}s ago`;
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
  } catch {
    return null;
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
    } catch {
      // half-written or foreign: skip
    }
  }
  return null;
}

function isAgentCommand(args: string): boolean {
  return /(^|[\s/])(claude|codex)[^\s/]*(\s|$)/i.test(args);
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

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        // lsof exits 1 when nothing has the file open.
        if (err && !stdout) reject(err);
        else resolve(stdout);
      },
    );
  });
}

async function listProcesses(): Promise<ProcessInfo[]> {
  const out = await run("ps", ["-axo", "pid=,args="]);
  const rows: ProcessInfo[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), args: m[2] });
  }
  return rows;
}

async function openersOf(path: string): Promise<ProcessInfo[]> {
  const out = await run("lsof", ["-t", "--", path]);
  const pids = out
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  if (pids.length === 0) return [];
  const all = await listProcesses();
  return all.filter((p) => pids.includes(p.pid));
}
