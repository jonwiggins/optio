/**
 * "Move to a pod": continue a Claude Code or Codex session from someone's
 * machine as an interactive session in a pod. The machine's daemon hands the
 * transcript over part by part (`session-export`), only when the machine's
 * owner asks; it goes straight into the pod's home, where the CLI resumes it
 * by its own id. Optio keeps the text of what was said for the chat view and
 * nothing else. The session on the machine is left as it is, and so is its
 * code: the pod gets a fresh checkout.
 *
 * See docs/optio-local.md, "Move a session to a pod".
 */
import { newWorkId } from "../db/work-id.js";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  CLAIM_SESSION_ID_RE,
  LOCAL_SESSION_EXPORT_MAX_BYTES,
  normalizeRepoUrl,
  stripNul,
  type ContainerHandle,
  type GitPlatformType,
  type LocalClaimAgent,
  type LocalDaemonMessage,
  type LocalServerMessage,
  type LocalSessionExportInfo,
  type LocalSessionMovePreview,
  type LocalTranscriptEntry,
  type SessionMovedFrom,
} from "@optio/shared";
import { and, count, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { interactiveSessions, sessionChatEvents, sessionChatTurns } from "../db/schema.js";
import { logger } from "../logger.js";
import { errorMessage } from "../utils/log-errors.js";
import { isUniqueViolation } from "../utils/db-errors.js";
import { POOLED_CHECKOUT_DIR } from "../utils/pod-env.js";
import {
  removeTranscriptCommand,
  seedTranscriptCommand,
  TRANSCRIPT_READY,
} from "../utils/session-transcript.js";
import { podHandle } from "./agent-pod-pool.js";
import { getRuntime } from "./container-service.js";
import { runtimeRefusal } from "./feature-guard.js";
import { getGitPlatformForRepo } from "./git-token-service.js";
import { createSession, endSession, getSession } from "./interactive-session-service.js";
import { acquireLease, releaseLease, withLease } from "./lease-service.js";
import { HostRequests } from "./local-host-requests.js";
import { canAccessHost, getHost, isDirAllowed, type LocalHostRow } from "./local-host-service.js";
import * as relay from "./local-relay.js";
import { sanitizeTranscriptEntries } from "./local-terminal-service.js";
import { Redactor } from "./log-redaction.js";
import { getDefaultWorkspaceId, listRepos, type RepoRecord } from "./repo-service.js";
import { defaultSignIn } from "./pooled-agent-env.js";
import { boundSessionPod, prepareSessionShell, sessionPod, sessionRepo } from "./session-pod.js";

type Session = typeof interactiveSessions.$inferSelect;
type ExportResult = Extract<LocalDaemonMessage, { type: "session-export-result" }>;
type ExportRequest = Extract<LocalServerMessage, { type: "session-export" }>;

const LEASE_TTL_MS = 60_000;
const SEED_TIMEOUT_MS = 60_000;
/** For a pod to delete a copy: it may not be there to answer. */
const REMOVE_TIMEOUT_MS = 15_000;
/** Recovered at a time, so one sweep stays short. */
const RECOVER_MAX = 20;
/** A turn sent while the copy runs waits this long: a cold pod and a large clone. */
const SETTLE_TIMEOUT_MS = 15 * 60_000;
const HISTORY_MAX = 1000;
/** Of the stored history, as it is written: each text twice (the row, and its frame as JSON). */
const HISTORY_MAX_BYTES = 4 * 1024 * 1024;

/** One per copy, so a copy that lost its lease has nothing to do with the next one's. */
const leaseKey = (copyId: string) => `session-move:${copyId}`;

export class MoveError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 502 | 504,
    readonly details?:
      | "invalid_id"
      | "offline"
      | "unsupported"
      | "not_found"
      | "session_live"
      | "too_large"
      | "changed"
      | "other_workspace"
      | "no_repo",
    /** With `no_repo`: the repos to pick from. */
    readonly repos?: string[],
  ) {
    super(message);
  }
}

const requests = new HostRequests<ExportResult>({
  timeoutMs: 30_000,
  timeoutError: () => new MoveError("The machine did not answer in time", 504),
  offlineError: () => new MoveError("The machine is offline", 409, "offline"),
});

/** A daemon answered. Ignored unless the request is pending for that same host. */
export function deliverSessionExportResult(hostId: string, msg: ExportResult): boolean {
  return requests.deliver(hostId, msg);
}

async function ask(hostId: string, request: Omit<ExportRequest, "type" | "requestId">) {
  const answer = await requests.ask(hostId, (requestId) => ({
    type: "session-export",
    requestId,
    ...request,
  }));
  if (answer.error === undefined) return answer;
  const { code } = answer;
  if (code === "not_found") throw notFound();
  throw new MoveError(
    String(answer.error).slice(0, 300),
    409,
    code && ["session_live", "too_large", "changed"].includes(code) ? code : undefined,
  );
}

export interface MoveInput {
  host: LocalHostRow;
  userId: string | null;
  workspaceId: string | null;
  sessionId: string;
  agent?: LocalClaimAgent;
}

const text = (v: unknown, max: number) =>
  typeof v === "string" && v && v.length <= max && !/[\p{Cc}]/u.test(v) ? v : undefined;

/**
 * The one answer about any session the machine won't hand over, whatever the
 * reason, so that it confirms nothing about a session that isn't shared.
 */
const notFound = () =>
  new MoveError(
    "This machine has no session it can hand over by that id. A session also can't be moved when " +
      "its file is damaged, when it was forked from another one, or when any of it ran in a folder " +
      "the machine doesn't share with Optio.",
    404,
    "not_found",
  );

/** What the machine says about the session, field by field. */
function checkedInfo(
  info: LocalSessionExportInfo | undefined,
  { host, sessionId, agent }: MoveInput,
): LocalSessionExportInfo {
  if (
    !info ||
    info.sessionId !== sessionId ||
    !["claude-code", "codex"].includes(info.agent) ||
    (agent && agent !== info.agent) ||
    !Number.isSafeInteger(info.size) ||
    info.size <= 0 ||
    !text(info.dir, 4096) ||
    !isDirAllowed(host, info.dir)
  )
    throw notFound();
  if (info.size > LOCAL_SESSION_EXPORT_MAX_BYTES)
    throw new MoveError("This conversation is too large to move", 409, "too_large");
  // It becomes an argument of `git clone --branch`.
  const branch = text(info.branch, 250);
  return {
    agent: info.agent,
    sessionId,
    dir: info.dir,
    lastActivityAt: String(info.lastActivityAt),
    size: info.size,
    live: text(info.live, 300),
    repoUrl: text(info.repoUrl, 1000),
    branch:
      branch && /^[^\s~^:?*[\\]+$/.test(branch) && !branch.startsWith("-") ? branch : undefined,
    branchPushed: info.branchPushed === true,
    commit: /^[0-9a-f]{40,64}$/.test(String(info.commit)) ? info.commit : undefined,
    dirty: typeof info.dirty === "boolean" ? info.dirty : null,
    unpushedCommits:
      Number.isSafeInteger(info.unpushedCommits) && info.unpushedCommits! >= 0
        ? info.unpushedCommits
        : null,
  };
}

/** The workspace's repos a pod session may check out (session-pod.ts `sessionRepo`). */
async function usableRepos(workspaceId: string | null): Promise<RepoRecord[]> {
  const scope = workspaceId ?? (await getDefaultWorkspaceId());
  return (await listRepos(scope)).filter(
    (r) =>
      (r.workspaceId ?? scope) === scope && !r.secretProxy && r.networkPolicy === "unrestricted",
  );
}

/** The machine's branch when the remote has it, else the repo's default. */
async function branchFor(repo: RepoRecord, info: LocalSessionExportInfo): Promise<string> {
  const fallback = repo.defaultBranch ?? "main";
  if (!info.branch || info.branch === fallback) return fallback;
  let pushed = info.branchPushed === true;
  try {
    const { platform, ri } = await getGitPlatformForRepo(repo.repoUrl, {
      server: true,
      workspaceId: repo.workspaceId,
      platformHint: (repo.gitPlatform as GitPlatformType | undefined) ?? undefined,
    });
    pushed = await platform.hasBranch(ri, info.branch);
  } catch (err) {
    // No credentials, or the platform is down: go by what the machine last saw.
    logger.info({ err, repoUrl: repo.repoUrl }, "session move: could not look the branch up");
  }
  return pushed ? info.branch : fallback;
}

function assertThisWorkspace({ host, workspaceId }: MoveInput) {
  if ((host.workspaceId ?? null) !== workspaceId)
    throw new MoveError(
      `${host.name} is paired with another workspace. Switch to it to move this session.`,
      409,
      "other_workspace",
    );
}

/**
 * The caller's open pod session for it, if any. One made through an earlier
 * pairing of the machine is not shown or described: the caller may have left
 * that workspace since.
 */
async function openMove(input: MoveInput): Promise<Session | null> {
  const [row] = await db
    .select()
    .from(interactiveSessions)
    .where(
      and(
        eq(interactiveSessions.state, "active"),
        sql`${interactiveSessions.movedFrom}->>'hostId' = ${input.host.id}`,
        sql`${interactiveSessions.movedFrom}->>'sessionId' = ${input.sessionId}`,
      ),
    );
  if (!row) return null;
  if (row.userId !== input.userId || row.workspaceId !== input.workspaceId)
    // Says nothing of where or whose that session is.
    throw new MoveError(
      "This session can't be moved while the machine is paired the way it is now. End the pod " +
        "session it was moved to under the earlier pairing, or pair the machine that way again.",
      409,
    );
  return row;
}

async function inspect(input: MoveInput) {
  if (!CLAIM_SESSION_ID_RE.test(input.sessionId))
    throw new MoveError("That is not a Claude Code or Codex session id", 400, "invalid_id");
  const { host } = input;
  assertThisWorkspace(input);
  const caps = await relay.hostCapabilities(host.id);
  if (!caps)
    throw new MoveError(
      `${host.name} is offline — start \`optio local up\` on it to move its sessions`,
      409,
      "offline",
    );
  if (!caps.exportSessions)
    throw new MoveError(
      `${host.name}'s Optio CLI can't move sessions yet — update it and restart \`optio local up\``,
      409,
      "unsupported",
    );
  const { info } = await ask(host.id, {
    op: "inspect",
    sessionId: input.sessionId,
    agent: input.agent,
  });
  const found = checkedInfo(info, input);
  const unavailable = runtimeRefusal(found.agent);
  if (unavailable) throw new MoveError(unavailable, 409, "unsupported");
  const repos = await usableRepos(input.workspaceId);
  const repo = found.repoUrl
    ? repos.find((r) => r.repoUrl === normalizeRepoUrl(found.repoUrl!))
    : undefined;
  return { info: found, repos, repo };
}

/** What moving the session would do. Reads nothing of the conversation. */
export async function previewMove(input: MoveInput): Promise<LocalSessionMovePreview> {
  assertThisWorkspace(input);
  const existing = await openMove(input);
  const { info, repos, repo } = await inspect(input);
  return {
    agent: info.agent,
    sessionId: info.sessionId,
    hostName: input.host.name,
    dir: info.dir,
    size: info.size,
    live: info.live ?? null,
    remoteUrl: info.repoUrl ?? null,
    repoUrl: repo?.repoUrl ?? null,
    branch: repo ? await branchFor(repo, info) : null,
    machineBranch: info.branch ?? null,
    commit: info.commit ?? null,
    dirty: info.dirty,
    unpushedCommits: info.unpushedCommits,
    repos: repos.map((r) => r.repoUrl).sort(),
    ...(await signIn(input, info.agent, existing)),
    existing: existing && {
      sessionId: existing.id,
      lost: existing.movedFrom!.state === "lost",
      turns: await answeredTurns(existing.id),
      machineChanged: !!existing.movedFrom!.size && existing.movedFrom!.size !== info.size,
    },
  };
}

/** Whose sign-in the pod session's turns will use, found the way a turn finds it. */
async function signIn(
  { userId, workspaceId }: MoveInput,
  agent: LocalClaimAgent,
  existing: Session | null,
): Promise<Pick<LocalSessionMovePreview, "signIn" | "signInMachine">> {
  const found = await defaultSignIn(
    agent,
    workspaceId,
    userId,
    // A session shared since may not borrow a machine's; a new one isn't shared.
    existing ? { sessionId: existing.id } : "job",
  );
  if (!found) return { signIn: null };
  return "machine" in found
    ? { signIn: "machine", signInMachine: found.machine }
    : { signIn: found.owner };
}

async function answeredTurns(sessionId: string): Promise<number> {
  const [{ turns }] = await db
    .select({ turns: count() })
    .from(sessionChatTurns)
    .where(and(eq(sessionChatTurns.sessionId, sessionId), eq(sessionChatTurns.state, "completed")));
  return turns;
}

/**
 * Start the pod session and copy the conversation into it. Resolves once the
 * session exists (`movedFrom.state` says how the copy goes). A session
 * already moved is returned as it is, as `reused`, unless its pod lost the
 * conversation: then it is copied into that same session again.
 */
export async function moveSession(
  input: MoveInput & {
    /** One of the workspace's repos; null for none; unset: the one its folder has. */
    repoUrl?: string | null;
  },
): Promise<{ session: Session; reused: boolean }> {
  assertThisWorkspace(input);
  const existing = await openMove(input);
  if (existing && existing.movedFrom!.state !== "lost") return { session: existing, reused: true };
  const { info, repos, repo: matched } = await inspect(input);
  const { host } = input;
  if (info.live)
    throw new MoveError(
      `That session still looks open on ${host.name}: ${info.live}. Close it there first, then try again.`,
      409,
      "session_live",
    );
  const movedFrom: SessionMovedFrom = {
    hostId: host.id,
    hostName: host.name,
    agent: info.agent,
    sessionId: info.sessionId,
    dir: info.dir,
    state: "copying",
    copyId: randomUUID(),
    machineBranch: info.branch ?? null,
    machineCommit: info.commit ?? null,
    dirty: info.dirty,
    unpushedCommits: info.unpushedCommits,
  };
  if (existing) return copyAgain(input, existing, { ...movedFrom, again: true }, info.size);
  let repo = matched;
  if (input.repoUrl === null) repo = undefined;
  else if (input.repoUrl !== undefined || !matched) {
    const wanted = input.repoUrl === undefined ? undefined : normalizeRepoUrl(input.repoUrl);
    repo = repos.find((r) => r.repoUrl === wanted);
    if (!repo)
      throw new MoveError(
        wanted
          ? "That repo isn't one of this workspace's a pod session can use"
          : info.repoUrl
            ? `This workspace has no repo a pod session can use for ${info.repoUrl}. Pick one, or move it without a repo.`
            : "The session's folder has no git remote. Pick a repo, or move it without one.",
        409,
        "no_repo",
        repos.map((r) => r.repoUrl).sort(),
      );
  }
  // The machine's branch means nothing in another repo.
  const branch = repo
    ? repo === matched
      ? await branchFor(repo, info)
      : (repo.defaultBranch ?? "main")
    : undefined;

  const id = newWorkId();
  // Held before the row exists, so the recovery sweep never takes it for an orphan.
  await acquireLease(leaseKey(movedFrom.copyId), LEASE_TTL_MS);
  try {
    await createSession({
      id,
      movedFrom,
      repoUrl: repo?.repoUrl,
      repoBranch: branch,
      agentRuntime: info.agent,
      userId: input.userId ?? undefined,
      workspaceId: input.workspaceId,
      // The folder's name, never the conversation's title.
      title: `${basename(info.dir)} from ${host.name}`.slice(0, 200),
    });
  } catch (err) {
    await releaseLease(leaseKey(movedFrom.copyId)).catch(() => {});
    if (isUniqueViolation(err)) {
      const winner = await openMove(input);
      if (winner) return { session: winner, reused: true };
    }
    throw err;
  }
  return start((await getSession(id))!, movedFrom, info.size);
}

function start(session: Session, movedFrom: SessionMovedFrom, size: number) {
  const { hostId, agent } = movedFrom;
  logger.info({ sessionId: session.id, hostId, agent }, "session move: started");
  void copyConversation(session, movedFrom, size).catch((err) =>
    logger.error({ err, sessionId: session.id }, "session move: could not settle"),
  );
  return { session, reused: false };
}

/** Its pod lost the conversation: the same session, repo and branch get a new copy of it. */
async function copyAgain(
  input: MoveInput,
  existing: Session,
  movedFrom: SessionMovedFrom,
  size: number,
) {
  await acquireLease(leaseKey(movedFrom.copyId), LEASE_TTL_MS);
  const [session] = await db
    .update(interactiveSessions)
    .set({ movedFrom })
    .where(
      and(
        eq(interactiveSessions.id, existing.id),
        eq(interactiveSessions.state, "active"),
        sql`${interactiveSessions.movedFrom}->>'state' = 'lost'`,
      ),
    )
    .returning();
  if (session) return start(session, movedFrom, size);
  await releaseLease(leaseKey(movedFrom.copyId)).catch(() => {});
  // Someone's other click got there first, or the session was ended.
  const winner = await openMove(input);
  if (winner) return { session: winner, reused: true };
  throw new MoveError("The pod session was ended. Try again.", 409, "changed");
}

/** Where the pod runs the session's agent. */
export const sessionCwd = (session: Pick<Session, "repoUrl" | "worktreePath">) =>
  session.repoUrl ? POOLED_CHECKOUT_DIR : session.worktreePath!;

async function copyConversation(session: Session, from: SessionMovedFrom, size: number) {
  let handle: ContainerHandle | undefined;
  let exportId: string | undefined;
  const cwd = sessionCwd(session);
  const request = { sessionId: from.sessionId, agent: from.agent };
  try {
    const held = await withLease(
      leaseKey(from.copyId),
      async (signal) => {
        /** Before each part: it is still this person's machine, folder and session. */
        const check = async () => {
          signal.throwIfAborted();
          const host = await getHost(from.hostId);
          if (!host || !canAccessHost(host, session.userId) || !isDirAllowed(host, from.dir))
            throw new MoveError("The machine no longer shares this session", 409);
          if ((host.workspaceId ?? null) !== session.workspaceId)
            throw new MoveError("The machine is now paired with another workspace", 409);
          const current = await getSession(session.id);
          if (current?.state !== "active") throw new MoveError("The session was ended", 409);
        };
        const repo = await sessionRepo(session);
        const pod = await sessionPod(session, repo, "turn");
        handle = podHandle(pod);
        if (session.repoUrl) {
          try {
            await prepareSessionShell(session, handle);
          } catch (err) {
            logger.warn({ err, sessionId: session.id }, "session move: checkout failed");
            throw new MoveError(
              "Could not check the repo out. Check the branch and Optio's access to the repo.",
              409,
            );
          }
        }
        const commit = session.repoUrl ? await checkedOutCommit(handle, cwd) : null;
        await check();
        const opened = await ask(from.hostId, { op: "open", ...request });
        exportId = opened.exportId;
        // The machine may have written to it since it was described.
        size = opened.info?.size ?? size;
        if (!exportId || !Number.isSafeInteger(size) || size <= 0)
          throw new MoveError("The machine sent no conversation", 502);
        if (size > LOCAL_SESSION_EXPORT_MAX_BYTES)
          throw new MoveError("This conversation is too large to move", 409);
        const read = async (offset: number) => {
          await check();
          const part = await ask(from.hostId, { op: "read", ...request, exportId, offset });
          return {
            data: Buffer.from(part.dataB64 ?? "", "base64"),
            sha256: part.done ? (part.sha256 ?? "") : undefined,
          };
        };
        await seedTranscript(handle, { from, size, cwd, read });
        const entries: LocalTranscriptEntry[] = [];
        for (let offset = 0, done = false; !done && offset < HISTORY_MAX;) {
          await check();
          const page = await ask(from.hostId, {
            op: "history",
            ...request,
            exportId,
            offset,
          });
          if (!Array.isArray(page.entries) || !page.entries.length) break;
          offset += page.entries.length;
          entries.push(...sanitizeTranscriptEntries(page.entries));
          done = page.done === true;
        }
        await finishCopy(session, { ...from, state: "ready", commit, size }, entries);
        return true;
      },
      { ttlMs: LEASE_TTL_MS },
    );
    if (!held) throw new Error("lease lost");
    logger.info({ sessionId: session.id }, "session move: copied");
  } catch (err) {
    logger.warn({ err, sessionId: session.id }, "session move: failed");
    await failMove(
      session.id,
      from.copyId,
      err instanceof MoveError ? errorMessage(err) : "Could not copy the conversation to the pod.",
      handle,
    );
  } finally {
    if (exportId)
      await ask(from.hostId, { op: "close", ...request, exportId }).catch(() => undefined);
  }
}

/** Run a command in the pod and collect the last of what it prints. */
async function podCommand(
  handle: ContainerHandle,
  command: string[],
  opts: {
    until?: RegExp;
    feed?: (stdin: NodeJS.WritableStream) => Promise<void>;
    timeoutMs?: number;
  } = {},
): Promise<string> {
  const exec = await getRuntime().exec(handle, command, { tty: false });
  let timer: NodeJS.Timeout | undefined;
  let out = "";
  let expire!: () => void;
  /** From when everything has been sent; each part before that has its own limit. */
  const startClock = () => {
    timer = setTimeout(expire, opts.timeoutMs ?? SEED_TIMEOUT_MS);
    timer.unref();
  };
  try {
    const finished = new Promise<string>((resolve, reject) => {
      expire = () => reject(new Error("The pod did not answer"));
      exec.stdout.on("data", (chunk) => {
        out = (out + String(chunk)).slice(-1000);
        if (opts.until?.test(out)) resolve(out);
      });
      exec.stdout.once("end", () => resolve(out));
      for (const stream of [exec.stdin, exec.stdout, exec.stderr]) stream.on("error", reject);
      exec.stderr.resume();
    });
    // A pod that stops early settles `finished` first; the feed is abandoned.
    const sent = (opts.feed?.(exec.stdin) ?? Promise.resolve()).then(startClock);
    return await Promise.race([finished, sent.then(() => finished)]);
  } finally {
    clearTimeout(timer);
    exec.close();
  }
}

async function checkedOutCommit(handle: ContainerHandle, cwd: string): Promise<string | null> {
  const out = await podCommand(handle, ["git", "-C", cwd, "rev-parse", "HEAD"]);
  return out.match(/\b[0-9a-f]{40,64}\b/)?.[0] ?? null;
}

async function seedTranscript(
  handle: ContainerHandle,
  input: {
    from: SessionMovedFrom;
    size: number;
    cwd: string;
    read: (offset: number) => Promise<{ data: Buffer; sha256?: string }>;
  },
) {
  const { from, size, cwd, read } = input;
  let stopped = false;
  const feed = async (stdin: NodeJS.WritableStream) => {
    const write = (part: Buffer | string) =>
      new Promise<void>((resolve, reject) =>
        stdin.write(part, (err) => (err ? reject(err) : resolve())),
      );
    for (let offset = 0; !stopped;) {
      const { data, sha256 } = await read(offset);
      offset += data.length;
      if (!data.length || offset > size || (sha256 !== undefined) !== (offset === size))
        throw new MoveError("The session changed while it was being copied", 409);
      if (!stopped) await write(data);
      if (sha256 !== undefined) {
        if (!/^[0-9a-f]{64}$/.test(sha256)) throw new MoveError("The copy arrived damaged", 502);
        return write(sha256);
      }
    }
  };
  try {
    const out = await podCommand(handle, seedTranscriptCommand({ ...from, size, cwd }), {
      until: /OPTIO_TRANSCRIPT_(READY|FAILED \w+)\s/,
      feed,
    });
    if (!out.includes(TRANSCRIPT_READY)) throw new Error(`pod: ${out.trim().slice(-100)}`);
  } finally {
    stopped = true;
  }
}

/** An exec into a pod that is gone may never even open. */
async function answeredWithin<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The pod did not answer")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function removeTranscript(handle: ContainerHandle, from: SessionMovedFrom, cwd: string) {
  await answeredWithin(
    REMOVE_TIMEOUT_MS,
    podCommand(handle, removeTranscriptCommand({ ...from, cwd }), {
      timeoutMs: REMOVE_TIMEOUT_MS,
    }),
  ).catch((err) => logger.warn({ err }, "session move: could not remove the copy from the pod"));
}

/** The conversation so far, for the chat view, and the session is ready for its first message. */
async function finishCopy(
  session: Session,
  movedFrom: SessionMovedFrom,
  entries: LocalTranscriptEntry[],
) {
  // Someone's own conversation, stored where it wasn't before: always mask tokens.
  const redactor = new Redactor(new Map(), true);
  const latest = session.createdAt.getTime();
  let room = HISTORY_MAX_BYTES;
  // The newest that fit.
  const rows = entries
    .slice(-HISTORY_MAX)
    .reverse()
    .flatMap((e) => {
      if (e.kind !== "text" || !e.text.trim()) return [];
      if (e.role !== "user" && e.role !== "assistant") return [];
      const said = stripNul(redactor.redact(e.text));
      const type = e.role === "user" ? "user_message" : "text";
      const content = type === "text" ? said + "\n" : said;
      const metadata = { frame: { type, content }, movedFrom: true };
      room -= Buffer.byteLength(content) + Buffer.byteLength(JSON.stringify(metadata));
      if (room < 0) return [];
      const at = Date.parse(e.at ?? "");
      return [
        {
          sessionId: session.id,
          stream: "stdout",
          logType: type,
          content,
          metadata,
          timestamp: new Date(Number.isNaN(at) ? latest : Math.min(at, latest)),
        },
      ];
    });
  rows.reverse();
  // The chat reads by time first: keep the order they came in.
  for (let i = rows.length - 2; i >= 0; i--)
    if (rows[i].timestamp > rows[i + 1].timestamp) rows[i].timestamp = rows[i + 1].timestamp;
  await db.transaction(async (tx) => {
    const [ready] = await tx
      .update(interactiveSessions)
      // What was recorded of an earlier copy says nothing about this one's total.
      .set({ movedFrom, agentSessionId: movedFrom.sessionId, conversationUsage: null })
      .where(
        and(
          eq(interactiveSessions.id, session.id),
          eq(interactiveSessions.state, "active"),
          copyIs(movedFrom.copyId, "copying"),
        ),
      )
      .returning({ id: interactiveSessions.id });
    if (!ready) throw new MoveError("The session was ended", 409);
    if (movedFrom.again) {
      // The machine's conversation as it is now, above what was said here.
      await tx
        .delete(sessionChatEvents)
        .where(
          and(
            eq(sessionChatEvents.sessionId, session.id),
            sql`${sessionChatEvents.metadata}->>'movedFrom' = 'true'`,
          ),
        );
    }
    for (let i = 0; i < rows.length; i += 200)
      await tx.insert(sessionChatEvents).values(rows.slice(i, i + 200));
  });
}

const copyIs = (copyId: string, state: SessionMovedFrom["state"]) =>
  and(
    sql`${interactiveSessions.movedFrom}->>'copyId' = ${copyId}`,
    sql`${interactiveSessions.movedFrom}->>'state' = ${state}`,
  );

/**
 * Take what was copied out of the pod, say why, and end the session: it
 * never got its conversation. One that had it before stays, still `lost`.
 *
 * In that order, under the copy's own lease: until the copy is gone the
 * session is still `copying`, so nobody can start another, and a server that
 * dies here leaves a row the next sweep finds. Only for the copy that is
 * still the session's own: another server may have failed this one already.
 */
async function failMove(sessionId: string, copyId: string, error: string, pod?: ContainerHandle) {
  await withLease(
    leaseKey(copyId),
    async () => {
      const session = await getSession(sessionId);
      const from = session?.movedFrom;
      if (!from || from.copyId !== copyId || from.state !== "copying") return;
      const handle = pod ?? (await boundSessionPod(session).then(podHandle, () => undefined));
      if (handle) await removeTranscript(handle, from, sessionCwd(session));
      const [failed] = await db
        .update(interactiveSessions)
        .set({
          movedFrom: sql`${interactiveSessions.movedFrom} || jsonb_build_object(
            'state', CASE WHEN ${interactiveSessions.movedFrom} ? 'again' THEN 'lost' ELSE 'failed' END,
            'error', ${error}::text)`,
        })
        .where(and(eq(interactiveSessions.id, sessionId), copyIs(copyId, "copying")))
        .returning();
      if (failed?.state === "active" && failed.movedFrom!.state === "failed")
        await endSession(sessionId);
    },
    { ttlMs: LEASE_TTL_MS },
  );
}

/** The pod doesn't have the conversation, or the CLI can't go on with it. */
export async function markMoveLost(sessionId: string, copyId: string, error: string) {
  await db
    .update(interactiveSessions)
    .set({
      movedFrom: sql`${interactiveSessions.movedFrom} || jsonb_build_object('state', 'lost', 'error', ${error}::text)`,
    })
    .where(and(eq(interactiveSessions.id, sessionId), copyIs(copyId, "ready")));
}

/**
 * Fails the copies no live instance is making (their lease missing or
 * expired), and deletes what they left in the pod. Never restarted: the
 * person asks again. Also ends a session whose copy failed just before its
 * server went. Runs with `recoverSessionTurns`, at boot and on the
 * housekeeping sweep.
 */
export async function recoverSessionMoves(): Promise<number> {
  const rows = await db.execute<{ id: string; copy_id: string; state: string }>(sql`
    SELECT s."id", s."moved_from"->>'copyId' AS "copy_id", s."moved_from"->>'state' AS "state"
    FROM "interactive_sessions" AS s
    WHERE (s."moved_from"->>'state' = 'copying'
        OR (s."moved_from"->>'state' = 'failed' AND s."state" = 'active'))
      AND NOT EXISTS (
        SELECT 1 FROM "leases" AS l
        WHERE l."key" = 'session-move:' || (s."moved_from"->>'copyId') AND l."expires_at" > now()
      )
    LIMIT ${RECOVER_MAX}`);
  await Promise.all(
    rows.map((row) =>
      answeredWithin(
        2 * REMOVE_TIMEOUT_MS,
        row.state === "failed"
          ? endSession(row.id).then(() => undefined)
          : failMove(
              row.id,
              row.copy_id,
              "Optio restarted while the conversation was being copied. Move it again.",
            ),
      ).catch((err) =>
        logger.warn({ err, sessionId: row.id }, "session move: could not recover it"),
      ),
    ),
  );
  return rows.length;
}

/** For a turn: the session once its conversation is in the pod. */
export async function settledMove<S extends Session>(
  session: S,
  cancelled: () => Promise<boolean>,
): Promise<S> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  for (;;) {
    const current = await getSession(session.id);
    const from = current?.movedFrom;
    if (from?.state === "failed" || from?.state === "lost")
      throw new Error(from.error ?? "The conversation is not in the pod.");
    if (!from || current.state !== "active") throw new Error("Session is not active");
    if (from.state === "ready") return { ...session, ...current };
    if (await cancelled()) throw new Error("Session turn cancelled before startup.");
    if (Date.now() > deadline)
      throw new Error("The conversation is still being copied. Try again in a few minutes.");
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** The agent has read the first message after the move, and what it says about the pod. */
export async function markMoveContinued(sessionId: string, copyId: string) {
  await db
    .update(interactiveSessions)
    .set({ movedFrom: sql`${interactiveSessions.movedFrom} || '{"continued":true}'::jsonb` })
    .where(and(eq(interactiveSessions.id, sessionId), copyIs(copyId, "ready")));
}
