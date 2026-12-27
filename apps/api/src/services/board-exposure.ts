/**
 * Where message board text has been. Anyone on a board can write a post, so
 * whatever has taken one in may be repeating somebody else's instructions: a
 * conversation, a persistent agent, a run, or work one of those created.
 *
 * - `expose` records it (`board_exposed_work`), before the text is handed over.
 * - `exposure` answers for ids found in a result: `unknown` when nothing in it
 *   can be placed, which callers treat as a yes.
 *
 * Agents registered on any account's board, pod sessions with a board identity,
 * and sessions moved from a machine that Optio has no record of there count
 * without a record. A record is never taken back: clearing a
 * conversation keeps its pod, and files can hold what a post said.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "../db/client.js";
import {
  agentTeamMembers,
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
  workflowTriggers,
  workRuns,
} from "../db/schema.js";
import { prUrlKey } from "../db/pr-url-key.js";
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
export const JOINS = (): { to: AnyPgColumn; from: AnyPgColumn; where?: SQL }[] => {
  const m = agentTeamMembers;
  // Asked to run a person's own work again, an agent put none of its text in it.
  const made = eq(m.takenOn, false);
  return [
    { to: taskDependencies.taskId, from: taskDependencies.dependsOnTaskId },
    { to: m.childId, from: m.parentId, where: made },
    { to: m.runId, from: m.parentId, where: made },
    // A report names the member, whose text is that of its work.
    { to: m.id, from: m.childId },
    { to: m.id, from: m.runId },
  ];
};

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
          .where(and(inArray(join.to, ids), join.where))
      ).map((r) => r.from),
    ),
    prAuthors(ids),
    sameConversation(ids),
  ]);
  for (const id of found.flat()) if (id) from.add(id);
  return { own, from };
}

/** The agent CLI's own id of the conversation these terminals hold, or were asked to go on with. */
const heldBy = () => sql`lower(${localTerminals.agentSessionId})`;
const continuedBy = () => sql`lower(${localTerminals.spec}->>'resumeSessionId')`;
const movedFrom = () => sql`lower(${interactiveSessions.movedFrom}->>'sessionId')`;

/**
 * A CLI conversation can go on in another terminal, or be moved to a pod. Its
 * own id is the only thing they all share, so it counts as a piece of work:
 * `noteConversation` marks it when its terminal lets go of it.
 */
async function sameConversation(ids: string[]) {
  const named = await Promise.all([
    db
      .select({ id: sql<string | null>`${heldBy()}` })
      .from(localTerminals)
      .where(inArray(localTerminals.id, ids)),
    db
      .select({ id: sql<string | null>`${continuedBy()}` })
      .from(localTerminals)
      .where(inArray(localTerminals.id, ids)),
    db
      .select({ id: sql<string | null>`${movedFrom()}` })
      .from(interactiveSessions)
      .where(and(inArray(interactiveSessions.id, ids), isNotNull(interactiveSessions.movedFrom))),
  ]);
  const keys = idsIn(named.flat().map((r) => r.id));
  if (!keys.length) return [];
  const terminals = await db
    .select({ id: localTerminals.id })
    .from(localTerminals)
    .where(or(inArray(heldBy(), keys), inArray(continuedBy(), keys)));
  return [...keys, ...terminals.map((t) => t.id)];
}

/**
 * A terminal's CLI starts another conversation, or the terminal is deleted:
 * the conversation it held keeps what it read.
 */
export async function noteConversation(terminalId: string, held: string | null, next?: string) {
  if (!boardConfigured() || (!held && !next) || (await exposure([terminalId])) === "no") return;
  await expose(idsIn([held, next]));
}

/**
 * Sessions moved from a machine where Optio never saw them run, or no longer
 * has a record of it: nobody can say what they took in there.
 */
async function movedUnseen(ids: string[]) {
  const [row] = await db
    .select({ id: interactiveSessions.id })
    .from(interactiveSessions)
    .where(
      and(
        inArray(interactiveSessions.id, ids),
        isNotNull(interactiveSessions.movedFrom),
        sql`NOT EXISTS (SELECT 1 FROM ${localTerminals}
          WHERE lower("local_terminals"."agent_session_id") = lower("interactive_sessions"."moved_from"->>'sessionId')
            OR lower("local_terminals"."spec"->>'resumeSessionId') = lower("interactive_sessions"."moved_from"->>'sessionId'))`,
      ),
    )
    .limit(1);
  return !!row;
}

/** The runs and sessions whose pull request these reviews read. */
async function prAuthors(ids: string[]) {
  const reviewed = await db
    .select({ key: sql<string>`${prUrlKey(prReviews.prUrl)}` })
    .from(prReviews)
    .where(inArray(prReviews.id, ids));
  if (!reviewed.length) return [];
  // Known values, so each lookup goes through its index (db/pr-url-key.ts).
  const keys = [...new Set(reviewed.map((r) => r.key))];
  const found = await Promise.all([
    db
      .select({ id: workRuns.id })
      .from(workRuns)
      .where(and(isNotNull(workRuns.prUrl), inArray(prUrlKey(workRuns.prUrl), keys))),
    db
      .select({ id: taskPrs.taskId })
      .from(taskPrs)
      .where(inArray(prUrlKey(taskPrs.url), keys)),
    db
      .select({ id: sessionPrs.sessionId })
      .from(sessionPrs)
      .where(inArray(prUrlKey(sessionPrs.prUrl), keys)),
  ]);
  return found.flat().map((r) => r.id);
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
  if (await movedUnseen(ids)) return true;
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
  { authored = false, tx = db, callId }: { authored?: boolean; tx?: Db; callId?: string } = {},
) {
  if (!ids.length) return;
  await tx
    .insert(boardExposedWork)
    .values(ids.map((id) => ({ id, authored, callId })))
    .onConflictDoUpdate({
      target: [boardExposedWork.id, boardExposedWork.callId],
      set: { authored: sql`${boardExposedWork.authored} OR excluded.authored` },
    });
}

/** Rows one call may create. Creating more is refused (db/work-id.ts). */
const RESERVED = 8;
/** What `start_team` creates for each member: its work, a run of it, and one to spare. */
const PER_MEMBER = 3;

/** Writes that carry no text into the work they name. Any tool not here marks it. */
const TEXTLESS = new Set([
  "set_work_enabled",
  "set_schedule",
  // Parameters go to the run it starts, which is marked as new work.
  "run_work",
  "control_agent",
  "control_session",
  "control_review",
  "stop_team",
  "delete_work",
  "delete_schedule",
  "delete_trigger",
  "delete_prompt",
  "merge_pr",
]);

/** Writes whose text is read with the work itself; no listing shows it. */
const UNLISTED = new Set([
  "send_message",
  "send_session_message",
  "send_review_message",
  // Marks each member it reaches as the message is stored.
  "message_team",
  "write_task_comment",
  "control_run",
  "update_review",
]);

type Args = Record<string, unknown>;

/** Where a write's text ends up: nowhere, in the work it names, or in what listings show too. */
function textOf(tool: string, args: Args): "none" | "unlisted" | "listed" {
  if (TEXTLESS.has(tool)) return "none";
  if (tool === "control_run" && !args.prompt) return "none";
  if (tool === "write_task_comment" && args.action === "delete") return "none";
  if (tool === "create_trigger" || tool === "update_trigger") {
    const {
      type,
      config = {},
      paramMapping,
    } = (args.trigger ?? args.changes ?? {}) as {
      type?: string;
      config?: Args;
      paramMapping?: Args;
    };
    // Parameters of every run it starts, so their titles may repeat them.
    if (paramMapping && Object.keys(paramMapping).length) return "listed";
    // A schedule is checked to be one. Other settings are free text, which
    // only matches events: it reaches no prompt or title.
    const plain = type === "schedule" ? ["cronExpression", "timezone"] : [];
    return Object.keys(config).every((key) => plain.includes(key)) ? "none" : "unlisted";
  }
  return UNLISTED.has(tool) ? "unlisted" : "listed";
}

/**
 * Run a write by something that has taken in board text. The work it writes
 * text into and the work it creates are recorded first, so if that fails,
 * nothing is written. Work it only starts, pauses or schedules took in
 * nothing: a shared Job isn't marked because one marked conversation ran it.
 */
export async function writeExposed<T>(
  principal: ControllerPrincipal,
  tool: string,
  args: Args,
  call: () => Promise<T>,
): Promise<T> {
  const text = textOf(tool, args);
  let authored = text === "listed" || (tool === "run_work" && (await titledByParams(args)));
  const ids = Array.from(
    { length: RESERVED + (Array.isArray(args.members) ? args.members.length * PER_MEMBER : 0) },
    () => randomUUID(),
  );
  await expose(ids, { authored });
  const existing = text === "none" ? [] : await changeable(principal, args);
  const callId = randomUUID();
  // Launching a pull request's review again adds nothing to the old one's name.
  await expose(existing, { authored: authored && tool !== "create_review", callId });
  const before = await versions(existing);
  const result = await withWorkIds(ids, call, async (unused) => {
    // Nothing has these ids, so leaving one behind does no harm.
    await db
      .delete(boardExposedWork)
      .where(inArray(boardExposedWork.id, unused))
      .catch(() => {});
  }).catch(async (err: unknown) => {
    // Refused with nothing saved (a name already taken, say): the work is as it
    // was. Any other write has a mark of its own, and any doubt keeps this one.
    if (/^(create|update)_/.test(tool) && tool !== "create_review" && refused(err))
      await unmark(callId, existing, before).catch(() => {});
    throw err;
  });
  // The Job may have been given such a title in between.
  authored ||= tool === "run_work" && (await titledByParams(args));
  // Rows that were given an id some other way, and work named by another name.
  const spared = new Set(text === "none" ? idsIn(args) : []);
  const touched = idsIn([text === "none" ? null : [args.id, args.to], result]).filter(
    (id) => !spared.has(id),
  );
  if (touched.length)
    await expose([...(await step(touched)).own], {
      authored: authored && tool !== "create_review",
    });
  return result;
}

/** Was the write turned down, rather than lost on the way to an answer? */
function refused(err: unknown) {
  const { status, code, cause } = err as {
    status?: number;
    code?: unknown;
    cause?: { code?: unknown };
  };
  // Class 23: the database refused it for a constraint, such as a unique name.
  return (Number(status) >= 400 && Number(status) < 500) || /^23/.test(String(cause?.code ?? code));
}

/** Which version of each of these rows, and of its triggers, is stored. */
async function versions(ids: string[]) {
  const found = new Map<string, string>();
  if (!ids.length) return found;
  const rows = await Promise.all(
    [workDefinitions, persistentAgents, promptTemplates, prReviews].map((t) =>
      db
        .select({
          id: t.id,
          // Every committed change to a row gives it another xmin.
          version: sql<string>`concat(${t}.xmin, ' ', (
            SELECT string_agg(concat(g.id, ' ', g.xmin), ' ' ORDER BY g.id)
            FROM ${workflowTriggers} g WHERE g.target_id = ${t}.id))`,
        })
        .from(t)
        .where(inArray(t.id, ids)),
    ),
  );
  for (const row of rows.flat()) found.set(row.id, row.version);
  return found;
}

/** Take back a failed call's marks on work that is still exactly as it was. */
async function unmark(callId: string, ids: string[], before: Map<string, string>) {
  const now = await versions(ids);
  const same = ids.filter((id) => before.has(id) && before.get(id) === now.get(id));
  if (same.length)
    await db
      .delete(boardExposedWork)
      .where(and(eq(boardExposedWork.callId, callId), inArray(boardExposedWork.id, same)));
}

/** Do the parameters of this run end up in its title, which listings show? */
async function titledByParams(args: Args) {
  if (!args.params || !Object.keys(args.params).length) return false;
  const [work] = await db
    .select({ title: workDefinitions.runTitle })
    .from(workDefinitions)
    .where(inArray(workDefinitions.id, idsIn(args.id)));
  return !!work?.title?.includes("{{");
}

/** The work a write names, if this caller can see it: nobody marks other people's. */
async function changeable(principal: ControllerPrincipal, args: Args) {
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
  const ids = idsIn([args.id, args.to]);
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
        ? sql`${prUrlKey(prReviews.prUrl)} = ${prUrlKey(args.prUrl)}`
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
  "get_environment",
  "get_models",
  "plan_instance_update",
  "get_instance_update",
]);

/** Team tools name the member every piece of text is from, so with no name there is no text. */
const NAMES_AUTHORS = new Set(["team_status", "wait_for_team"]);

/**
 * The one place that decides whether a controller read handed over board text,
 * from what it returned (with the ids it was asked about). A tool that isn't a
 * listing counts unless the work it returned is known and never took any in.
 */
export async function returnedBoardText(tool: string, args: unknown, result: unknown) {
  // A member's report hands back nothing but a receipt.
  if (!boardConfigured() || tool === "report") return false;
  const listing = LISTINGS.has(tool);
  const ids = idsIn([args, result]);
  if (!ids.length && NAMES_AUTHORS.has(tool)) return false;
  const found = await exposure(ids, listing);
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
