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
import { inArray, sql } from "drizzle-orm";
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
  workDefinitions,
  workRuns,
} from "../db/schema.js";
import { boardRegistrations, boardScopes } from "./motepost.js";

type Db = Pick<typeof db, "insert">;
type Exposure = "yes" | "no" | "unknown";

const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;
/** Past this many ids nothing is looked up, and the answer is `unknown`. */
const MAX_IDS = 5000;

/** Without a board configured there is no board text to follow. */
export const boardConfigured = () => !!process.env.OPTIO_MOTEPOST_CONFIG;

export function idsIn(value: unknown): string[] {
  const found = (JSON.stringify(value) ?? "").match(UUID) ?? [];
  return [...new Set(found.map((id) => id.toLowerCase()))];
}

/** The work among `ids`, and what each piece came from (its agent, session, definition, prompt). */
async function place(ids: string[]) {
  const own = new Set<string>();
  const from = new Set<string>();
  const agents = new Set<string>();
  let boardSession = false;
  if (!ids.length) return { own, from, agents, boardSession };
  const [
    sessions,
    turns,
    people,
    agentTurns,
    runs,
    definitions,
    terminals,
    reviews,
    rounds,
    texts,
  ] = await Promise.all([
    db
      .select({ id: interactiveSessions.id, settings: interactiveSessions.settings })
      .from(interactiveSessions)
      .where(inArray(interactiveSessions.id, ids)),
    db
      .select({ id: sessionChatTurns.id, a: sessionChatTurns.sessionId })
      .from(sessionChatTurns)
      .where(inArray(sessionChatTurns.id, ids)),
    db
      .select({ id: persistentAgents.id, a: persistentAgents.promptTemplateId })
      .from(persistentAgents)
      .where(inArray(persistentAgents.id, ids)),
    db
      .select({ id: persistentAgentTurns.id, agentId: persistentAgentTurns.agentId })
      .from(persistentAgentTurns)
      .where(inArray(persistentAgentTurns.id, ids)),
    db
      .select({
        id: workRuns.id,
        a: workRuns.workId,
        b: workRuns.parentTaskId,
        c: workRuns.localTerminalId,
      })
      .from(workRuns)
      .where(inArray(workRuns.id, ids)),
    db
      .select({ id: workDefinitions.id, a: workDefinitions.promptTemplateId })
      .from(workDefinitions)
      .where(inArray(workDefinitions.id, ids)),
    db
      .select({
        id: localTerminals.id,
        a: localTerminals.resumedFromTerminalId,
        b: localTerminals.blueprintId,
        c: localTerminals.taskId,
        d: localTerminals.workflowRunId,
      })
      .from(localTerminals)
      .where(inArray(localTerminals.id, ids)),
    db.select({ id: prReviews.id }).from(prReviews).where(inArray(prReviews.id, ids)),
    db
      .select({ id: prReviewRuns.id, a: prReviewRuns.prReviewId })
      .from(prReviewRuns)
      .where(inArray(prReviewRuns.id, ids)),
    db
      .select({ id: promptTemplates.id })
      .from(promptTemplates)
      .where(inArray(promptTemplates.id, ids)),
  ]);
  boardSession = sessions.some((s) => !!s.settings?.motePostAddress);
  for (const row of people) agents.add(row.id);
  for (const row of agentTurns) agents.add(row.agentId);
  for (const { id, ...parents } of [
    ...sessions.map((s) => ({ id: s.id })),
    ...turns,
    ...people,
    ...agentTurns,
    ...runs,
    ...definitions,
    ...terminals,
    ...reviews,
    ...rounds,
    ...texts,
  ]) {
    own.add(id);
    for (const parent of Object.values(parents)) if (typeof parent === "string") from.add(parent);
  }
  return { own, from, agents, boardSession };
}

/** Is one of these agents on a board, whoever's account registered it? */
async function onBoard(agents: Set<string>) {
  if (!agents.size) return false;
  for (const scope of await boardScopes())
    if ((await boardRegistrations(scope)).some((r) => agents.has(r.id))) return true;
  return false;
}

async function recorded(ids: Iterable<string>, authored = false) {
  const list = [...ids];
  if (!list.length) return false;
  const rows = await db
    .select({ authored: boardExposedWork.authored })
    .from(boardExposedWork)
    .where(inArray(boardExposedWork.id, list));
  return rows.some((r) => !authored || r.authored);
}

/**
 * Whether the work named by `ids` has taken in board text. With `authored`,
 * only whether something that had was the author of its name and settings.
 */
export async function exposure(ids: string[], authored = false): Promise<Exposure> {
  if (ids.length > MAX_IDS) return "unknown";
  const found = await place(ids);
  if (await recorded([...found.own, ...found.from], authored)) return "yes";
  if (!authored) {
    if (found.boardSession) return "yes";
    // A registration that can't be read is no proof the agent isn't on a board.
    if (await onBoard(found.agents).catch(() => true)) return "yes";
  }
  return found.own.size ? "no" : "unknown";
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

/** Of `ids`, the ones that are work. Leaves out people, workspaces and repos. */
export const workAmong = async (ids: string[]) => [...(await place(ids)).own];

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
