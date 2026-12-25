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
export const MAX_PROVISIONING_RETRIES = 3;

/** What the run's row says about its retry, and how long until it is due. */
export function nextProvisioningRetry(row: { provisioningRetries: number }) {
  const delayMs = 30_000 + Math.floor(Math.random() * 5000);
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

/** A new start asked for by a person: at once, with every retry again. */
export const FRESH_PROVISIONING = { provisioningRetries: 0, reconcileBackoffUntil: null };
