import { describe, expect, it } from "vitest";
import { getAdapter } from "./index.js";
import type { ConversationUsage } from "./conversation-usage.js";

const ID = "11111111-2222-4333-8444-555555555555";

/** One run that resumes the conversation, and what the next one starts from. */
function claude(
  recorded: ConversationUsage | null | undefined,
  run: { before?: number; total?: number; id?: string },
) {
  const parser = getAdapter("claude-code").createResultParser(recorded);
  if (run.before !== undefined)
    parser.push(JSON.stringify({ type: "optio.prior-usage", totalCostUSD: run.before }));
  parser.push(JSON.stringify({ type: "system", subtype: "init", session_id: run.id ?? ID }));
  const starting = parser.conversation!();
  if (run.total !== undefined)
    parser.push(JSON.stringify({ type: "result", total_cost_usd: run.total }));
  return { cost: parser.finish(0).costUsd, starting, next: parser.conversation!() };
}

describe("what a run of a resumed conversation spent", () => {
  it("counts a stopped run with the next one, once", () => {
    const first = claude(null, { total: 0.45 });
    expect(first.cost).toBe(0.45);
    // Stopped: the transcript has its $0.45, and it reported nothing.
    const stopped = claude(first.next, { before: 0.45 });
    expect(stopped.cost).toBeUndefined();
    expect(stopped.next).toEqual(first.next);
    const next = claude(stopped.next, { before: 0.9, total: 1.35 });
    expect(next.cost).toBe(0.9);
    const last = claude(next.next, { before: 1.35, total: 1.8 });
    expect(last.cost).toBe(0.45);
  });

  it("counts a first run that was stopped", () => {
    const stopped = claude(null, {});
    expect(claude(stopped.next, { before: 0.45, total: 0.9 }).cost).toBe(0.9);
  });

  it("starts from the transcript when nothing was recorded, and remembers that", () => {
    // $3 was spent on the machine; the first turn in the pod is stopped.
    const stopped = claude(undefined, { before: 3 });
    expect(stopped.starting).toEqual({ sessionId: ID, costUsd: 3 });
    expect(claude(stopped.next, { before: 3.45, total: 3.9 }).cost).toBe(0.9);
  });

  it("ignores what was recorded of another conversation", () => {
    const other = { sessionId: "another", costUsd: 0.1 };
    expect(claude(other, { before: 3, total: 3.45 }).cost).toBe(0.45);
  });

  it("never counts twice when the count starts again or the transcript is behind", () => {
    const recorded = { sessionId: ID, costUsd: 1.35 };
    const reset = claude(recorded, { before: 1.35, total: 0.45 });
    expect(reset.cost).toBe(0.45);
    expect(claude(reset.next, { before: 0.45, total: 0.9 }).cost).toBe(0.45);
    // The CLI failed before it read the conversation: it says $0.
    const failed = claude(recorded, { before: 1.35, total: 0 });
    expect(failed.cost).toBe(0);
    expect(claude(failed.next, { before: 1.35, total: 1.8 }).cost).toBe(0.45);
    expect(claude(recorded, { before: 0.9, total: 1.35 }).cost).toBe(0.45);
  });

  it("does the same for Codex's tokens", () => {
    const codex = (
      recorded: ConversationUsage | null | undefined,
      before: number,
      total?: number,
    ) => {
      const parser = getAdapter("codex").createResultParser(recorded);
      const usage = (n: number) => ({
        input_tokens: n,
        output_tokens: n / 10,
        cached_input_tokens: 0,
      });
      parser.push(JSON.stringify({ type: "optio.prior-usage", total_token_usage: usage(before) }));
      parser.push(JSON.stringify({ type: "thread.started", thread_id: ID }));
      if (total) parser.push(JSON.stringify({ type: "turn.completed", usage: usage(total) }));
      const { inputTokens, outputTokens } = parser.finish(0);
      return { inputTokens, outputTokens, next: parser.conversation!() };
    };
    const stopped = codex(null, 500_000);
    expect(stopped.inputTokens).toBeUndefined();
    expect(codex(stopped.next, 700_000, 800_000)).toMatchObject({
      inputTokens: 300_000,
      outputTokens: 30_000,
      next: { inputTokens: 800_000 },
    });
  });
});
