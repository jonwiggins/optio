/**
 * Why a run couldn't start, fit to store and show: it goes into the run's
 * row, its events and its pending reason.
 */
import { describeError } from "@optio/shared";
import { redactorForRun } from "./log-redaction.js";

/**
 * A failed query is only named. Its message quotes the row it was writing,
 * the prompt included, which is nobody's to read there, and which must not
 * decide whether the failure is worth a retry either. The rest is masked as
 * the run's logs are (log-redaction.ts).
 */
export async function describeStartFailure(err: unknown, runId: string): Promise<string> {
  const query = failedQuery(err);
  if (query) return query;
  const text = describeError(err);
  return (await redactorForRun(runId))?.redact(text) ?? text;
}

function failedQuery(err: unknown): string | null {
  let failed = false;
  let code: unknown;
  const seen = new Set<unknown>();
  for (let e = err; e instanceof Error && !seen.has(e); e = e.cause) {
    seen.add(e);
    const fields = e as Error & { code?: unknown };
    failed ||= ("query" in e && "params" in e) || e.name === "PostgresError";
    if (failed) code ??= fields.code;
  }
  if (!failed) return null;
  return typeof code === "string" ? `Database query failed (${code})` : "Database query failed";
}
