import { and, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { prReviewRuns, prReviews, workRuns } from "../db/schema.js";
import { logger } from "../logger.js";
import type { StreamRunInput } from "./run-attachment.js";
import { insertLog, logOwnerOf } from "./run-log-service.js";

const WARN_MS = 60_000;

function stopDelay(): number | undefined {
  const value = process.env.OPTIO_CLAUDE_RESULT_STOP_MS;
  if (!value || !/^[1-9]\d*$/.test(value)) return;
  const ms = Number(value);
  return ms >= 120_000 && ms <= 86_400_000 ? ms : undefined;
}

/** A completed Claude turn can leave its CLI waiting for a background command.
 * Only watch a persisted result at the very end of the output. Any further
 * byte, even a partial line, disarms this watch for the rest of the attempt. */
export function watchClaudeExit(
  input: StreamRunInput,
  outputBytes: number,
): (() => void) | undefined {
  const { ref, hold, runtime, handle, runDir } = input;
  const agent = hold.agent;
  if (!agent || agent.pid < 2 || ref.kind === "turn") return;
  const table = ref.kind === "work-run" ? workRuns : prReviewRuns;
  const owns = and(
    eq(table.id, ref.id),
    eq(table.attachedBy, hold.token),
    sql`${table.attachLeaseUntil} > clock_timestamp() + interval '3 seconds'`,
    eq(table.execState, "started"),
    eq(table.execPid, agent.pid),
    eq(table.consumedBytes, outputBytes),
    ref.kind === "work-run"
      ? and(
          eq(workRuns.kind, "repo"),
          eq(workRuns.agentType, "claude-code"),
          eq(workRuns.lastPodId, agent.podId),
          eq(workRuns.state, "running"),
          eq(workRuns.runTarget, "cluster"),
          isNull(workRuns.controlIntent),
          sql`${workRuns.metadata}->'run'->'isPlanningRun' = 'false'::jsonb`,
        )
      : and(
          eq(prReviewRuns.podId, agent.podId),
          eq(prReviewRuns.state, "running"),
          inArray(prReviewRuns.kind, ["initial", "rereview"]),
          sql`${prReviewRuns.metadata}->>'agentType' = 'claude-code'`,
          exists(
            db
              .select({ id: prReviews.id })
              .from(prReviews)
              .where(
                and(
                  eq(prReviews.id, prReviewRuns.prReviewId),
                  eq(prReviews.state, "reviewing"),
                  isNull(prReviews.controlIntent),
                ),
              ),
          ),
        ),
  );
  const log = input.log ?? logger;
  let cancelled = false;
  const active = () =>
    !cancelled &&
    !hold.lost &&
    !hold.released &&
    hold.phase === "streaming" &&
    hold.agent === agent &&
    hold.attachment !== null;
  const delay = stopDelay();
  const confirm = async () => {
    if (!active()) return false;
    const [row] = await db.select({ id: table.id }).from(table).where(owns);
    return !!row && active() && delay === stopDelay();
  };
  const failed = (err: unknown) =>
    log.warn({ err }, "Could not check Claude Code after its result");

  const stop = async () => {
    const quietMs = stopDelay();
    if (!quietMs || quietMs !== delay || !(await confirm())) return;
    const stopped = await runtime.killRun(handle, {
      runId: ref.id,
      runDir,
      pid: agent.pid,
      signal: "TERM",
      afterResult: { outputBytes, quietMs, confirm },
    });
    log.info({ stopped, quietMs }, "Checked for a lingering Claude Code process");
  };

  const warn = async () => {
    const content =
      "Claude Code returned a result a minute ago but its process is still open. Check for a background command and cancel the run if needed." +
      (delay ? " Optio will request a stop if the process stays quiet." : "");
    const row = await db.transaction(async (tx) => {
      const [claimed] = await tx.select({ id: table.id }).from(table).where(owns).for("update");
      if (!claimed || !active()) return;
      return insertLog(logOwnerOf(ref), { content, logType: "system" }, tx);
    });
    if (!row || !active()) return;
    await input.publish(row);
    // Leave a real warning window even if storage or publication was slow.
    // The pod compares file timestamps in whole seconds, rounded down.
    if (delay && active())
      timer = setTimeout(
        () => void stop().catch(failed),
        Math.ceil(delay / 1000) * 1000 - WARN_MS + 1_000,
      ).unref();
  };
  let timer = setTimeout(() => void warn().catch(failed), WARN_MS).unref();
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}
