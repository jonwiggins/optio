/**
 * One reading of a CI check's result, for every place that turns check runs
 * into passing / failing / pending: the PR watcher and the reconciler (which
 * act on it), the pull-request panel's failing-check names, and the status a
 * work link's badge wears.
 *
 * GitHub's check-run conclusions (the REST API's lower case and GraphQL's
 * upper case alike): `success`, `neutral` and `skipped` pass; `failure`,
 * `cancelled`, `timed_out`, `action_required`, `startup_failure` and `stale`
 * fail. `neutral` passes as it does on GitHub, where a `neutral` required
 * check does not block a merge (scanners such as Wiz report it for findings
 * that should not block). A conclusion this list does not know fails, so a
 * new one GitHub adds holds back an auto-merge rather than letting it through.
 * GitLab's job statuses are mapped onto these words where they are read
 * (`getCIChecks`).
 */

/** What one check says. */
export type CheckOutcome = "passing" | "failing" | "pending";

/** What a set of checks says; `none` = no checks reported. */
export type ChecksSummary = "none" | CheckOutcome;

/** Conclusions that count as passing; every other one, known or not, fails. */
const PASSING = new Set(["success", "neutral", "skipped"]);

/**
 * Classify one check from its conclusion and status (either case). A check
 * whose status is not `completed` is pending, whatever its conclusion says;
 * a completed check passes only with a passing conclusion. With no status
 * given, a check with no conclusion is pending.
 */
export function classifyCheckConclusion(
  conclusion: string | null | undefined,
  status?: string | null,
): CheckOutcome {
  if (status != null ? status.toLowerCase() !== "completed" : conclusion == null) {
    return "pending";
  }
  return conclusion != null && PASSING.has(conclusion.toLowerCase()) ? "passing" : "failing";
}

interface SummarizeChecksOptions {
  /**
   * `true`: one failed check makes the set failing while others still run
   * (what a badge or the PR panel shows: the PR is already red). `false`
   * (default): the set is pending until every check completes (what the PR
   * watcher acts on, so a resume sees the whole run's result).
   */
  failEarly?: boolean;
}

/** Roll a set of checks up into one word with {@link classifyCheckConclusion}. */
export function summarizeCheckOutcomes(
  checks: readonly { status?: string | null; conclusion?: string | null }[],
  options: SummarizeChecksOptions = {},
): ChecksSummary {
  if (checks.length === 0) return "none";
  const outcomes = checks.map((c) => classifyCheckConclusion(c.conclusion, c.status));
  const failing = outcomes.includes("failing");
  if (failing && options.failEarly) return "failing";
  if (outcomes.includes("pending")) return "pending";
  return failing ? "failing" : "passing";
}
