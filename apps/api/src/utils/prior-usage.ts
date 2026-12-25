/**
 * What a resumed conversation had already used, printed before its CLI
 * starts. A CLI that resumes reports the whole conversation's totals, and
 * keeps the running total in the transcript it resumes from: Claude Code
 * (its cost) in `cost-state` rows, Codex (its tokens) in `token_count`
 * events. The result parsers (`@optio/agent-adapters`) take this line off
 * what the run reports, so each run records only its own.
 *
 * The transcript's total is what a run starts from. What Optio last recorded
 * for the conversation (`conversationUsage`) says what a run stopped before
 * it could report had spent; the parsers put the two together. A CLI from
 * before these totals has none there and reports only the run's own.
 */
import { shellQuote } from "@optio/shared";

const print = (find: string) =>
  `optio_prior=$(${find} | tail -n 1) || true; ` +
  `if [ -n "$optio_prior" ]; then printf '{"type":"optio.prior-usage",%s}\\n' "$optio_prior"; fi`;

/** One shell line; prints nothing when the transcript has no total. */
export function printPriorClaudeUsage(sessionId: string): string {
  return print(
    `grep -ahE '^\\{"type":"cost-state",.*\\}$' "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/${shellQuote(`${sessionId}.jsonl`)} 2>/dev/null` +
      ` | grep -oE '"totalCostUSD":[0-9.eE+-]+'`,
  );
}

/** `file` is a rollout, as a shell word. */
export function printPriorCodexUsage(file: string): string {
  return print(
    `grep -ahE '"type":"event_msg","payload":\\{"type":"token_count"' ${file} 2>/dev/null` +
      ` | grep -oE '"total_token_usage":\\{[^{}]*\\}'`,
  );
}
