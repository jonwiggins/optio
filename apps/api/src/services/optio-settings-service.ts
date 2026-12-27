import { eq, and, or, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { optioSettings } from "../db/schema.js";
import {
  DEFAULT_OPTIO_AGENT_MODEL,
  ALL_OPTIO_TOOL_NAMES,
  parseReviewDepth,
  TEAM_LIMIT_DEFAULTS,
  type OptioSettings,
  type ReviewDepth,
  type TeamLimitSettings,
  type UpdateOptioSettingsInput,
} from "@optio/shared";

/**
 * The workspace's review depth (Settings → Code review), beside the review
 * agent and model the shared settings type already has: how deep a code
 * review goes on a repo that doesn't set its own (review-defaults.ts).
 */
interface ReviewDefaults {
  reviewDepth: ReviewDepth;
}

/** Board channels the Optio Agent may post in without asking (optio-board.ts). */
interface BoardDefaults {
  boardAutoPost: string[];
}

export type WorkspaceSettings = OptioSettings & ReviewDefaults & BoardDefaults & TeamLimitSettings;

export type UpdateWorkspaceSettingsInput = UpdateOptioSettingsInput &
  Partial<ReviewDefaults & BoardDefaults>;

/**
 * Get settings for a workspace. Returns the settings row or sensible defaults
 * if none exists yet.
 */
export async function getSettings(workspaceId?: string | null): Promise<WorkspaceSettings> {
  const conditions = [];
  if (workspaceId) {
    conditions.push(
      or(eq(optioSettings.workspaceId, workspaceId), isNull(optioSettings.workspaceId))!,
    );
  }

  const rows = await (conditions.length > 0
    ? db
        .select()
        .from(optioSettings)
        .where(and(...conditions))
    : db.select().from(optioSettings));

  // Prefer workspace-specific row, fall back to global (null workspace) row
  const wsRow = rows.find((r) => r.workspaceId === workspaceId);
  const globalRow = rows.find((r) => r.workspaceId === null);
  const row = wsRow ?? globalRow;

  if (row) return mapRow(row);

  // Return defaults (no row in DB yet)
  return {
    id: "",
    agentRuntime: "claude-code",
    agentOptions: {},
    model: DEFAULT_OPTIO_AGENT_MODEL,
    systemPrompt: "",
    enabledTools: [],
    confirmWrites: true,
    boardAutoPost: [],
    maxTurns: 20,
    ...TEAM_LIMIT_DEFAULTS,
    defaultReviewAgentType: null,
    defaultReviewModel: null,
    reviewDepth: "thorough",
    workspaceId: workspaceId ?? null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

/**
 * Upsert settings for a workspace. Creates if doesn't exist, updates if it does.
 */
export async function upsertSettings(
  input: UpdateWorkspaceSettingsInput,
  workspaceId?: string | null,
): Promise<WorkspaceSettings> {
  // Check for existing row
  const conditions = workspaceId
    ? [eq(optioSettings.workspaceId, workspaceId)]
    : [isNull(optioSettings.workspaceId)];

  const [existing] = await db
    .select()
    .from(optioSettings)
    .where(and(...conditions));

  if (existing) {
    // Update existing row
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (input.agentRuntime !== undefined) updates.agentRuntime = input.agentRuntime;
    if (input.agentOptions !== undefined) updates.agentOptions = input.agentOptions;
    if (input.model !== undefined) updates.model = input.model;
    if (input.systemPrompt !== undefined) updates.systemPrompt = input.systemPrompt;
    if (input.enabledTools !== undefined) updates.enabledTools = input.enabledTools;
    if (input.confirmWrites !== undefined) updates.confirmWrites = input.confirmWrites;
    if (input.boardAutoPost !== undefined) updates.boardAutoPost = input.boardAutoPost;
    if (input.maxTurns !== undefined) updates.maxTurns = input.maxTurns;
    if (input.teamMaxMembers !== undefined) updates.teamMaxMembers = input.teamMaxMembers;
    if (input.teamMaxDepth !== undefined) updates.teamMaxDepth = input.teamMaxDepth;
    if (input.teamMaxSpendUsd !== undefined)
      updates.teamMaxSpendUsd = String(input.teamMaxSpendUsd);
    if (input.teamDefaultExpiryHours !== undefined)
      updates.teamDefaultExpiryHours = input.teamDefaultExpiryHours;
    if (input.defaultReviewAgentType !== undefined)
      updates.defaultReviewAgentType = input.defaultReviewAgentType;
    if (input.defaultReviewModel !== undefined)
      updates.defaultReviewModel = input.defaultReviewModel;
    if (input.reviewDepth !== undefined) updates.reviewDepth = input.reviewDepth;

    const [row] = await db
      .update(optioSettings)
      .set(updates)
      .where(eq(optioSettings.id, existing.id))
      .returning();
    return mapRow(row);
  } else {
    // Create new row
    const [row] = await db
      .insert(optioSettings)
      .values({
        agentRuntime: input.agentRuntime ?? "claude-code",
        agentOptions: input.agentOptions ?? {},
        model: input.model ?? DEFAULT_OPTIO_AGENT_MODEL,
        systemPrompt: input.systemPrompt ?? "",
        enabledTools: input.enabledTools ?? [],
        confirmWrites: input.confirmWrites ?? true,
        boardAutoPost: input.boardAutoPost ?? [],
        maxTurns: input.maxTurns ?? 20,
        teamMaxMembers: input.teamMaxMembers,
        teamMaxDepth: input.teamMaxDepth,
        teamMaxSpendUsd:
          input.teamMaxSpendUsd === undefined ? undefined : String(input.teamMaxSpendUsd),
        teamDefaultExpiryHours: input.teamDefaultExpiryHours,
        defaultReviewAgentType: input.defaultReviewAgentType ?? null,
        defaultReviewModel: input.defaultReviewModel ?? null,
        reviewDepth: input.reviewDepth ?? "thorough",
        workspaceId: workspaceId ?? undefined,
      })
      .returning();
    return mapRow(row);
  }
}

function mapRow(row: typeof optioSettings.$inferSelect): WorkspaceSettings {
  return {
    id: row.id,
    agentRuntime: row.agentRuntime,
    agentOptions: row.agentOptions,
    model: row.model,
    systemPrompt: row.systemPrompt,
    enabledTools: ALL_OPTIO_TOOL_NAMES.every((name) => row.enabledTools.includes(name))
      ? []
      : row.enabledTools,
    confirmWrites: row.confirmWrites,
    boardAutoPost: row.boardAutoPost,
    maxTurns: row.maxTurns,
    teamMaxMembers: row.teamMaxMembers,
    teamMaxDepth: row.teamMaxDepth,
    teamMaxSpendUsd: Number(row.teamMaxSpendUsd),
    teamDefaultExpiryHours: row.teamDefaultExpiryHours,
    defaultReviewAgentType: row.defaultReviewAgentType ?? null,
    defaultReviewModel: row.defaultReviewModel ?? null,
    reviewDepth: parseReviewDepth(row.reviewDepth) ?? "thorough",
    workspaceId: row.workspaceId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
