import { and, eq, inArray, isNull } from "drizzle-orm";
import { db, type Database } from "../db/client.js";
import { localTerminals } from "../db/schema.js";

/**
 * A terminal's owner may send live content, or backfill a finished session
 * until retention marks it. FOR SHARE (unlike KEY SHARE) conflicts with the
 * sweep's non-key UPDATE. Hold it through the insert so a concurrent sweep
 * either deletes this write or commits its mark first and refuses the write.
 */
export async function writeTerminalContent<T>(
  hostId: string,
  terminalId: string,
  backfill: boolean,
  write: (tx: Pick<Database, "insert">, row: typeof localTerminals.$inferSelect) => Promise<T>,
): Promise<T | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(localTerminals)
      .where(
        and(
          eq(localTerminals.id, terminalId),
          eq(localTerminals.hostId, hostId),
          isNull(localTerminals.contentPrunedAt),
          inArray(localTerminals.state, backfill ? ["exited", "error"] : ["running", "launching"]),
        ),
      )
      .for("share");
    return row ? write(tx, row) : null;
  });
}
