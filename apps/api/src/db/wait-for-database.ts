/**
 * Waits at boot for the database to take connections, before the migrations.
 *
 * The chart's PostgreSQL can be away for minutes while it is restarted or
 * upgraded (its automatic upgrade from 16 to 18 dumps and restores the whole
 * database before it listens: docs/postgres-18.md). Exiting at once would put
 * the API in CrashLoopBackOff, whose back-off keeps it down for up to five
 * minutes after the database is back; waiting here starts it within seconds.
 * Only "not reachable yet" errors are waited out: a wrong password or a
 * missing database fails at once, as before. The wait (9 minutes by default)
 * stays inside the chart's startup probe (10 minutes, api.startupProbe), so a
 * longer upgrade ends it with the database's error in the log and a restart,
 * not a probe kill mid-wait.
 */

/** Errors that mean the server is not there yet, or not taking connections yet. */
const UNAVAILABLE = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  // the database system is starting up / shutting down
  "57P03",
  "57P01",
]);

/** The error's code, or its cause's (Drizzle wraps the driver's error). */
export function isDatabaseUnavailable(err: unknown): boolean {
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 5; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && UNAVAILABLE.has(code)) return true;
    const errors = (e as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.some(isDatabaseUnavailable)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

export interface WaitForDatabaseOptions {
  /** Give up (rethrow the last error) after this long. */
  timeoutMs?: number;
  log: (attempt: number, err: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Calls `ping` until it succeeds; returns the number of failed attempts. */
export async function waitForDatabase(
  ping: () => Promise<unknown>,
  { timeoutMs = 9 * 60_000, log, sleep, now = Date.now }: WaitForDatabaseOptions,
): Promise<number> {
  const wait = sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    try {
      await ping();
      return attempt;
    } catch (err) {
      if (!isDatabaseUnavailable(err) || now() >= deadline) throw err;
      log(attempt + 1, err);
      await wait(Math.min(500 * 2 ** attempt, 5_000));
    }
  }
}
