/**
 * Claim a session started outside Optio: someone ran `claude` or `codex` in
 * their own terminal, and now wants that conversation in Optio — to watch
 * and chat with from the web and the apps. They paste its resume key; this
 * asks the machine's daemon where the session lives (`session-lookup`, a
 * read-only look at the agent's own transcripts there), then opens it as an
 * ordinary Optio Local agent terminal running `claude --resume <id>` /
 * `codex resume <id>` in the directory the session ran in.
 *
 * The transcript never leaves the machine for this: the daemon answers with
 * the agent, directory, and activity status. The resumed CLI reads its own
 * files as it always does. The directory must be one the machine shares
 * with Optio (its allowlist), checked by the daemon and again here and at
 * spawn. A session that still looks open in another terminal is refused.
 *
 * See docs/optio-local.md, "Claim a session started outside Optio".
 */
import { newWorkId } from "../db/work-id.js";
import {
  CLAIM_SESSION_ID_RE,
  type LocalAgentPermissionMode,
  type LocalClaimAgent,
  type LocalClaimableSession,
  type LocalDaemonMessage,
} from "@optio/shared";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { localTerminals } from "../db/schema.js";
import { logger } from "../logger.js";
import { runtimeRefusal } from "./feature-guard.js";
import { HostRequests } from "./local-host-requests.js";
import { isDirAllowed, type LocalHostRow } from "./local-host-service.js";
import * as relay from "./local-relay.js";
import {
  createTerminal,
  getTerminal,
  resumeTerminal,
  type LocalTerminalRow,
} from "./local-terminal-service.js";

/** Reading process tables (`ps`, `lsof`) can take the daemon a few seconds. */
const REQUEST_TIMEOUT_MS = 15_000;

type LookupResult = Extract<LocalDaemonMessage, { type: "session-lookup-result" }>;

/** Why a claim can't go ahead: the status, a code clients branch on, and what the machine found. */
export class ClaimError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 504,
    readonly details?:
      | "invalid_id"
      | "offline"
      | "unsupported"
      | "not_found"
      | "outside_allowlist"
      | "dir_missing"
      | "session_live",
    readonly session?: LocalClaimableSession,
  ) {
    super(message);
  }
}

const requests = new HostRequests<LookupResult>({
  timeoutMs: REQUEST_TIMEOUT_MS,
  timeoutError: () => new ClaimError("The machine did not answer in time", 504),
  offlineError: () => new ClaimError("The machine is offline", 409, "offline"),
});

/** A daemon answered. Ignored unless the request is pending for that same host. */
export function deliverSessionLookupResult(hostId: string, msg: LookupResult): boolean {
  return requests.deliver(hostId, msg);
}

export interface ClaimInput {
  host: LocalHostRow;
  userId: string | null;
  workspaceId: string | null;
  sessionId: string;
  /** Look only for this agent's session (from the pasted command, or picked). */
  agent?: LocalClaimAgent;
  title?: string;
  permissionMode?: LocalAgentPermissionMode;
  model?: string;
  effort?: string;
}

/**
 * Ask the machine where the session is. Throws ClaimError for anything the
 * caller should show.
 */
async function findSession(
  host: LocalHostRow,
  sessionId: string,
  agent?: LocalClaimAgent,
): Promise<LocalClaimableSession> {
  const caps = await relay.hostCapabilities(host.id);
  if (!caps) {
    throw new ClaimError(
      `${host.name} is offline — start \`optio local up\` on it to claim a session there`,
      409,
      "offline",
    );
  }
  if (!caps.claimSessions) {
    throw new ClaimError(
      `${host.name}'s Optio CLI can't claim sessions yet — update it and restart \`optio local up\``,
      409,
      "unsupported",
    );
  }
  const result = await requests.ask(host.id, (requestId) => ({
    type: "session-lookup",
    requestId,
    sessionId,
    ...(agent ? { agent } : {}),
  }));
  if (result.error || !result.session) {
    const code = result.code ?? "not_found";
    const message = result.error ?? "The machine found no such session";
    throw new ClaimError(
      code === "not_found" ? `${message} (${host.name})` : message,
      code === "not_found" ? 404 : 400,
      code,
      result.session && locationOnly(result.session),
    );
  }
  if (result.session.sessionId !== sessionId || (agent && agent !== result.session.agent)) {
    throw new ClaimError("The machine returned a different session", 404, "not_found");
  }
  const { agent: foundAgent, cwd, dir, lastActivityAt, live } = result.session;
  return { agent: foundAgent, sessionId, cwd, dir, lastActivityAt, live };
}

function locationOnly({ sessionId, agent, cwd }: LocalClaimableSession) {
  return { sessionId, agent, cwd };
}

function checkReuse(row: LocalTerminalRow, input: ClaimInput) {
  const spec = row.spec as { permissionMode?: LocalAgentPermissionMode; agent?: string };
  if (
    row.userId !== input.userId ||
    (input.permissionMode &&
      input.permissionMode !== (spec.permissionMode ?? "bypassPermissions")) ||
    (input.agent && input.agent !== spec.agent)
  ) {
    throw new ClaimError(
      "This session is already open with different settings. Close it first.",
      409,
      "session_live",
    );
  }
  return row;
}

/**
 * Claim the session as a new agent terminal on `host`. A session Optio
 * already has open there is returned instead (`reused`); one an exited
 * Optio terminal ran is resumed from that terminal, so it keeps its place
 * and history in the lists.
 */
export async function claimSession(
  input: ClaimInput,
): Promise<{ terminal: LocalTerminalRow; reused: boolean; session?: LocalClaimableSession }> {
  const sessionId = input.sessionId.trim().toLowerCase();
  if (!CLAIM_SESSION_ID_RE.test(sessionId)) {
    throw new ClaimError("That is not a Claude Code or Codex session id", 400, "invalid_id");
  }
  const { host } = input;
  const known = await knownTerminals(host.id, sessionId);
  // Already open in Optio (or waiting for its machine): that is the claim.
  const open = known.find((t) => ["pending", "launching", "running"].includes(t.state));
  if (open) return { terminal: checkReuse(open, input), reused: true };
  const session = await findSession(host, sessionId, input.agent);
  const dir = session.dir;
  if (!dir || !isDirAllowed(host, dir)) {
    throw new ClaimError(
      `The session ran in ${session.cwd}, which this machine doesn't share with Optio`,
      400,
      "outside_allowlist",
      locationOnly(session),
    );
  }

  // The agent the machine found may be one this deployment turned off.
  const unavailable = runtimeRefusal(session.agent);
  if (unavailable) throw new ClaimError(unavailable, 400, "unsupported", locationOnly(session));
  if (session.live) {
    throw new ClaimError(
      `That session still looks open on ${host.name}: ${session.live}. Close it there first, then try again.`,
      409,
      "session_live",
      locationOnly(session),
    );
  }

  // Optio ran this session before (and it has ended): pick it up from there.
  const previous = known.find(
    (t) =>
      t.userId === input.userId &&
      t.agentSessionId?.toLowerCase() === sessionId &&
      t.dir === dir &&
      (t.spec as { agent?: string }).agent === session.agent,
  );
  if (previous) {
    const latest = (await getTerminal(previous.id)) ?? previous;
    if (!latest.resumedByTerminalId) {
      const { terminal, reused } = await resumeTerminal(latest, input);
      if (reused) checkReuse(terminal, input);
      logger.info(
        { hostId: host.id, terminalId: terminal.id, agent: session.agent },
        "local: claimed a session Optio ran before",
      );
      return { terminal, reused, session };
    }
  }

  const id = newWorkId();
  const terminal = await createTerminal({
    id,
    host,
    userId: input.userId,
    workspaceId: input.workspaceId,
    dir,
    spec: {
      kind: "agent",
      agent: session.agent,
      resumeSessionId: sessionId,
      claimSession: true,
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
    },
    // Titles outlive retention. Never copy a transcript-derived label here.
    title: input.title?.trim() || undefined,
    // A session the person brought in by hand: it always starts, and goes
    // quiet on exit like any session they opened.
    spawnedBy: "manual",
  });
  if (terminal.id !== id) return { terminal: checkReuse(terminal, input), reused: true };
  logger.info(
    { hostId: host.id, terminalId: terminal.id, agent: session.agent },
    "local: claimed a session started outside Optio",
  );
  return { terminal, reused: false, session };
}

/** Terminals on the host that ran or resume this session, newest first. */
async function knownTerminals(hostId: string, sessionId: string): Promise<LocalTerminalRow[]> {
  return db
    .select()
    .from(localTerminals)
    .where(
      and(
        eq(localTerminals.hostId, hostId),
        or(
          sql`lower(${localTerminals.agentSessionId}) = ${sessionId}`,
          sql`lower(${localTerminals.spec}->>'resumeSessionId') = ${sessionId}`,
        ),
      ),
    )
    .orderBy(desc(localTerminals.createdAt))
    .limit(20);
}
