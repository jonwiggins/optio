import { db } from "./client.js";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Runs a write in a transaction; a caller can pass one that checks something first in it. */
export type Transact = <T>(write: (tx: Tx) => Promise<T>) => Promise<T>;
export const transact: Transact = (write) => db.transaction(write);
