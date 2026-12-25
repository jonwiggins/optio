import { execFile } from "node:child_process";
import { createHash, randomUUID, type Hash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import {
  LOCAL_SESSION_EXPORT_MAX_BYTES,
  normalizeRepoUrl,
  type LocalDaemonMessage,
  type LocalServerMessage,
  type LocalSessionExportError,
  type LocalSessionExportInfo,
  type LocalTranscriptEntry,
} from "@optio/shared";
import { detectRepoUrl } from "./git-remote.js";
import {
  allowlistedSpelling,
  lookupSession,
  type FoundSession as Found,
  type LookupOptions,
} from "./session-lookup.js";
import { TranscriptTracker } from "./transcript-tracker.js";

/**
 * Handing a closed session over, to continue it in an Optio pod: the
 * daemon's half. A session is accepted by the claim's own check
 * (session-lookup.ts), and nothing of it is changed here.
 *
 * The server takes the transcript part by part. Every step checks again that
 * the session still belongs to this pairing and that each folder it ran in is
 * still shared, because either can change while it is being read. A session
 * the machine won't hand over because of where it ran gets the same answer as
 * one that doesn't exist.
 *
 * Only the parent's transcript goes. Subagents have files and working
 * directories of their own, and neither CLI needs them to resume.
 */

type Request = Extract<LocalServerMessage, { type: "session-export" }>;
type Result = Extract<LocalDaemonMessage, { type: "session-export-result" }>;
type Answer = Omit<Result, "type" | "requestId">;

/** Base64 of this, in its frame, stays under the server's 1 MB limit. */
const PART_BYTES = 512 * 1024;
const HISTORY_BATCH = 40;
/** Of a page's entries as JSON: a few long texts can pass the frame limit by themselves. */
const HISTORY_BATCH_BYTES = 512 * 1024;
/** What the chat view shows of the earlier conversation; the agent has all of it. */
const HISTORY_MAX = 1000;
const IDLE_MS = 2 * 60_000;
const MAX_OPEN = 4;

export interface ExporterOptions extends Partial<
  Omit<LookupOptions, "sessionId" | "agent" | "allowedDirs">
> {
  allowedDirs: () => string[];
  /** Whether the session belongs to this pairing (or to none). */
  available: (sessionId: string) => boolean;
  maxBytes?: number;
}

interface OpenExport {
  sessionId: string;
  fd: number;
  found: Found;
  hash: Hash;
  offset: number;
  history: LocalTranscriptEntry[] | null;
  idle: NodeJS.Timeout;
}

class Refusal extends Error {
  constructor(
    readonly code: LocalSessionExportError,
    message: string,
  ) {
    super(message);
  }
}
/** The server words the answer to the person, the same for every reason (`notFound` there). */
const notFound = () =>
  new Refusal("not_found", "No such session in the folders this machine shares");
const changed = () => new Refusal("changed", "The session changed while it was being copied");

export class SessionExporter {
  private readonly open = new Map<string, OpenExport>();

  constructor(private readonly opts: ExporterOptions) {}

  async answer(msg: Request): Promise<Answer> {
    try {
      switch (msg.op) {
        case "inspect":
          return { info: await this.inspect(await this.find(msg)) };
        case "open":
          return await this.start(msg);
        case "read":
          return this.read(this.current(msg), msg.offset);
        case "history":
          return this.history(this.current(msg), msg.offset);
        case "close":
          if (msg.exportId) this.close(msg.exportId);
          return { done: true };
        default:
          throw new Refusal("not_found", "Unknown request");
      }
    } catch (err) {
      if (msg.op !== "inspect" && msg.exportId) this.close(msg.exportId);
      if (err instanceof Refusal) return { error: err.message, code: err.code };
      // A file system error names the path: keep it here.
      return { error: "Could not read that session", code: "not_found" };
    }
  }

  closeAll(): void {
    for (const id of [...this.open.keys()]) this.close(id);
  }

  private async find(msg: Request): Promise<Found> {
    const { allowedDirs, available, maxBytes, ...check } = this.opts;
    if (!available(msg.sessionId)) throw notFound();
    const found = await lookupSession({
      ...check,
      sessionId: msg.sessionId,
      agent: msg.agent,
      allowedDirs: allowedDirs(),
    });
    // Not even the claim's answer about an unshared or missing folder.
    if (found.error !== undefined) throw notFound();
    this.assertShared(found);
    if (found.stat.size > (maxBytes ?? LOCAL_SESSION_EXPORT_MAX_BYTES))
      throw new Refusal(
        "too_large",
        `This conversation is too large to move (${megabytes(found.stat.size)} MB; the limit is ${megabytes(maxBytes ?? LOCAL_SESSION_EXPORT_MAX_BYTES)} MB)`,
      );
    return found;
  }

  /** Call right before anything about the session is sent. */
  private assertShared(found: Found): void {
    if (!this.opts.available(found.session.sessionId)) throw notFound();
    const allowed = this.opts.allowedDirs();
    for (const dir of found.directories) {
      let real: string;
      try {
        real = realpathSync(dir);
      } catch {
        throw notFound();
      }
      if (!allowlistedSpelling(real, allowed)) throw notFound();
    }
  }

  private async inspect(found: Found): Promise<LocalSessionExportInfo> {
    const { agent, sessionId, cwd, dir, live } = found.session;
    const checkout = await checkoutState(cwd);
    this.assertShared(found);
    return {
      agent,
      sessionId,
      dir: dir!,
      lastActivityAt: found.stat.mtime.toISOString(),
      size: found.stat.size,
      ...(live ? { live } : {}),
      ...checkout,
    };
  }

  private async start(msg: Request): Promise<Answer> {
    if (this.open.size >= MAX_OPEN)
      throw new Refusal("changed", "This machine is already copying other sessions. Try again.");
    const found = await this.find(msg);
    if (found.session.live)
      throw new Refusal("session_live", `That session still looks open: ${found.session.live}`);
    const info = await this.inspect(found);
    const fd = openSync(found.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const exportId = randomUUID();
    this.open.set(exportId, {
      sessionId: found.session.sessionId,
      fd,
      found,
      hash: createHash("sha256"),
      offset: 0,
      history: null,
      idle: setTimeout(() => this.close(exportId), IDLE_MS).unref(),
    });
    try {
      // The file opened is the one that was checked.
      this.assertUnchanged(this.open.get(exportId)!);
    } catch (err) {
      this.close(exportId);
      throw err;
    }
    return { exportId, info };
  }

  private current(msg: Request): OpenExport {
    const current = msg.exportId ? this.open.get(msg.exportId) : undefined;
    if (!current || current.sessionId !== msg.sessionId.toLowerCase())
      throw new Refusal("changed", "The copy was interrupted. Try again.");
    current.idle.refresh();
    this.assertShared(current.found);
    this.assertUnchanged(current);
    return current;
  }

  private assertUnchanged({ fd, found }: OpenExport): void {
    const now = fstatSync(fd);
    const { stat } = found;
    if (
      now.dev !== stat.dev ||
      now.ino !== stat.ino ||
      now.size !== stat.size ||
      now.ctimeMs !== stat.ctimeMs
    )
      throw changed();
  }

  private read(current: OpenExport, offset: number | undefined): Answer {
    if (offset !== current.offset) throw changed();
    const part = Buffer.alloc(Math.min(PART_BYTES, current.found.stat.size - current.offset));
    if (readSync(current.fd, part, 0, part.length, current.offset) !== part.length) throw changed();
    this.assertUnchanged(current);
    current.hash.update(part);
    current.offset += part.length;
    const done = current.offset === current.found.stat.size;
    return {
      dataB64: part.toString("base64"),
      done,
      ...(done ? { sha256: current.hash.copy().digest("hex") } : {}),
    };
  }

  private history(current: OpenExport, offset = 0): Answer {
    if (!current.history) {
      const { agent } = current.found.session;
      current.history = new TranscriptTracker()
        .update("export", current.found.path, agent === "codex" ? "codex" : "claude")
        .filter((e) => e.kind === "text" && (e.role === "user" || e.role === "assistant"))
        .slice(-HISTORY_MAX);
      this.assertUnchanged(current);
    }
    const entries: LocalTranscriptEntry[] = [];
    let bytes = 0;
    for (const entry of current.history.slice(offset, offset + HISTORY_BATCH)) {
      bytes += Buffer.byteLength(JSON.stringify(entry));
      if (entries.length && bytes > HISTORY_BATCH_BYTES) break;
      entries.push(entry);
    }
    return { entries, done: offset + entries.length >= current.history.length };
  }

  private close(exportId: string): void {
    const current = this.open.get(exportId);
    if (!current) return;
    this.open.delete(exportId);
    clearTimeout(current.idle);
    closeSync(current.fd);
  }
}

const megabytes = (bytes: number) => Math.ceil(bytes / 1024 / 1024);

/** `git` in the folder, read-only: null when it fails or there is no checkout. */
function git(dir: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", dir, "-c", "core.fsmonitor=false", ...args],
      {
        timeout: 10_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      },
      (err, stdout) => resolve(err ? null : stdout.trim()),
    );
  });
}

/** A remote as `https://host/path`, or undefined when it isn't one. Never with a login in it. */
export function publicRemote(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const remote = new URL(normalizeRepoUrl(url));
    return remote.pathname.length > 1 ? remote.origin + remote.pathname : undefined;
  } catch {
    return undefined;
  }
}

async function checkoutState(dir: string) {
  const [remote, head, commit, status, ahead] = await Promise.all([
    detectRepoUrl(dir),
    git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]),
    git(dir, ["status", "--porcelain"]),
    git(dir, ["rev-list", "--count", "HEAD", "--not", "--remotes"]),
  ]);
  const branch = head || undefined;
  const pushed =
    !!branch &&
    (await git(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`])) !==
      null;
  return {
    repoUrl: publicRemote(remote),
    branch,
    ...(branch ? { branchPushed: pushed } : {}),
    commit: commit || undefined,
    dirty: status === null ? null : status !== "",
    unpushedCommits: ahead === null ? null : Number(ahead),
  };
}
