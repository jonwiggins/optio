/**
 * Ids for work rows. A controller write by something that has read message
 * board text (services/board-exposure.ts) records a few ids first and runs
 * inside `withWorkIds`; every work row it inserts, however deep in the call,
 * takes one of them. So the record always exists before the work does.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const reserved = new AsyncLocalStorage<{ ids: string[]; open: boolean }>();

export function newWorkId(): string {
  const scope = reserved.getStore();
  // Something the call left running after it returned is not its work.
  if (!scope?.open) return randomUUID();
  const id = scope.ids.pop();
  if (!id) throw new Error("This call created more work than was reserved for it");
  return id;
}

/** Runs `call` with these ids; hands back the ones it didn't use. */
export async function withWorkIds<T>(
  ids: string[],
  call: () => Promise<T>,
  unused: (ids: string[]) => Promise<void>,
): Promise<T> {
  const scope = { ids: [...ids], open: true };
  try {
    // Awaited inside: a query builder only runs, and asks for its ids, when awaited.
    return await reserved.run(scope, async () => await call());
  } finally {
    scope.open = false;
    await unused(scope.ids);
  }
}
