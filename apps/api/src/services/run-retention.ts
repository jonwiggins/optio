/**
 * Retention for what finished work leaves behind (docs/log-retention.md).
 *
 * Off by default: run logs, transcripts and prompts are kept until someone
 * deletes the run, as before. A deployment admin sets a number of days on
 * Settings → Access → Run retention, unless the deployment's config sets it
 * (`OPTIO_RUN_LOG_RETENTION_DAYS`, Helm `retention.runLogsDays`), which then
 * wins (`RUN_RETENTION`, a `DeploymentLimit` in deployment-settings.ts).
 * The setting is deployment-wide: every workspace, private rows included.
 * With N days set, the housekeeping tick (workers/sweep-worker.ts, every
 * 30 s on one replica) removes, for work that finished more than N days ago:
 *
 * - the rows of its logs and transcripts: `task_logs` (tasks, Job runs,
 *   PR-review runs, persistent-agent turns), the messages sent to a task,
 *   an interactive session's chat events, a PR review's chat, a persistent
 *   agent's processed inbox, an Optio Local terminal's transcript, its
 *   subagents' transcripts and summaries, and its final screen;
 * - the text of its prompts and results, on rows that stay: a run's prompt,
 *   result summary, error, review comments and Job output; a review run's
 *   prompt, result and error; a turn's prompt, wake payload, summary and
 *   error; a session's first prompt and turn prompts; a terminal's preview,
 *   launch prompt, rendered command and display copy.
 *
 * The run rows themselves (title, state, times, cost and tokens), the state
 * history, the usage numbers and the audit trail stay: they say what ran and
 * what it cost, not what it read or printed. A Job run's `params` stay too:
 * retrying it renders its prompt from them again.
 *
 * "Finished" is a terminal state with its end time past the cutoff, and no
 * agent recorded as started; queued, running and waiting work is never
 * touched, nor is a session that is still active, a run whose PR is still
 * open, or a run whose outcome is unknown (`recovery_required`: it waits for
 * someone to inspect it), nor the Local terminal of a run that isn't
 * finished, nor a review's chat while its PR is open. Each step deletes or clears at most
 * `RETENTION_BATCH` rows per tick, so locks stay short and a large backlog
 * drains over a few ticks; once a pass finds nothing left it rests for
 * `RETENTION_REST_MS`.
 *
 * A repo task whose prompt was cleared never runs again: every way back to
 * `queued` (retry, redo, resume, force-restart, a chat message, bulk retry,
 * Slack, the controller and the PR panel) goes through `transitionTask` or
 * `forceRedoTask`, which refuse it with `RunPrunedError`, and the task worker
 * fails one that reached the queue anyway rather than start an agent on an
 * empty prompt.
 */
import { sql, type SQL } from "drizzle-orm";
import { db } from "../db/client.js";
import { logger } from "../logger.js";
import { isLimitValue, limitPolicy, type DeploymentLimit } from "./deployment-settings.js";

/** Rows one step deletes or clears per tick. */
export const RETENTION_BATCH = 1000;
/** After a pass that found nothing more, the next one waits this long. */
const RETENTION_REST_MS = 60 * 60 * 1000;
const DAY_MS = 86_400_000;

let warnedInvalid = false;

/**
 * Retention in days (null keeps everything). A non-empty environment value
 * always pins this limit, even 0 or a malformed value, both of which turn
 * pruning off. Warn once about a malformed value without logging its contents.
 */
export const RUN_RETENTION: DeploymentLimit = {
  key: "retention.runLogDays",
  env: "OPTIO_RUN_LOG_RETENTION_DAYS",
  configWins: true,
  min: 1,
  max: 36_500,
  onInvalidEnv() {
    if (warnedInvalid) return;
    warnedInvalid = true;
    logger.warn(
      `OPTIO_RUN_LOG_RETENTION_DAYS must be a whole number of days from 1 to ${RUN_RETENTION.max}, or 0 to disable pruning. Keeping run logs.`,
    );
  },
};

/** The retention in force now (null: off). A setting that can't be read is off. */
export async function runRetentionDays(): Promise<number | null> {
  return (await limitPolicy(RUN_RETENTION)).value;
}

// ── What "finished before the cutoff" means, per kind ──────────────────────

/**
 * A row of the runs table (tasks and Job runs), alias `t`. A run whose PR is
 * still open is still watched (the reconciler may resume it with the PR's
 * review), so it isn't finished yet; nor is one whose outcome is unknown
 * (`recovery_required`), which is kept whole for someone to inspect.
 */
const finishedRun = (cutoff: Date, alias = "t") => {
  const t = sql.raw(alias);
  return sql`
  ${t}.state IN ('completed', 'failed', 'cancelled')
  AND COALESCE(${t}.completed_at, ${t}.updated_at) < ${cutoff.toISOString()}::timestamptz
  AND ${t}.exec_state IS DISTINCT FROM 'started'
  AND ${t}.recovery_required IS NOT TRUE
  AND (${t}.pr_url IS NULL OR ${t}.pr_state IN ('merged', 'closed'))
  AND NOT EXISTS (
    SELECT 1 FROM task_prs tp
    WHERE tp.task_id = ${t}.id AND tp.url IS DISTINCT FROM ${t}.pr_url
      AND tp.state NOT IN ('merged', 'closed')
  )`;
};

/** A run (alias `t`) the "run prompts" step already cleared and marked. */
const markedRun = sql`t.metadata -> 'retention' ->> 'prunedAt' IS NOT NULL`;

/** A PR-review run, alias `r`. */
const finishedReviewRun = (cutoff: Date) => sql`
  r.state IN ('completed', 'failed', 'cancelled')
  AND COALESCE(r.completed_at, r.updated_at) < ${cutoff.toISOString()}::timestamptz
  AND r.exec_state IS DISTINCT FROM 'started'`;

/** A persistent agent's turn, alias `p`. */
const finishedTurn = (cutoff: Date) => sql`
  p.finished_at IS NOT NULL
  AND p.finished_at < ${cutoff.toISOString()}::timestamptz
  AND p.exec_state IS DISTINCT FROM 'started'`;

/** An interactive session, alias `s`. */
const endedSession = (cutoff: Date) => sql`
  s.state = 'ended' AND s.ended_at IS NOT NULL
  AND s.ended_at < ${cutoff.toISOString()}::timestamptz`;

/**
 * An Optio Local terminal, alias `lt`, that ended before the cutoff and that
 * no run still needs: a terminal executing a Repo Task or Job run
 * (`task_id` / `workflow_run_id`, set when the run is dispatched to the
 * machine) goes only once that run is finished by `finishedRun` too. A
 * task waiting on its PR, needing attention or needing recovery keeps its
 * terminal whole. A resumed chat (`resumeTerminal`) carries no run link of
 * its own. Follow `resumed_from_terminal_id` all the way to the original
 * run. UNION stops on a repeated link even if the lineage has a cycle.
 * A run whose row is gone no longer holds the terminal.
 */
const endedTerminal = (cutoff: Date) => sql`
  lt.state IN ('exited', 'error')
  AND COALESCE(lt.ended_at, lt.updated_at) < ${cutoff.toISOString()}::timestamptz
  AND NOT EXISTS (
    WITH RECURSIVE lineage (task_id, workflow_run_id, resumed_from) AS (
      SELECT lt.task_id, lt.workflow_run_id, lt.resumed_from_terminal_id
      UNION
      SELECT o.task_id, o.workflow_run_id, o.resumed_from_terminal_id
      FROM lineage l JOIN local_terminals o ON o.id = l.resumed_from
    )
    SELECT 1 FROM lineage l JOIN tasks lr ON lr.id IN (l.task_id, l.workflow_run_id)
    WHERE NOT COALESCE((${finishedRun(cutoff, "lr")}), false)
  )`;

/**
 * Match the exact generated title in either 40-character format, preserving
 * custom titles. PostgreSQL left counts code points. createTerminal's
 * JS slice(0, 40) counts UTF-16 units, two for a supplementary character.
 * A split surrogate was written as U+FFFD. Only the first 40 code points
 * can contribute to either prefix.
 */
const commandPrefix = sql`left(lt.spec->>'command', 40)`;
const commandTitleSuffix = sql`' · ' ||
  COALESCE(NULLIF(regexp_replace(rtrim(lt.dir, '/'), '^.*/', ''), ''), lt.dir)`;
const utf16CommandPrefix = sql`(
  SELECT string_agg(CASE
    WHEN units <= 40 THEN ch
    WHEN units = 41 AND ascii(ch) > 65535 THEN chr(65533)
    ELSE '' END, '' ORDER BY pos)
  FROM (
    SELECT ch, pos,
      sum(CASE WHEN ascii(ch) > 65535 THEN 2 ELSE 1 END) OVER (ORDER BY pos) AS units
    FROM string_to_table(${commandPrefix}, NULL) WITH ORDINALITY AS chars(ch, pos)
  ) prefix
)`;

/**
 * A PR review, alias `pr`, with no run of it still going, whose PR is known
 * to be merged or closed. Reviews don't record their PR's state, so it is
 * read from Optio's tasks on the same PR (their `pr_state` and `task_prs`);
 * the primary's state lives on tasks, not its stale task_prs duplicate.
 * All observations within this workspace must agree it was closed. No
 * evidence (bool_and returns NULL), unknown or reopened means keep it.
 */
const settledReview = (cutoff: Date) => sql`
  pr.state IN ('submitted', 'cancelled', 'failed')
  AND pr.updated_at < ${cutoff.toISOString()}::timestamptz
  AND NOT EXISTS (
    SELECT 1 FROM pr_review_runs r2
    WHERE r2.pr_review_id = pr.id AND r2.state IN ('queued', 'provisioning', 'running')
  )
  AND (
    SELECT bool_and(COALESCE(observation.state IN ('merged', 'closed'), false))
    FROM (
      SELECT pt.pr_state AS state FROM tasks pt
      WHERE pt.workspace_id IS NOT DISTINCT FROM pr.workspace_id AND pt.pr_url = pr.pr_url
      UNION ALL
      SELECT tp.state FROM task_prs tp JOIN tasks pt ON pt.id = tp.task_id
      WHERE pt.workspace_id IS NOT DISTINCT FROM pr.workspace_id AND tp.url = pr.pr_url
        AND tp.url IS DISTINCT FROM pt.pr_url
    ) observation
  )`;

type Step = (cutoff: Date, now: Date) => SQL;

/**
 * One statement per store. Each picks at most RETENTION_BATCH rows by key
 * in a subquery and returns one row per row it deleted or cleared. A
 * clearing step only picks rows that still hold something, so a pass
 * that has caught up selects nothing.
 *
 * A clearing step re-checks its predicate on the row it updates (the outer
 * WHERE), not only in the subquery: a retry that commits `queued` while the
 * statement waits for the row's lock then leaves the row alone (Postgres
 * re-evaluates the outer WHERE on the newest row version, never the
 * subquery). A run's prompt is cleared and marked first; its logs and
 * messages go only once it is marked, so a run whose logs are gone can't be
 * re-queued (the mark refuses it).
 */
const STEPS: Array<[string, Step]> = [
  [
    "run prompts",
    // A repo run's prompt is NOT NULL (tasks_repo_check): it becomes "".
    // The marker tells every way back to the queue that the run can't run again.
    (c, now) => sql`UPDATE tasks t SET
        prompt = CASE WHEN t.kind = 'repo' THEN '' ELSE NULL END,
        result_summary = NULL, error_message = NULL, pr_review_comments = NULL, output = NULL,
        metadata = (COALESCE(t.metadata, '{}'::jsonb) - 'resume')
          || jsonb_build_object('retention', jsonb_build_object('prunedAt', ${now.toISOString()}::text))
      WHERE t.id IN (
        SELECT t.id FROM tasks t WHERE ${finishedRun(c)}
          AND (COALESCE(t.prompt, '') <> '' OR t.result_summary IS NOT NULL
            OR t.error_message IS NOT NULL OR t.pr_review_comments IS NOT NULL
            OR t.output IS NOT NULL OR NOT (${markedRun}))
        LIMIT ${RETENTION_BATCH})
        AND ${finishedRun(c)}
      RETURNING 1`,
  ],
  [
    "run logs",
    (c) => sql`DELETE FROM task_logs WHERE id IN (
      SELECT l.id FROM task_logs l JOIN tasks t ON t.id = l.task_id
      WHERE ${markedRun} AND ${finishedRun(c)} LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    "review run logs",
    (c) => sql`DELETE FROM task_logs WHERE id IN (
      SELECT l.id FROM task_logs l JOIN pr_review_runs r ON r.id = l.pr_review_run_id
      WHERE ${finishedReviewRun(c)} LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    "turn logs",
    (c) => sql`DELETE FROM task_logs WHERE id IN (
      SELECT l.id FROM task_logs l JOIN persistent_agent_turns p ON p.id = l.persistent_agent_turn_id
      WHERE ${finishedTurn(c)} LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    "task messages",
    (c) => sql`DELETE FROM task_messages WHERE id IN (
      SELECT m.id FROM task_messages m JOIN tasks t ON t.id = m.task_id
      WHERE ${markedRun} AND ${finishedRun(c)} LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    "session chat events",
    (c) => sql`DELETE FROM session_chat_events WHERE id IN (
      SELECT e.id FROM session_chat_events e JOIN interactive_sessions s ON s.id = e.session_id
      WHERE ${endedSession(c)} LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    "review chat",
    (c) => sql`DELETE FROM pr_review_chat_messages WHERE id IN (
      SELECT m.id FROM pr_review_chat_messages m JOIN pr_reviews pr ON pr.id = m.pr_review_id
      WHERE ${settledReview(c)} LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    "agent inbox",
    (c) => sql`DELETE FROM persistent_agent_messages WHERE id IN (
      SELECT m.id FROM persistent_agent_messages m
      LEFT JOIN persistent_agent_turns p ON p.id = m.turn_id
      WHERE m.processed_at IS NOT NULL
        AND m.processed_at < ${c.toISOString()}::timestamptz
        AND (m.turn_id IS NULL OR (${finishedTurn(c)}))
      LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    // Mark first, including terminals with no preview or transcript yet. Writers
    // hold FOR SHARE on the terminal until their content commits: an earlier
    // write is removed below and a later write sees the mark and stops.
    // createTerminal may have used the command itself as a default title.
    "terminal content",
    (c, now) => sql`UPDATE local_terminals lt SET
        content_pruned_at = ${now.toISOString()}::timestamptz,
        preview = NULL, command = NULL,
        title = CASE WHEN lt.spec->>'kind' = 'command'
          AND (lt.title = ${commandPrefix} || ${commandTitleSuffix}
            OR lt.title = ${utf16CommandPrefix} || ${commandTitleSuffix})
          THEN 'Command' ELSE lt.title END,
        spec = lt.spec - 'prompt' - 'command'
      WHERE lt.id IN (
        SELECT lt.id FROM local_terminals lt
        WHERE lt.content_pruned_at IS NULL AND ${endedTerminal(c)}
        LIMIT ${RETENTION_BATCH})
        AND lt.content_pruned_at IS NULL AND ${endedTerminal(c)}
      RETURNING 1`,
  ],
  [
    "terminal transcripts",
    () => sql`DELETE FROM local_terminal_transcripts WHERE (terminal_id, seq) IN (
      SELECT x.terminal_id, x.seq FROM local_terminal_transcripts x
      JOIN local_terminals lt ON lt.id = x.terminal_id
      WHERE lt.content_pruned_at IS NOT NULL LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    // A Local terminal's subagents (Claude Code's Task tool): their
    // transcripts first, in batches, then the summaries left with none (a
    // summary's delete cascades to its entries, which must not be unbounded).
    "terminal subagent transcripts",
    () => sql`DELETE FROM local_subagent_entries WHERE (terminal_id, agent_id, seq) IN (
      SELECT x.terminal_id, x.agent_id, x.seq FROM local_subagent_entries x
      JOIN local_terminals lt ON lt.id = x.terminal_id
      WHERE lt.content_pruned_at IS NOT NULL LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    // What the subagents used stays: it is part of the session's total. It
    // moves onto the terminal, whole and once, before any summary goes (the
    // mark above already refuses new ones). A parent that reported nothing gets
    // zero turns, which readers take as no usage, and the epoch, so that a late
    // report of its own is still accepted.
    "terminal subagent usage",
    () => sql`UPDATE local_terminals lt SET usage = COALESCE(lt.usage, ${JSON.stringify({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      turns: 0,
      model: null,
      costUsd: null,
      updatedAt: new Date(0).toISOString(),
    })}::text::jsonb) || jsonb_build_object('subagents', COALESCE((
        SELECT jsonb_agg(x.summary->'usage' ORDER BY x.agent_id)
        FROM local_subagents x
        WHERE x.terminal_id = lt.id AND x.summary->>'usage' IS NOT NULL), '[]'::jsonb))
      WHERE lt.id IN (
        SELECT lt.id FROM local_terminals lt
        WHERE lt.content_pruned_at IS NOT NULL
          AND NOT COALESCE(lt.usage ? 'subagents', false)
          AND EXISTS (SELECT 1 FROM local_subagents x WHERE x.terminal_id = lt.id)
        LIMIT ${RETENTION_BATCH})
        AND NOT COALESCE(lt.usage ? 'subagents', false)
      RETURNING 1`,
  ],
  [
    "terminal subagents",
    () => sql`DELETE FROM local_subagents WHERE (terminal_id, agent_id) IN (
      SELECT x.terminal_id, x.agent_id FROM local_subagents x
      JOIN local_terminals lt ON lt.id = x.terminal_id
      WHERE lt.content_pruned_at IS NOT NULL
        AND lt.usage ? 'subagents'
        AND NOT EXISTS (
          SELECT 1 FROM local_subagent_entries e
          WHERE e.terminal_id = x.terminal_id AND e.agent_id = x.agent_id)
      LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    "terminal screens",
    () => sql`DELETE FROM local_terminal_snapshots WHERE terminal_id IN (
      SELECT x.terminal_id FROM local_terminal_snapshots x
      JOIN local_terminals lt ON lt.id = x.terminal_id
      WHERE lt.content_pruned_at IS NOT NULL LIMIT ${RETENTION_BATCH}) RETURNING 1`,
  ],
  [
    "review run prompts",
    (
      c,
    ) => sql`UPDATE pr_review_runs r SET prompt = NULL, result_summary = NULL, error_message = NULL
      WHERE r.id IN (
        SELECT r.id FROM pr_review_runs r WHERE ${finishedReviewRun(c)}
          AND (r.prompt IS NOT NULL OR r.result_summary IS NOT NULL OR r.error_message IS NOT NULL)
        LIMIT ${RETENTION_BATCH})
        AND ${finishedReviewRun(c)}
      RETURNING 1`,
  ],
  [
    "turn prompts",
    (c) => sql`UPDATE persistent_agent_turns p
      SET prompt_used = NULL, wake_payload = NULL, summary = NULL, error_message = NULL
      WHERE p.id IN (
        SELECT p.id FROM persistent_agent_turns p WHERE ${finishedTurn(c)}
          AND (p.prompt_used IS NOT NULL OR p.wake_payload IS NOT NULL
            OR p.summary IS NOT NULL OR p.error_message IS NOT NULL)
        LIMIT ${RETENTION_BATCH})
        AND ${finishedTurn(c)}
      RETURNING 1`,
  ],
  [
    "session turn prompts",
    (c) => sql`UPDATE session_chat_turns ct SET prompt = NULL
      WHERE ct.id IN (
        SELECT ct.id FROM session_chat_turns ct JOIN interactive_sessions s ON s.id = ct.session_id
        WHERE ${endedSession(c)} AND ct.prompt IS NOT NULL
        LIMIT ${RETENTION_BATCH})
        AND EXISTS (SELECT 1 FROM interactive_sessions s WHERE s.id = ct.session_id AND ${endedSession(c)})
      RETURNING 1`,
  ],
  [
    "session prompts",
    (c) => sql`UPDATE interactive_sessions s SET initial_prompt = ''
      WHERE s.id IN (
        SELECT s.id FROM interactive_sessions s WHERE ${endedSession(c)} AND s.initial_prompt <> ''
        LIMIT ${RETENTION_BATCH})
        AND ${endedSession(c)}
      RETURNING 1`,
  ],
];

/** When the next pass may start (this process; another replica starts at once). */
let restUntil = 0;
/** The retention the last pass ran with: a change ends the rest at once. */
let restDays: number | null = null;

/** Forget the rest period (tests). */
export function resetRetentionRest(): void {
  restUntil = 0;
  restDays = null;
}

/**
 * One retention step of the housekeeping tick: nothing when retention is
 * off or the last pass caught up less than RETENTION_REST_MS ago (with the
 * same retention); otherwise each store loses at most RETENTION_BATCH rows
 * of finished work older than the retention. Returns how many rows it
 * deleted or cleared. `days` defaults to the setting in force.
 */
export async function pruneRunData(now: Date = new Date(), days?: number | null): Promise<number> {
  const retention = days === undefined ? await runRetentionDays() : days;
  if (!isLimitValue(RUN_RETENTION, retention) || retention === 0) return 0;
  if (retention !== restDays) restUntil = 0;
  if (now.getTime() < restUntil) return 0;
  const cutoff = new Date(now.getTime() - retention * DAY_MS);
  let total = 0;
  let more = false;
  for (const [name, step] of STEPS) {
    const rows = await db.execute(step(cutoff, now));
    if (rows.length > 0) logger.debug({ store: name, rows: rows.length }, "Run retention");
    total += rows.length;
    if (rows.length >= RETENTION_BATCH) more = true;
  }
  restDays = retention;
  if (!more) restUntil = now.getTime() + RETENTION_REST_MS;
  return total;
}
