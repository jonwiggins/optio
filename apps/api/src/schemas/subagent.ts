import { z } from "zod";
import { LOCAL_TRANSCRIPT_MAX_ENTRIES } from "@optio/shared";
import { LocalTranscriptEntrySchema } from "./local.js";
const count = z.number().int().nonnegative().safe();
const id = z.string().regex(/^[\w-]{1,120}$/);
export const subagentSchema = z.object({
  id,
  parentId: id.nullable(),
  name: z.string().max(300),
  runtime: z.enum(["claude", "codex"]),
  status: z.enum(["running", "completed", "interrupted", "failed", "unknown"]),
  startedAt: z.string().datetime().nullable(),
  lastActivityAt: z.string().datetime().nullable(),
  entryCount: count.max(LOCAL_TRANSCRIPT_MAX_ENTRIES),
  toolCalls: count,
  usage: z
    .object({
      inputTokens: count,
      outputTokens: count,
      cacheReadTokens: count,
      cacheWriteTokens: count,
      turns: count,
      model: z.string().max(200).nullable(),
      costUsd: z.number().nonnegative().nullable(),
      updatedAt: z.string().datetime(),
    })
    .nullable(),
});

export const subagentBatchSchema = z.object({
  agent: subagentSchema,
  entries: z
    .array(
      LocalTranscriptEntrySchema.extend({
        seq: count.min(1).max(LOCAL_TRANSCRIPT_MAX_ENTRIES),
        text: z.string().max(16384),
        detail: z.string().max(8192).nullable(),
        toolName: z.string().max(100).nullable(),
        toolUseId: z.string().max(200).nullable(),
      }),
    )
    .max(40),
});

/** Local and pod inspectors use the same child cursor and page size. */
export const subagentHistoryParams = z.object({
  id: z.string().uuid(),
  agentId: subagentSchema.shape.id,
});
export const subagentHistoryQuery = z.object({
  after: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().positive().max(2000).default(250),
});
