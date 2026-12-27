/**
 * What one run of a resumed conversation spent. A CLI that resumes reports
 * the whole conversation's running total, so a run's own is the difference:
 * from the total Optio last recorded for that conversation, or, when it never
 * recorded one, from the total its transcript held when the run began
 * (apps/api/src/utils/prior-usage.ts prints that before the CLI starts).
 *
 * A run stopped midway reports no total. What it spent is in the transcript
 * but not recorded, so the next run's difference includes it.
 */

/** The CLI's running total for a conversation, in whatever it counts. */
export interface ConversationUsage {
  /** The CLI's own id for the conversation. */
  sessionId: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

type Totals = Omit<ConversationUsage, "sessionId">;
const KEYS = ["costUsd", "inputTokens", "outputTokens", "cachedTokens"] as const;

/** Whether a running total can have grown from `b` to `a`. */
const reaches = (a: Totals, b: Totals) => KEYS.every((k) => (a[k] ?? 0) >= (b[k] ?? 0));

function combine(a: Totals, b: Totals, sign: 1 | -1): Totals {
  const out: Totals = {};
  for (const k of KEYS)
    if (a[k] !== undefined || b[k] !== undefined)
      // Costs are decimals: 0.1 + 0.2 must stay 0.3.
      out[k] = Number(((a[k] ?? 0) + sign * (b[k] ?? 0)).toFixed(10));
  return out;
}

export class ConversationMeter {
  private sessionId: string | undefined;
  private started = false;
  /** The transcript's total when the run began. */
  private before: Totals = {};

  constructor(private readonly recorded?: ConversationUsage | null) {}

  /** The transcript's own total: only from before the CLI's own output, which an agent can shape. */
  prior(totals: Totals) {
    if (!this.started) this.before = totals;
  }

  /** The CLI said something; `sessionId` if it named its conversation. */
  output(sessionId?: unknown) {
    this.started = true;
    if (typeof sessionId === "string" && sessionId) this.sessionId ??= sessionId;
  }

  private base(): Totals | undefined {
    if (!this.recorded || this.recorded.sessionId !== this.sessionId) return undefined;
    const { sessionId: _, ...totals } = this.recorded;
    return totals;
  }

  /** What to record for a run whose CLI reported `total` at its end. */
  own(total: Totals): Totals {
    // Less than before: the CLI started counting again.
    const own = reaches(total, this.before) ? combine(total, this.before, -1) : total;
    const base = this.base();
    // Spent by a run that never got to report. A transcript behind the
    // record holds nothing new.
    return base && reaches(this.before, base)
      ? combine(own, combine(this.before, base, -1), 1)
      : own;
  }

  /**
   * The total to remember for the conversation: what is recorded once `own`
   * is, or without a total (the run is starting, or was stopped) what was
   * recorded before it.
   */
  conversation(total?: Totals): ConversationUsage | undefined {
    if (!this.sessionId) return undefined;
    const totals = total
      ? reaches(total, this.before)
        ? total
        : this.before
      : (this.base() ?? this.before);
    return { sessionId: this.sessionId, ...totals };
  }
}
