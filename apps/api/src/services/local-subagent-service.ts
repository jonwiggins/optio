import { and, asc, eq, gt, sql } from "drizzle-orm";
import { subagentBatchSchema } from "../schemas/subagent.js";
import { sanitizeJson } from "@optio/shared";
import { db } from "../db/client.js";
import { localSubagents, localSubagentEntries, localTerminals } from "../db/schema.js";

export async function storeSubagent(
  hostId: string,
  terminalId: string,
  raw: unknown,
  backfill = false,
) {
  const result = subagentBatchSchema.safeParse(raw);
  if (!result.success) return;
  const { agent, entries } = sanitizeJson(result.data);
  await db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ state: localTerminals.state })
      .from(localTerminals)
      .where(and(eq(localTerminals.id, terminalId), eq(localTerminals.hostId, hostId)))
      .for("key share");
    if (!owner || (!backfill && owner.state !== "running" && owner.state !== "launching")) return;
    await tx
      .insert(localSubagents)
      .values({ terminalId, agentId: agent.id, summary: agent })
      .onConflictDoUpdate({
        target: [localSubagents.terminalId, localSubagents.agentId],
        set: { summary: agent },
        setWhere: sql`(
          (${localSubagents.summary}->>'entryCount')::int,
          coalesce(${localSubagents.summary}->>'lastActivityAt', ''),
          ${localSubagents.summary}->>'status' in ('completed','failed','interrupted')
        ) <= (
          ${agent.entryCount}::int, ${agent.lastActivityAt ?? ""}::text,
          ${["completed", "failed", "interrupted"].includes(agent.status)}::boolean
        )`,
      });
    if (entries.length)
      await tx
        .insert(localSubagentEntries)
        .values(entries.map((entry) => ({ terminalId, agentId: agent.id, seq: entry.seq, entry })))
        .onConflictDoNothing();
  });
}

export async function listSubagents(terminalId: string) {
  const rows = await db
    .select()
    .from(localSubagents)
    .where(eq(localSubagents.terminalId, terminalId))
    .orderBy(asc(localSubagents.agentId));
  return rows.map((r) => r.summary);
}

export async function subagentHistory(
  terminalId: string,
  agentId: string,
  after: number,
  limit: number,
) {
  const rows = await db
    .select()
    .from(localSubagentEntries)
    .where(
      and(
        eq(localSubagentEntries.terminalId, terminalId),
        eq(localSubagentEntries.agentId, agentId),
        gt(localSubagentEntries.seq, after),
      ),
    )
    .orderBy(asc(localSubagentEntries.seq))
    .limit(limit);
  return rows.map((r) => r.entry);
}
