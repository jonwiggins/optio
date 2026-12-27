/**
 * Retrying a run that could not be provisioned: its pod, its secrets, or the
 * write that records them failed before its agent started. The count, the
 * time of the next start and the cause are on the run's row, written with its
 * way back to `queued`, because more than one job can start a queued run: the
 * worker's own delayed one, and the one the reconciler adds when it sees the
 * run queued. Both read the row. `reconcile_backoff_until` is set too, so the
 * reconciler leaves the run alone meanwhile, but it isn't how a wait is
 * recognized: budget holds, the agent-work pause and automatic retries set it
 * as well.
 *
 * The count starts over once an agent has started (`recordRunStarted`) or
 * when a person retries; waiting for capacity, or for another run's pod,
 * doesn't touch it. An API instance that goes away while it sets a run up
 * counts too, or a crash loop would start the run without end; but the first
 * such time in a row waits for nothing, so a restart or a deploy adds no wait.
 */
import { isNull, lte, or } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

const MINUTE = 60_000;
/** The wait before each retry: about 18 minutes in all, to outlast a cluster's restart. */
const WAITS_MS = [30_000, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE];
export const MAX_PROVISIONING_RETRIES = WAITS_MS.length;

/** What the run's row says about its retry, and how long until it is due. */
export function nextProvisioningRetry(row: { provisioningRetries: number }, cause: string) {
  return retryIn(row, WAITS_MS[Math.min(row.provisioningRetries, WAITS_MS.length - 1)], cause);
}

/**
 * The same for a run whose API instance went away while setting it up (or
 * couldn't write down that the start had failed). Null once the retries are spent.
 */
export function nextAfterInterruption(row: { provisioningRetries: number }, cause: string) {
  const { provisioningRetries } = row;
  if (provisioningRetries >= MAX_PROVISIONING_RETRIES) return null;
  if (provisioningRetries > 0) return retryIn(row, WAITS_MS[provisioningRetries - 1], cause);
  return { delayMs: 0, fields: { ...PROVISIONING_WAIT_OVER, provisioningRetries: 1 } };
}

function retryIn(row: { provisioningRetries: number }, wait: number, cause: string) {
  const delayMs = wait + Math.floor(Math.random() * 5000);
  const due = new Date(Date.now() + delayMs);
  return {
    delayMs,
    fields: {
      provisioningRetries: row.provisioningRetries + 1,
      provisioningRetryAt: due,
      provisioningError: cause,
      reconcileBackoffUntil: due,
    },
  };
}

/**
 * Back to `queued` without a retry spent, for a run that waited for another
 * run's pod in vain. The worker's job starts it after `delayMs`; the backoff
 * keeps the reconciler from starting it first without that job's data (a
 * resume's prompt), and lets it take over should the job be lost.
 */
export function requeueSoon() {
  return {
    delayMs: 1_000,
    fields: { reconcileBackoffUntil: new Date(Date.now() + 15_000) },
  };
}

/** How long a run still waits for its retry; 0 when it may start. */
export function provisioningWaitMs(row: { provisioningRetryAt: Date | null }): number {
  return Math.max(0, (row.provisioningRetryAt?.getTime() ?? 0) - Date.now());
}

/** The same in a claim's WHERE: another job may have put the run back to wait since it was read. */
export function provisioningWaitIsOver(retryAt: AnyPgColumn) {
  return or(isNull(retryAt), lte(retryAt, new Date()));
}

/**
 * What a run waiting for its retry says: why it couldn't start, and when it
 * tries again. Null when it isn't waiting for one.
 */
export function provisioningWaitReason(row: {
  state: string;
  provisioningRetries: number;
  provisioningRetryAt: Date | null;
  provisioningError: string | null;
}): string | null {
  if (row.state !== "queued" || !row.provisioningRetryAt || !provisioningWaitMs(row)) return null;
  const at = `${row.provisioningRetryAt.toISOString().slice(11, 16)} UTC`;
  const cause = row.provisioningError?.slice(0, 300).replace(/[.\s]+$/, "");
  return `Couldn't start${cause ? `: ${cause}` : ""}. Trying again at ${at} (retry ${row.provisioningRetries} of ${MAX_PROVISIONING_RETRIES}).`;
}

/** The run is being started: its wait is over. */
export const PROVISIONING_WAIT_OVER = {
  provisioningRetryAt: null,
  provisioningError: null,
  reconcileBackoffUntil: null,
};

/** A new start asked for by a person: at once, with every retry again. */
export const FRESH_PROVISIONING = { provisioningRetries: 0, ...PROVISIONING_WAIT_OVER };
