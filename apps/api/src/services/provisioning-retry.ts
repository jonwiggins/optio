/**
 * Retrying a run that could not be provisioned: its pod, its secrets, or the
 * write that records them failed before its agent started. The count and the
 * wait are on the run's row, written with its way back to `queued`, because
 * more than one job can start a queued run: the worker's own delayed one, and
 * the one the reconciler adds when it sees the run queued. Both read the row.
 *
 * The count starts over once an agent has started (`recordRunStarted`) or
 * when a person retries; waiting for capacity doesn't touch it.
 */
const MINUTE = 60_000;
/** The wait before each retry: about 18 minutes in all, to outlast a cluster's restart. */
const WAITS_MS = [30_000, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE];
export const MAX_PROVISIONING_RETRIES = WAITS_MS.length;

/** What the run's row says about its retry, and how long until it is due. */
export function nextProvisioningRetry(row: { provisioningRetries: number }) {
  const wait = WAITS_MS[Math.min(row.provisioningRetries, WAITS_MS.length - 1)];
  const delayMs = wait + Math.floor(Math.random() * 5000);
  return {
    delayMs,
    fields: {
      provisioningRetries: row.provisioningRetries + 1,
      reconcileBackoffUntil: new Date(Date.now() + delayMs),
    },
  };
}

/** How long a queued run still waits for its retry; 0 when it may start. */
export function provisioningWaitMs(row: {
  provisioningRetries: number;
  reconcileBackoffUntil: Date | null;
}): number {
  if (row.provisioningRetries === 0 || !row.reconcileBackoffUntil) return 0;
  return Math.max(0, row.reconcileBackoffUntil.getTime() - Date.now());
}

/** What a waiting run says: why it couldn't start, and when it tries again. */
export function provisioningWaitReason(
  row: { provisioningRetries: number; reconcileBackoffUntil: Date },
  cause: string | null,
): string {
  const at = `${row.reconcileBackoffUntil.toISOString().slice(11, 16)} UTC`;
  const why = cause ? `: ${cause.slice(0, 300).replace(/[.\s]+$/, "")}` : "";
  return `Couldn't start${why}. Trying again at ${at} (retry ${row.provisioningRetries} of ${MAX_PROVISIONING_RETRIES}).`;
}

/** A new start asked for by a person: at once, with every retry again. */
export const FRESH_PROVISIONING = { provisioningRetries: 0, reconcileBackoffUntil: null };
