import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { triggerSigningKeys, workflowTriggers } from "../db/schema.js";
import { decrypt, encrypt } from "./secret-service.js";
import type { Db } from "./work-definition-service.js";

const binding = (id: string) => Buffer.from(`trigger-signing-key|${id}`);

/** The marker and the key must be written in the same transaction. */
export async function storeTriggerSigningKey(tx: Db, triggerId: string, key: string) {
  const blob = encrypt(key, binding(triggerId));
  await tx
    .insert(triggerSigningKeys)
    .values({ triggerId, ...blob })
    .onConflictDoUpdate({ target: triggerSigningKeys.triggerId, set: blob });
}

/** Only the receiver opens keys. Missing or damaged keys must never
 * turn a signed trigger into an unsigned one. */
export function openTriggerSigningKey(id: string, row: typeof triggerSigningKeys.$inferSelect) {
  return decrypt(row, binding(id), `trigger ${id} signing key`);
}

/** Run after migrations, before accepting requests. A second API starting
 * concurrently rechecks the filter after acquiring each row lock. */
export async function sealPlaintextTriggerKeys() {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: workflowTriggers.id, config: workflowTriggers.config })
      .from(workflowTriggers)
      .where(
        and(
          eq(workflowTriggers.type, "webhook"),
          sql`jsonb_typeof(${workflowTriggers.config}->'secret') = 'string'`,
          sql`${workflowTriggers.config}->>'secret' <> ''`,
        ),
      )
      .orderBy(workflowTriggers.id)
      .for("update");
    for (const { id, config } of rows) {
      if (typeof config?.secret !== "string") continue;
      await storeTriggerSigningKey(tx, id, config.secret);
      await tx
        .update(workflowTriggers)
        .set({ config: { ...config, secret: { sealed: true } } })
        .where(eq(workflowTriggers.id, id));
    }
  });
}
