/**
 * "On this machine": the Claude Code and Codex sessions a paired machine
 * has, including ones started outside Optio. The daemon reads them from the
 * agents' own files and answers one page at a time (`session-list`), with
 * only the sessions that ran inside the folders it shares; this checks what
 * came back and marks the sessions Optio already has. Nothing is stored:
 * titles live on the machine. Resuming one is a claim, unchanged
 * (local-claim-service.ts).
 *
 * See docs/optio-local.md, "The sessions on a machine".
 */
import {
  CLAIM_SESSION_ID_RE,
  type LocalDaemonMessage,
  type LocalMachineSession,
  type LocalMachineSessionQuery,
  type LocalMachineSessionWork,
  type LocalMachineSessionsResponse,
} from "@optio/shared";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { localTerminals } from "../db/schema.js";
import { HostRequests } from "./local-host-requests.js";
import { isDirAllowed, type LocalHostRow } from "./local-host-service.js";
import * as relay from "./local-relay.js";

/** The daemon stops reading after a few seconds, but may have another listing before this one. */
const REQUEST_TIMEOUT_MS = 20_000;
const PAGE_MAX = 50;

type ListResult = Extract<LocalDaemonMessage, { type: "session-list-result" }>;

export class SessionListError extends Error {
  constructor(
    message: string,
    readonly status: 409 | 502 | 504,
    readonly details?: "offline" | "unsupported",
  ) {
    super(message);
  }
}

const requests = new HostRequests<ListResult>({
  timeoutMs: REQUEST_TIMEOUT_MS,
  timeoutError: () => new SessionListError("The machine did not answer in time", 504),
  offlineError: () => new SessionListError("The machine is offline", 409, "offline"),
});

/** A daemon answered. Ignored unless the request is pending for that same host. */
export function deliverSessionListResult(hostId: string, msg: ListResult): boolean {
  return requests.deliver(hostId, msg);
}

export async function listMachineSessions(
  host: LocalHostRow,
  userId: string | null,
  query: LocalMachineSessionQuery,
): Promise<LocalMachineSessionsResponse> {
  const caps = await relay.hostCapabilities(host.id);
  if (!caps) {
    throw new SessionListError(
      `${host.name} is offline — start \`optio local up\` on it to see its sessions`,
      409,
      "offline",
    );
  }
  if (!caps.listSessions) {
    throw new SessionListError(
      `${host.name}'s Optio CLI can't list its sessions yet — update it and restart \`optio local up\``,
      409,
      "unsupported",
    );
  }
  const { page, error } = await requests.ask(host.id, (requestId) => ({
    type: "session-list",
    requestId,
    query,
  }));
  if (error || !Array.isArray(page?.sessions)) {
    throw new SessionListError(error?.slice(0, 500) || "The machine sent no list", 502);
  }
  const titlesHidden = page.titlesHidden === true;
  const sessions = page.sessions
    .slice(0, PAGE_MAX)
    .map((s) => checked(s, titlesHidden))
    .filter((s) => s !== null && isDirAllowed(host, s.dir)) as LocalMachineSession[];
  const work = await workOf(host.id, userId, sessions);
  return {
    sessions: sessions.map((s) => ({ ...s, work: work.get(s.sessionId) ?? null })),
    nextCursor: typeof page.nextCursor === "string" ? page.nextCursor : null,
    hiddenCount: count(page.hiddenCount),
    missingCount: count(page.missingCount),
    unverifiedCount: count(page.unverifiedCount),
    titlesHidden,
    ...(titlesHidden ? { titlesCommand: text(page.titlesCommand, 300) } : {}),
  };
}

/** Null when the machine keeps the count to itself. */
const count = (n: unknown) =>
  n === null ? null : Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : 0;
const text = (v: unknown, max: number) =>
  typeof v === "string" && v ? v.slice(0, max) : undefined;

/** A row as the daemon should have sent it, field by field; null when it isn't one. */
function checked(s: LocalMachineSession, titlesHidden: boolean): LocalMachineSession | null {
  const at = new Date(s?.lastActivityAt);
  if (
    !s ||
    !["claude-code", "codex"].includes(s.agent) ||
    typeof s.sessionId !== "string" ||
    !CLAIM_SESSION_ID_RE.test(s.sessionId) ||
    typeof s.dir !== "string" ||
    s.dir.length > 1000 ||
    Number.isNaN(at.getTime())
  )
    return null;
  return {
    agent: s.agent,
    sessionId: s.sessionId,
    dir: s.dir,
    branch: text(s.branch, 200),
    title: titlesHidden ? undefined : text(s.title, 400),
    lastActivityAt: at.toISOString(),
    open: s.open === true,
    live: text(s.live, 300),
    ...(s.openUnknown === true ? { openUnknown: true } : {}),
    ...(s.scripted === true ? { scripted: true } : {}),
  };
}

/**
 * The caller's terminal for each session Optio already has on this machine:
 * the open one when there is one, else the latest that ran it. A resume that
 * never started names the session only in its spec, and doesn't count.
 */
async function workOf(
  hostId: string,
  userId: string | null,
  sessions: LocalMachineSession[],
): Promise<Map<string, LocalMachineSessionWork>> {
  const found = new Map<string, LocalMachineSessionWork>();
  if (!sessions.length) return found;
  const ids = sessions.map((s) => s.sessionId);
  const ran = sql<string>`lower(${localTerminals.agentSessionId})`;
  const resumes = sql<string>`lower(${localTerminals.spec}->>'resumeSessionId')`;
  const live = inArray(localTerminals.state, ["pending", "launching", "running"]);
  const rows = await db
    .selectDistinctOn([sql`coalesce(${ran}, ${resumes})`], {
      id: localTerminals.id,
      title: localTerminals.title,
      state: localTerminals.state,
      sessionId: sql<string>`coalesce(${ran}, ${resumes})`,
    })
    .from(localTerminals)
    .where(
      and(
        eq(localTerminals.hostId, hostId),
        userId ? eq(localTerminals.userId, userId) : isNull(localTerminals.userId),
        or(
          inArray(ran, ids),
          and(isNull(localTerminals.agentSessionId), inArray(resumes, ids), live),
        ),
      ),
    )
    .orderBy(sql`coalesce(${ran}, ${resumes})`, desc(live), desc(localTerminals.createdAt));
  for (const { sessionId, ...row } of rows) found.set(sessionId, row);
  return found;
}
