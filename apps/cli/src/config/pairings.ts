import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { LocalHostDir } from "@optio/shared";
import { localConfigPath } from "./paths.js";

export interface Grants {
  execute: boolean;
  remoteDirs: boolean;
  refreshClaude: boolean;
  /** Absent on existing pairings, denied unless explicitly true. */
  refreshCodex?: boolean;
  /**
   * List this machine's sessions with the agents' titles for them. Part of
   * `execute`. Absent on pairings from before it was asked: no titles until
   * someone turns them on here.
   */
  sessionTitles?: boolean;
}

export interface Pairing {
  /** Local id survives a restart but is never reused after unpair. */
  id: string;
  name: string;
  revision: string;
  paused: boolean;
  /** Cleared only after every page of the one-time legacy import is durable. */
  pendingImport?: boolean;
  server: string;
  publicKey: string;
  userId: string | null;
  account: string;
  workspaceId: string | null;
  token?: string;
  hostId?: string;
  hostname: string;
  grants: Grants;
  dirs: LocalHostDir[];
}

/** What to run on this machine for `pair` to get titles, keeping its other grants. */
export function titlesCommand({ name, grants: g }: Pairing): string {
  // Granted already: only `optio local up --no-session-titles` holds them back.
  if (g.sessionTitles) return "optio local up";
  return [
    `optio local grants ${name}`,
    g.execute && "--execute",
    g.remoteDirs && "--remote-dirs",
    g.refreshClaude && "--refresh-claude",
    g.refreshCodex && "--refresh-codex",
    "--session-titles",
  ]
    .filter(Boolean)
    .join(" ");
}

function file(name: string) {
  return join(dirname(localConfigPath()), name);
}

function write(name: string, data: unknown) {
  const path = file(name);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function read<T>(name: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file(name), "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Could not read " + name + " in the Optio config directory");
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// Cross-process exclusion for CLI/daemon read-modify-write. No async work
// while locked. A dead process's pid file can be recovered on restart.
export function acquireLock(name: "pairings" | "daemon") {
  const path = file(name + ".lock");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (existsSync(path)) {
    const holder = Number(readFileSync(path, "utf8"));
    if (holder > 0 && !alive(holder)) rmSync(path, { force: true });
  }
  try {
    writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch {
    throw new Error(
      name === "daemon"
        ? "A Local daemon is already running for this configuration"
        : "Local pairings are being updated. Try again.",
    );
  }
  return () => rmSync(path, { force: true });
}

export function pairingsExist() {
  return existsSync(file("pairings.json"));
}

export function loadPairings(): Pairing[] {
  return read<Pairing[]>("pairings.json") ?? [];
}

/** Before first approval only, old add/remove/dirs operate on local.json. */
export function selectPairing(name?: string): Pairing | undefined {
  const pairs = loadPairings();
  if (!name && !pairingsExist()) return undefined;
  const found = name
    ? pairs.find((p) => p.name === name)
    : pairs.length === 1
      ? pairs[0]
      : undefined;
  if (!found)
    throw new Error(
      name
        ? "Unknown Local pairing"
        : "Choose a deployment with --pairing <name>. Run optio local list.",
    );
  return found;
}

export function editPairings<T>(change: (pairs: Pairing[]) => T) {
  const release = acquireLock("pairings");
  try {
    const pairs = loadPairings();
    const result = change(pairs);
    write("pairings.json", pairs);
    return result;
  } finally {
    release();
  }
}

/** A delayed answer must not re-create a removed or paused pairing. */
export function editPairing<T>(pair: Pairing, change: (current: Pairing) => T) {
  return editPairings((pairs) => {
    const current = pairs.find((p) => p.id === pair.id && p.revision === pair.revision);
    if (!current) throw new Error("Local pairing changed. Try again.");
    return change(current);
  });
}

export function audit(
  pair: Pairing,
  event: "paired" | "grants" | "pause" | "reconnect" | "unpair" | "refresh",
  result?: "denied" | "sent" | "failed" | "cancelled",
  agent?: "codex" | "claude",
) {
  // Allowlist fields. Never persist network payloads, credential error text,
  // prompts, agent login details or server-provided request ids in this log.
  appendFileSync(
    file("local-audit.jsonl"),
    JSON.stringify({
      time: new Date().toISOString(),
      id: pair.id,
      name: pair.name,
      event,
      grants: event === "grants" || event === "paired" ? pair.grants : undefined,
      result,
      agent,
    }) + "\n",
    { mode: 0o600 },
  );
}

type State = "connecting" | "connected" | "disconnected" | "identity mismatch" | "stopped";
interface Status {
  pid: number;
  revision: string;
  state: State;
  grants: Grants;
}

export function setStatus(pair: Pairing, state: State, grants: Grants) {
  write("local-" + pair.id + ".json", { pid: process.pid, revision: pair.revision, state, grants });
}

export function pairingStatus(pair: Pairing) {
  const status = read<Status>("local-" + pair.id + ".json");
  const live =
    status && status.revision === pair.revision && alive(status.pid) ? status : undefined;
  return {
    state: pair.paused ? "paused" : (live?.state ?? "stopped"),
    grants: live?.grants ?? pair.grants,
  };
}

// Immutable pairing id, not a server-controlled terminal id, owns an agent
// conversation. Remember even finished/unpaired sessions across restarts.
// This file has exactly one writer (the daemon).
type SessionOwner = { session: string; owner: string; terminals: string[] };
export class SessionOwners {
  private sessions = read<SessionOwner[]>("local-sessions.json") ?? [];

  available(owner: string, session: string) {
    const existing = this.sessions.find((s) => s.session === session.trim().toLowerCase());
    return !existing || existing.owner === owner;
  }

  owns(owner: string, session: string, terminal?: string) {
    return this.sessions.some(
      (s) =>
        s.session === session.toLowerCase() &&
        s.owner === owner &&
        (terminal === undefined || s.terminals.includes(terminal)),
    );
  }

  /** One atomic write. Repeating an interrupted import is idempotent. */
  restore(owner: string, rows: { agentSessionId: string; terminalId: string }[]) {
    const sessions = new Map(
      this.sessions.map((row) => [row.session, { ...row, terminals: new Set(row.terminals) }]),
    );
    for (const { agentSessionId, terminalId } of rows) {
      const session = agentSessionId.toLowerCase();
      const row = sessions.get(session) ?? { session, owner, terminals: new Set<string>() };
      if (row.owner !== owner) throw new Error("Session belongs to a different pairing");
      row.terminals.add(terminalId);
      sessions.set(session, row);
    }
    const next = Array.from(sessions.values(), (row) => ({
      ...row,
      terminals: [...row.terminals],
    }));
    write("local-sessions.json", next);
    this.sessions = next;
  }

  bind(owner: string, session: string, terminal: string) {
    session = session.toLowerCase();
    if (!this.available(owner, session)) return false;
    if (this.owns(owner, session, terminal)) return true;
    const previous = this.sessions.find((s) => s.session === session);
    const next = this.sessions.filter((s) => s !== previous);
    next.push({ session, owner, terminals: [...(previous?.terminals ?? []), terminal] });
    write("local-sessions.json", next);
    this.sessions = next;
    return true;
  }
}
