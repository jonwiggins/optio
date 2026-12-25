/**
 * Where message board text has been. Anyone on a board can write a post, so
 * whatever has taken one in may be repeating somebody else's instructions: a
 * conversation, a persistent agent, a run, or work one of those created.
 *
 * - `expose` records it (`board_exposed_work`), before the text is handed over.
 * - `exposure` answers for ids found in a result: `unknown` when nothing in it
 *   can be placed, which callers treat as a yes.
 *
 * Agents registered on any account's board, and pod sessions with a board
 * identity, count without a record. A record is never taken back: clearing a
 * conversation keeps its pod, and files can hold what a post said.
 */
import { randomUUID } from "node:crypto";
import { inArray, sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import {
  boardExposedWork,
  interactiveSessions,
  localTerminals,
  persistentAgents,
  persistentAgentTurns,
  prReviewRuns,
  prReviews,
  promptTemplates,
  sessionChatTurns,
  sessionPrs,
  taskDependencies,
  taskPrs,
  workDefinitions,
  workRuns,
} from "../db/schema.js";
import { withWorkIds } from "../db/work-id.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import { requireVisible } from "./controller-access.js";
import { boardRegistrations, boardScopes } from "./motepost.js";

type Db = Pick<typeof db, "insert">;
type Exposure = "yes" | "no" | "unknown";

const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;
/** Past this many pieces of work, or steps back, the answer is yes. */
const MAX_IDS = 5000;
const MAX_STEPS = 50;

/**
 * Every table that holds work, and the columns that name other work it took
 * text from or carries on. A new link belongs here, or the text is lost at it:
 * board-exposure.test.ts fails on a column that is neither here nor explained.
 */
export const WORK = (): { table: PgTable & { id: AnyPgColumn }; links: AnyPgColumn[] }[] => [
  { table: interactiveSessions, links: [] },
  { table: sessionChatTurns, links: [sessionChatTurns.sessionId] },
  { table: persistentAgents, links: [persistentAgents.promptTemplateId] },
  { table: persistentAgentTurns, links: [persistentAgentTurns.agentId] },
  {
    table: workRuns,
    links: [
      workRuns.workId,
      workRuns.parentTaskId,
      workRuns.localTerminalId,
      workRuns.workflowRunId,
    ],
  },
  { table: workDefinitions, links: [workDefinitions.promptTemplateId] },
  {
    table: localTerminals,
    links: [
      localTerminals.resumedFromTerminalId,
      // The same conversation: the older terminal's history shows it too.
      localTerminals.resumedByTerminalId,
      localTerminals.blueprintId,
      localTerminals.taskId,
      localTerminals.workflowRunId,
    ],
  },
  { table: prReviews, links: [] },
  { table: prReviewRuns, links: [prReviewRuns.prReviewId] },
  { table: promptTemplates, links: [] },
];

/** Tables whose rows join one piece of work (`to`) to another it builds on (`from`). */
export const JOINS = (): { to: AnyPgColumn; from: AnyPgColumn }[] => [
  { to: taskDependencies.taskId, from: taskDependencies.dependsOnTaskId },
];

/** Without a board configured there is no board text to follow. */
export const boardConfigured = () => !!process.env.OPTIO_MOTEPOST_CONFIG;

function idsIn(value: unknown): string[] {
  const found = (JSON.stringify(value) ?? "").match(UUID) ?? [];
  return [...new Set(found.map((id) => id.toLowerCase()))];
}

/** One step: the work among `ids`, and the work each piece came from. */
async function step(ids: string[]) {
  const own = new Set<string>();
  const from = new Set<string>();
  const found = await Promise.all([
    ...WORK().map(async ({ table, links }) => {
      const rows = await db
        .select({
          id: sql<string>`${table.id}`,
          from: sql<(string | null)[]>`jsonb_build_array(${sql.join(links, sql`, `)})`,
        })
        .from(table)
        .where(inArray(table.id, ids));
      for (const row of rows) own.add(row.id);
      return rows.flatMap((r) => r.from);
    }),
    ...JOINS().map(async (join) =>
      (
        await db
          .select({ from: sql<string>`${join.from}` })
          .from(join.from.table)
          .where(inArray(join.to, ids))
      ).map((r) => r.from),
    ),
    prAuthors(ids),
  ]);
  for (const id of found.flat()) if (id) from.add(id);
  return { own, from };
}

/** One spelling of a pull request's URL, whatever page of it was linked. */
const prKey = (url: AnyPgColumn | string) =>
  sql`coalesce(substring(lower(${url}::text) FROM '^.*?/(?:pull|pulls|merge_requests|pull-requests)/[0-9]+'), lower(rtrim(${url}::text, '/')))`;

/** The runs and sessions whose pull request these reviews read. */
async function prAuthors(ids: string[]) {
  const rows = await db.execute<{ id: string }>(sql`
    WITH reviewed AS (
      SELECT ${prKey(prReviews.prUrl)} AS url FROM ${prReviews} WHERE ${inArray(prReviews.id, ids)}
    )
    SELECT ${workRuns.id} AS id FROM ${workRuns}
      WHERE ${prKey(workRuns.prUrl)} IN (SELECT url FROM reviewed)
    UNION SELECT ${taskPrs.taskId} FROM ${taskPrs}
      WHERE ${prKey(taskPrs.url)} IN (SELECT url FROM reviewed)
    UNION SELECT ${sessionPrs.sessionId} FROM ${sessionPrs}
      WHERE ${prKey(sessionPrs.prUrl)} IN (SELECT url FROM reviewed)`);
  return rows.map((r) => r.id);
}

/**
 * All the work `ids` lead back to, over any number of steps; null when there
 * is too much of it to follow. `known` is whether any id was work at all.
 */
async function trace(ids: string[]) {
  const seen = new Set(ids);
  let known = false;
  let next = ids;
  for (let steps = 0; next.length; steps++) {
    if (steps === MAX_STEPS || seen.size > MAX_IDS) return null;
    const { own, from } = await step(next);
    known ||= own.size > 0;
    next = [...from].filter((id) => !seen.has(id));
    for (const id of next) seen.add(id);
  }
  return { known, all: [...seen] };
}

/** Is any of this work on a board: a session with a board identity, or anyone's registered agent? */
async function onBoard(ids: string[]) {
  const sessions = await db
    .select({ settings: interactiveSessions.settings })
    .from(interactiveSessions)
    .where(inArray(interactiveSessions.id, ids));
  if (sessions.some((s) => !!s.settings?.motePostAddress)) return true;
  const named = new Set(ids);
  for (const scope of await boardScopes())
    if ((await boardRegistrations(scope)).some((r) => named.has(r.id))) return true;
  return false;
}

async function recorded(ids: string[], authored = false) {
  if (!ids.length) return false;
  const rows = await db
    .select({ authored: boardExposedWork.authored })
    .from(boardExposedWork)
    .where(inArray(boardExposedWork.id, ids));
  return rows.some((r) => !authored || r.authored);
}

/**
 * Whether the work named by `ids`, or anything it came from, has taken in
 * board text. With `authored`, only whether something that had was the author
 * of its name and settings.
 */
export async function exposure(ids: string[], authored = false): Promise<Exposure> {
  if (!ids.length) return "unknown";
  const found = await trace(ids);
  if (!found || (await recorded(found.all, authored))) return "yes";
  // A registration that can't be read is no proof the agent isn't on a board.
  if (!authored && found.known && (await onBoard(found.all).catch(() => true))) return "yes";
  return found.known ? "no" : "unknown";
}

/** A conversation's own record, for what it may do without asking. */
export const conversationExposed = (sessionId: string) => recorded([sessionId]);

export async function expose(
  ids: string[],
  { authored = false, tx = db }: { authored?: boolean; tx?: Db } = {},
) {
  if (!ids.length) return;
  await tx
    .insert(boardExposedWork)
    .values(ids.map((id) => ({ id, authored })))
    .onConflictDoUpdate({
      target: boardExposedWork.id,
      set: { authored: sql`${boardExposedWork.authored} OR excluded.authored` },
    });
}

/** Rows one call may create. Creating more is refused (db/work-id.ts). */
const RESERVED = 8;

/**
 * Run a write by something that has taken in board text. What it changes and
 * what it creates is recorded first, so if that fails, nothing is written.
 */
export async function writeExposed<T>(
  principal: ControllerPrincipal,
  tool: string,
  args: { id?: unknown; prUrl?: unknown },
  call: () => Promise<T>,
): Promise<T> {
  // Only these set the text a listing shows.
  const authored = /^(create|update|set|run)_/.test(tool);
  const ids = Array.from({ length: RESERVED }, () => randomUUID());
  await expose([...ids, ...(await changeable(principal, args))], { authored });
  const result = await withWorkIds(ids, call, async (unused) => {
    // Nothing has these ids, so leaving one behind does no harm.
    await db
      .delete(boardExposedWork)
      .where(inArray(boardExposedWork.id, unused))
      .catch(() => {});
  });
  // Rows that were given an id some other way.
  const touched = idsIn([args.id, result]);
  if (touched.length) await expose([...(await step(touched)).own], { authored });
  return result;
}

/** The work a write names, if this caller can see it: nobody marks other people's. */
async function changeable(principal: ControllerPrincipal, args: { id?: unknown; prUrl?: unknown }) {
  const visible = (
    rows: { id: string; workspaceId: string | null; ownerUserId: string | null }[],
  ) =>
    rows.filter((row) => {
      try {
        requireVisible(principal, row);
        return true;
      } catch {
        return false;
      }
    });
  const ids = idsIn(args.id);
  const none = sql<string | null>`NULL`;
  const owned = [workRuns, workDefinitions, persistentAgents, promptTemplates].map((t) =>
    db
      .select({ id: t.id, workspaceId: t.workspaceId, ownerUserId: t.ownerUserId })
      .from(t)
      .where(inArray(t.id, ids)),
  );
  const personal = [interactiveSessions, localTerminals].map((t) =>
    db
      .select({ id: t.id, workspaceId: t.workspaceId, ownerUserId: t.userId })
      .from(t)
      .where(inArray(t.id, ids)),
  );
  // Launching a review again reuses the pull request's review.
  const review = db
    .select({ id: prReviews.id, workspaceId: prReviews.workspaceId, ownerUserId: none })
    .from(prReviews)
    .where(
      typeof args.prUrl === "string"
        ? sql`${prKey(prReviews.prUrl)} = ${prKey(args.prUrl)}`
        : inArray(prReviews.id, ids),
    );
  return visible((await Promise.all([...owned, ...personal, review])).flat()).map((r) => r.id);
}

/** Tools that list or describe the installation and return no agent's output. */
const LISTINGS = new Set([
  "context",
  "list_work",
  "list_agents",
  "list_prompts",
  "list_repos",
  "list_machines",
  "list_triggers",
  "get_environment",
  "get_models",
  "plan_instance_update",
  "get_instance_update",
]);

/**
 * The one place that decides whether a controller read handed over board text,
 * from what it returned (with the ids it was asked about). A tool that isn't a
 * listing counts unless the work it returned is known and never took any in.
 */
export async function returnedBoardText(tool: string, args: unknown, result: unknown) {
  if (!boardConfigured()) return false;
  const listing = LISTINGS.has(tool);
  const found = await exposure(idsIn([args, result]), listing);
  return listing ? found === "yes" : found !== "no";
}

/** Has the sender of an inter-agent message (`senderId`) taken in board text? */
export async function senderExposed(senderId: string | null | undefined) {
  if (!boardConfigured()) return false;
  const slug = /^agent:([^/]+)\/(.+)$/.exec(senderId ?? "");
  if (!slug) return (await exposure(idsIn(senderId ?? ""))) !== "no";
  const { getPersistentAgentBySlug } = await import("./persistent-agent-service.js");
  const agent = await getPersistentAgentBySlug(slug[1] === "default" ? null : slug[1], slug[2]);
  return !agent || (await exposure([agent.id])) !== "no";
}
