/**
 * Why a run couldn't start, fit to store and show: it goes into the run's
 * row, its events and its pending reason.
 */
import { describeError } from "../utils/log-errors.js";
import { redactorForRun } from "./log-redaction.js";

/**
 * A failed query is only named (`describeError`): its message quotes the
 * prompt, which must not decide whether the failure is worth a retry either.
 * The rest is masked as the run's logs are (log-redaction.ts).
 */
export async function describeStartFailure(err: unknown, runId: string): Promise<string> {
  const text = describeError(err);
  return (await redactorForRun(runId))?.redact(text) ?? text;
}
