import { eq, desc, and, gte, lte, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db/client.js";
import { optioActions, users } from "../db/schema.js";
import type { OptioAction } from "@optio/shared";
import { publishEvent } from "./event-bus.js";
// The audit trail's keys and its SIEM copy (docs/audit.md).
import { AUDIT_PARAM_KEYS } from "./audit-params.js";
import { emitAuditLine } from "./audit-stdout.js";

// ── Params allowlist ────────────────────────────────────────────────────────
//
// The audit trail must never carry secrets or other tenants' data. Callers
// historically spread whole request bodies into `params` (e.g. `...req.body`),
// which could persist plaintext credentials, connection configs, webhook
// signing secrets, and cross-tenant ids. Rather than blocklist by key name
// (fragile — misses nested values and unexpected key spellings), we keep an
// explicit allowlist of non-secret, low-cardinality fields: resource ids,
// human-readable names/types, and a few scalar flags. Everything else is
// dropped at write time. The same allowlist is applied at read time in
// `routes/activity.ts` so legacy rows written before this change can't leak
// their full `params` either.

export const ACTION_PARAM_ALLOWLIST: ReadonlySet<string> = new Set([
  // Identifiers (safe: opaque ids scoped by the workspace filter)
  "id",
  "ids",
  "taskId",
  "taskIds",
  "taskConfigId",
  "configId",
  "parentTaskId",
  "repoId",
  "workflowId",
  "workflowRunId",
  "runId",
  "connectionId",
  "assignmentId",
  "mcpServerId",
  "webhookId",
  "triggerId",
  "prReviewId",
  "sessionId",
  "agentId",
  "providerSlug",
  // Human-readable descriptors (labels, not secret values)
  "name",
  "slug",
  "title",
  "type",
  "kind",
  "scope",
  "agentType",
  "fullName",
  "repoUrl",
  "prUrl",
  "events",
  // Non-secret scalar flags / counts
  "count",
  "enabled",
  "priority",
  "status",
  "state",
  // Sign-ins, merges, tokens, membership, settings (services/audit-params.ts).
  ...AUDIT_PARAM_KEYS,
]);

/**
 * Keep only allowlisted, non-secret fields from a params object. Nested
 * objects/arrays under non-allowlisted keys are dropped entirely, so secrets
 * buried inside request bodies never reach the audit table.
 */
function filterParams(
  params: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!params) return null;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (ACTION_PARAM_ALLOWLIST.has(k) && v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

// ── Write ───────────────────────────────────────────────────────────────────

export interface LogActionInput {
  userId?: string;
  /** Tenant the action belongs to. Null = the deployment's own (deployment admins only). */
  workspaceId?: string | null;
  action: string;
  /** Capture before deletion or a move from private to organization. */
  priorOwnerId?: string | null;
  params?: Record<string, unknown> | null;
  result?: Record<string, unknown> | null;
  success: boolean;
  conversationSnippet?: string | null;
  /** The request's client address (through the trusted proxy); services/audit.ts. */
  clientIp?: string | null;
}

/**
 * Record an Optio agent action in the audit trail. Params are reduced to an
 * explicit non-secret allowlist before storage (see `filterParams`).
 */
export async function logAction(input: LogActionInput): Promise<OptioAction> {
  const [row] = await db
    .insert(optioActions)
    .values({
      workspaceId: input.workspaceId ?? null,
      userId: input.userId,
      action: input.action,
      audience: input.priorOwnerId === undefined ? undefined : (input.priorOwnerId ?? "shared"),
      params: filterParams(input.params),
      result: input.result ?? null,
      success: input.success,
      conversationSnippet: input.conversationSnippet ?? null,
      clientIp: input.clientIp ?? null,
    })
    .returning();
  // One JSON line on stdout for the deployment's SIEM when OPTIO_AUDIT_STDOUT=json.
  void emitAuditLine(row);

  // Publish real-time activity event (non-blocking)
  // Unresolved history is never broadcast. An admin acting on someone
  // else's private resource is the actor, not the audience.
  if (!row.audience) return row;
  const [resourceType] = input.action.split(".");
  publishEvent(
    {
      type: "activity:new",
      action: input.action,
      userId: input.userId,
      resourceType,
      resourceId: (input.params?.id ?? input.result?.id) as string | undefined,
      summary: `${input.action} ${input.success ? "succeeded" : "failed"}`,
      timestamp: new Date().toISOString(),
    },
    {
      workspaceId: row.workspaceId,
      ownerUserId:
        row.audience === "shared" || row.audience === "local-only"
          ? (input.userId ?? null)
          : row.audience,
      actionId: row.id,
    },
  ).catch(() => {});

  return row;
}

// ── Read ────────────────────────────────────────────────────────────────────

export interface ListActionsInput {
  userId?: string;
  action?: string;
  success?: boolean;
  after?: Date;
  before?: Date;
  limit?: number;
  offset?: number;
  /** The rows the reader may see (services/audit-visibility.ts); absent = all. */
  visible?: SQL;
}

/**
 * Which rows of the action log a caller may read. The log is deployment-wide:
 * one workspace's rows (`workspaceId`), plus, for a deployment admin, the
 * deployment's own rows (`workspace_id` null: usage exports, restores, key
 * rotations, sign-in changes). `"unscoped"` reads everything and is only for
 * auth-disabled local development, where there is no person to scope to.
 */
export type ActionScope =
  { workspaceId: string | null; viewerId: string; includeDeployment: boolean } | "unscoped";

/** Intersect the original audience with the current owner. A Job can
 * become private or change hands. Its old private records stay private
 * even if shared again, and deleting it leaves the snapshot intact. */
export function visibleAction(
  viewerId: string,
  table: "optio_actions" | "oa" = "optio_actions",
): SQL {
  const a = sql.identifier(table);
  return sql`(${a}.audience IN ('shared', ${viewerId})
    AND NOT EXISTS (
      SELECT 1 FROM work_definitions d
       WHERE d.id = ${a}.subject_id AND d.owner_user_id <> ${viewerId}
    )
    AND NOT EXISTS (
      SELECT 1 FROM connections c
       WHERE c.id = ${a}.subject_id AND c.owner_user_id <> ${viewerId}
    ))`;
}

function scopeCondition(scope: ActionScope): SQL | undefined {
  if (scope === "unscoped") return undefined;
  const allowed: SQL[] = [];
  if (scope.workspaceId) allowed.push(eq(optioActions.workspaceId, scope.workspaceId));
  if (scope.includeDeployment) allowed.push(isNull(optioActions.workspaceId));
  // Nothing to show (no current workspace, not a deployment admin): match no row.
  return allowed.length > 0 ? and(or(...allowed), visibleAction(scope.viewerId)) : sql`false`;
}

/**
 * List Optio actions the caller may read (`scope`), with optional filters,
 * ordered newest-first. Joins user info for display.
 */
export async function listActions(
  scope: ActionScope,
  filters: ListActionsInput = {},
): Promise<{ actions: OptioAction[]; total: number }> {
  const limit = Math.min(filters.limit ?? 50, 500);
  const offset = filters.offset ?? 0;

  const conditions: SQL[] = [];
  const scoped = scopeCondition(scope);
  if (scoped) conditions.push(scoped);
  if (filters.userId) {
    conditions.push(eq(optioActions.userId, filters.userId));
  }
  if (filters.action) {
    conditions.push(eq(optioActions.action, filters.action));
  }
  if (filters.success !== undefined) {
    conditions.push(eq(optioActions.success, filters.success));
  }
  if (filters.after) {
    conditions.push(gte(optioActions.createdAt, filters.after));
  }
  if (filters.before) {
    conditions.push(lte(optioActions.createdAt, filters.before));
  }
  if (filters.visible) conditions.push(filters.visible);

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [rows, countResult] = await Promise.all([
    db
      .select({
        id: optioActions.id,
        userId: optioActions.userId,
        action: optioActions.action,
        params: optioActions.params,
        result: optioActions.result,
        success: optioActions.success,
        conversationSnippet: optioActions.conversationSnippet,
        createdAt: optioActions.createdAt,
        userName: users.displayName,
        userAvatar: users.avatarUrl,
      })
      .from(optioActions)
      .leftJoin(users, eq(optioActions.userId, users.id))
      .where(where)
      .orderBy(desc(optioActions.createdAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<string>`count(*)::text` })
      .from(optioActions)
      .where(where),
  ]);

  const total = parseInt(countResult[0]?.count ?? "0", 10);

  const actions: OptioAction[] = rows.map((row) => ({
    id: row.id,
    userId: row.userId,
    action: row.action,
    params: filterParams(row.params),
    result: row.result,
    success: row.success,
    conversationSnippet: row.conversationSnippet,
    createdAt: row.createdAt,
    user: row.userId
      ? { id: row.userId, displayName: row.userName!, avatarUrl: row.userAvatar }
      : undefined,
  }));

  return { actions, total };
}
