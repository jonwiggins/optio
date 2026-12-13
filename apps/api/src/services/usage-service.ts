import { workOrigin, type WorkTrigger } from "@optio/shared";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { usageBudgets, workspaces } from "../db/schema.js";
import type { UsageBudget, UsageMetrics, UsageQuery, UsageResponse } from "@optio/shared";
import type { Actor } from "./ownership.js";

const PAGE_SIZE = 25;
export type Aggregate = Record<string, string | number | null>;
const runKey = sql`source_kind || ':' || source_id::text`;
/** The ledger totals every usage view reports (also the deployment cost report). */
export const totals = sql`
  SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)) AS tokens,
  SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
  SUM(cache_read_tokens) AS cached_tokens, SUM(cost_usd)::text AS cost_usd,
  SUM(cost_usd) FILTER (WHERE cost_basis='reported')::text AS reported_cost_usd,
  SUM(cost_usd) FILTER (WHERE cost_basis='estimated')::text AS estimated_cost_usd,
  COUNT(DISTINCT ${runKey}) AS runs,
  COUNT(DISTINCT ${runKey}) FILTER (WHERE outcome='completed') AS completed_runs,
  COUNT(DISTINCT ${runKey}) - COUNT(DISTINCT ${runKey}) FILTER (WHERE cost_usd IS NOT NULL) AS unpriced_runs,
  COUNT(DISTINCT ${runKey}) - COUNT(DISTINCT ${runKey}) FILTER (WHERE input_tokens IS NOT NULL OR output_tokens IS NOT NULL) AS unmeasured_runs,
  COUNT(DISTINCT ${runKey}) FILTER (WHERE historical) AS historical_runs,
  COALESCE(SUM(cost_usd) FILTER (WHERE retry),0)::text AS retry_cost_usd`;

export function metrics(row: Aggregate | undefined): UsageMetrics {
  const n = (key: string) => Number(row?.[key] ?? 0);
  const amount = (key: string) => (row?.[key] == null ? null : String(row[key]));
  return {
    tokens: n("tokens"),
    inputTokens: n("input_tokens"),
    outputTokens: n("output_tokens"),
    cachedTokens: n("cached_tokens"),
    costUsd: amount("cost_usd"),
    reportedCostUsd: amount("reported_cost_usd"),
    estimatedCostUsd: amount("estimated_cost_usd"),
    runs: n("runs"),
    completedRuns: n("completed_runs"),
    unpricedRuns: n("unpriced_runs"),
    unmeasuredRuns: n("unmeasured_runs"),
    historicalRuns: n("historical_runs"),
    retryCostUsd: amount("retry_cost_usd") ?? "0",
  };
}
export const usageScope = (workspaceId: string | null) =>
  workspaceId ? sql`workspace_id = ${workspaceId}::uuid` : sql`workspace_id IS NULL`;

async function getDefaultWorkspaceId(): Promise<string | null> {
  const [ws] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.slug, "default"));
  return ws?.id ?? null;
}

/** The body of POST /api/usage/budgets, after the route's schema validation. */
export type UsageBudgetBody = {
  name: string;
  subjectKind: UsageBudget["subjectKind"];
  subjectId?: string | null;
  tokenLimit?: number | null;
  costLimit?: string | null;
  action: UsageBudget["action"];
  enabled?: boolean;
};

/** A budget request the route answers with a 400. */
export class UsageBudgetError extends Error {}

/**
 * The workspace a budget applies to. With authentication disabled the principal carries no
 * workspace; fall back to the default workspace the same way `createRepo` does (#964), so a
 * single-workspace install can still configure budgets.
 */
async function resolveBudgetWorkspaceId(actor: Actor): Promise<string> {
  const workspaceId = actor.workspaceId || (await getDefaultWorkspaceId());
  if (!workspaceId) throw new UsageBudgetError("Select an organization to configure budgets");
  return workspaceId;
}

export async function saveUsageBudget(actor: Actor, b: UsageBudgetBody): Promise<UsageBudget[]> {
  const workspaceId = await resolveBudgetWorkspaceId(actor);
  if (b.subjectKind !== "organization") {
    const [valid] = await db.execute(
      sql`SELECT 1 FROM usage_ledger WHERE workspace_id=${workspaceId}::uuid AND subject_kind=${b.subjectKind} AND subject_id=${b.subjectId}::uuid LIMIT 1`,
    );
    if (!valid)
      throw new UsageBudgetError(
        "Choose a person or work from this organization’s usage leaderboard",
      );
  }
  await db.execute(sql`INSERT INTO usage_budgets(workspace_id,subject_kind,subject_id,name,token_limit,cost_limit,action,enabled)
      VALUES(${workspaceId}::uuid,${b.subjectKind},${b.subjectId ?? null}::uuid,${b.name},${b.tokenLimit ?? null},${b.costLimit ?? null}::numeric,${b.action},${b.enabled ?? true})
      ON CONFLICT (workspace_id,subject_kind,(COALESCE(subject_id,'00000000-0000-0000-0000-000000000000'::uuid))) DO UPDATE SET name=EXCLUDED.name,token_limit=EXCLUDED.token_limit,cost_limit=EXCLUDED.cost_limit,action=EXCLUDED.action,enabled=EXCLUDED.enabled,updated_at=now()`);
  return listUsageBudgets(workspaceId);
}

/** Returns false when no budget with that id belongs to the resolved workspace. */
export async function deleteUsageBudget(actor: Actor, id: string): Promise<boolean> {
  const workspaceId = await resolveBudgetWorkspaceId(actor);
  const rows = await db
    .delete(usageBudgets)
    .where(and(eq(usageBudgets.id, id), sql`${usageBudgets.workspaceId}=${workspaceId}::uuid`))
    .returning({ id: usageBudgets.id });
  return rows.length > 0;
}

export async function listUsageBudgets(workspaceId: string | null): Promise<UsageBudget[]> {
  if (!workspaceId) return [];
  const rows = await db.execute<{
    id: string;
    name: string;
    subject_kind: UsageBudget["subjectKind"];
    subject_id: string | null;
    token_limit: string | null;
    cost_limit: string | null;
    action: UsageBudget["action"];
    enabled: boolean;
    used_tokens: string;
    used_cost: string;
  }>(sql`SELECT b.*, COALESCE(u.tokens,0)::text AS used_tokens, COALESCE(u.cost,0)::text AS used_cost
    FROM usage_budgets b LEFT JOIN LATERAL (
      SELECT SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)) AS tokens, SUM(cost_usd) AS cost
      FROM usage_ledger u WHERE u.workspace_id=b.workspace_id
      AND u.occurred_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
      AND (b.subject_kind='organization' OR (u.subject_kind=b.subject_kind AND u.subject_id=b.subject_id))
    ) u ON true WHERE b.workspace_id=${workspaceId}::uuid ORDER BY b.created_at`);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    subjectKind: r.subject_kind,
    subjectId: r.subject_id,
    tokenLimit: r.token_limit == null ? null : Number(r.token_limit),
    costLimit: r.cost_limit,
    action: r.action,
    enabled: r.enabled,
    usedTokens: Number(r.used_tokens),
    usedCostUsd: r.used_cost,
    fraction: Math.max(
      r.token_limit ? Number(r.used_tokens) / Number(r.token_limit) : 0,
      r.cost_limit ? Number(r.used_cost) / Number(r.cost_limit) : 0,
    ),
  }));
}

export async function getUsage(query: UsageQuery, actor: Actor): Promise<UsageResponse> {
  const days = query.days ?? 30;
  const end = new Date();
  const start = new Date(end);
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - days + 1);
  const prior = new Date(start.getTime() - (end.getTime() - start.getTime()));
  const page = query.page ?? 0;
  const scope = sql`${usageScope(actor.workspaceId)}
    ${query.subjectId ? sql`AND subject_id=${query.subjectId}::uuid` : sql``}
    ${query.kind && query.kind !== "all" ? sql`AND subject_kind=${query.kind}` : sql``}
    ${query.model ? sql`AND model=${query.model}` : sql``}
    ${query.repoUrl ? sql`AND repo_url=${query.repoUrl}` : sql``}`;
  const current = sql`${scope} AND occurred_at >= ${start.toISOString()}::timestamptz AND occurred_at <= ${end.toISOString()}::timestamptz`;
  const previous = sql`${scope} AND occurred_at >= ${prior.toISOString()}::timestamptz AND occurred_at < ${start.toISOString()}::timestamptz`;
  const sort =
    query.sort === "cost"
      ? sql`SUM(cost_usd)`
      : query.sort === "runs"
        ? sql`COUNT(DISTINCT ${runKey})`
        : sql`SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0))`;
  const name = sql`CASE WHEN subject_kind='person' THEN COALESCE((SELECT display_name FROM users WHERE id=subject_id),'Former member') ELSE (array_agg(subject_name ORDER BY occurred_at DESC,id DESC))[1] END`;
  const search = query.q ? sql`HAVING ${name} ILIKE ${`%${query.q}%`}` : sql``;
  const [currentTotals, priorTotals, daily, entries, modelRows, budgets] = await Promise.all([
    db.execute<Aggregate>(sql`SELECT ${totals} FROM usage_ledger WHERE ${current}`),
    db.execute<Aggregate>(sql`SELECT ${totals} FROM usage_ledger WHERE ${previous}`),
    db.execute<{ date: string; tokens: string; cost_usd: string | null }>(
      sql`SELECT to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS date, SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)) AS tokens, SUM(cost_usd)::text AS cost_usd FROM usage_ledger WHERE ${current} GROUP BY 1 ORDER BY 1`,
    ),
    db.execute<
      Aggregate & {
        subject_id: string;
        subject_kind: "person" | "work";
        name: string;
        avatar_url: string | null;
        entry_count: string;
        runtime: string | null;
        origin_source: string | null;
        run_target: string | null;
        origin_triggers: WorkTrigger[] | null;
        ticket_source: string | null;
        trigger_type: string | null;
        trigger_source: string | null;
        spawned_by: string | null;
      }
    >(
      sql`SELECT subject_id, subject_kind, ${name} AS name,
      CASE WHEN subject_kind='work' THEN COALESCE(
        (SELECT 'local-terminal' FROM local_terminals WHERE id=subject_id),
        (SELECT CASE WHEN kind='repo' THEN 'repo-task' ELSE 'job-run' END FROM tasks WHERE id=subject_id),
        (SELECT kind FROM work_definitions WHERE id=subject_id),
        (SELECT 'persistent-agent' FROM persistent_agents WHERE id=subject_id),
        (SELECT CASE WHEN assistant THEN 'optio' ELSE 'pod-session' END FROM interactive_sessions WHERE id=subject_id),
        (SELECT 'review' FROM pr_reviews WHERE id=subject_id)
      ) END AS origin_source,
      (SELECT run_target FROM tasks WHERE id=subject_id) AS run_target,
      (SELECT jsonb_agg(jsonb_build_object('type',type,'source',config->>'source') ORDER BY created_at,id) FROM workflow_triggers WHERE target_id=subject_id) AS origin_triggers,
      COALESCE((SELECT ticket_source FROM tasks WHERE id=subject_id), (SELECT ticket_source FROM local_terminals WHERE id=subject_id)) AS ticket_source,
      COALESCE(
        (SELECT metadata->>'agentType' FROM pr_review_runs WHERE pr_review_id=subject_id ORDER BY created_at DESC LIMIT 1),
        (array_agg(runtime ORDER BY occurred_at DESC,id DESC) FILTER (WHERE runtime IS NOT NULL))[1],
        (SELECT spec->>'agent' FROM local_terminals WHERE id=subject_id),
        (SELECT agent_type FROM work_definitions WHERE id=subject_id),
        (SELECT agent_runtime FROM persistent_agents WHERE id=subject_id),
        (SELECT agent_type FROM tasks WHERE id=subject_id)
      ) AS runtime,
      CASE WHEN subject_kind='work' THEN
        COALESCE(
          (SELECT type FROM workflow_triggers WHERE target_id=subject_id ORDER BY created_at LIMIT 1),
          (SELECT wt.type FROM tasks t JOIN workflow_triggers wt ON wt.id::text=t.metadata->>'triggerId' WHERE t.id=subject_id),
          (SELECT wt.type FROM local_terminals t JOIN workflow_triggers wt ON wt.id=t.trigger_id WHERE t.id=subject_id),
          CASE WHEN COALESCE((SELECT ticket_source FROM tasks WHERE id=subject_id), (SELECT ticket_source FROM local_terminals WHERE id=subject_id)) IS NOT NULL THEN 'ticket' END
        )
      END AS trigger_type,
      (SELECT spawned_by FROM local_terminals WHERE id=subject_id) AS spawned_by,
      COALESCE(
        (SELECT config->>'source' FROM workflow_triggers WHERE target_id=subject_id AND type='ticket' ORDER BY created_at LIMIT 1),
        (SELECT wt.config->>'source' FROM tasks t JOIN workflow_triggers wt ON wt.id::text=t.metadata->>'triggerId' WHERE t.id=subject_id AND wt.type='ticket'),
        (SELECT wt.config->>'source' FROM local_terminals t JOIN workflow_triggers wt ON wt.id=t.trigger_id WHERE t.id=subject_id AND wt.type='ticket'),
        (SELECT ticket_source FROM tasks WHERE id=subject_id),
        (SELECT ticket_source FROM local_terminals WHERE id=subject_id)
      ) AS trigger_source, CASE WHEN subject_kind='person' THEN (SELECT avatar_url FROM users WHERE id=subject_id) END AS avatar_url, COUNT(*) OVER() AS entry_count, ${totals} FROM usage_ledger WHERE ${current} GROUP BY subject_kind,subject_id ${search} ORDER BY ${sort} DESC NULLS LAST,subject_kind,subject_id LIMIT ${PAGE_SIZE} OFFSET ${page * PAGE_SIZE}`,
    ),
    db.execute<{ model: string; tokens: string; cost_usd: string | null; runs: string }>(
      sql`SELECT COALESCE(model,'Not reported') AS model, SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)) AS tokens,SUM(cost_usd)::text AS cost_usd, COUNT(DISTINCT ${runKey}) AS runs FROM usage_ledger WHERE ${current} GROUP BY model ORDER BY tokens DESC LIMIT 30`,
    ),
    listUsageBudgets(actor.workspaceId),
  ]);
  const ids = entries.map((r) => r.subject_id);
  const history = ids.length
    ? await db.execute<{ subject_id: string; date: string; tokens: string; prior: boolean }>(
        sql`SELECT subject_id,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS date, SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)) AS tokens, occurred_at < ${start.toISOString()}::timestamptz AS prior FROM usage_ledger WHERE ${scope} AND occurred_at >= ${prior.toISOString()}::timestamptz AND occurred_at <= ${end.toISOString()}::timestamptz AND subject_id IN (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`,`,
        )}) GROUP BY subject_id,date,prior`,
      )
    : [];
  const dates = Array.from({ length: days }, (_, i) =>
    new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10),
  );
  const canInspect =
    !!query.subjectId &&
    (actor.isAdmin || query.kind === "work" || query.subjectId === actor.userId);
  const activity = canInspect
    ? await db.execute<{
        id: string;
        name: string;
        href: string;
        tokens: string;
        cost_usd: string | null;
        model: string | null;
        last_used: string;
      }>(
        sql`SELECT source_id AS id,(array_agg(work_name ORDER BY occurred_at DESC))[1] AS name,(array_agg(href ORDER BY occurred_at DESC))[1] AS href,SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)) AS tokens,SUM(cost_usd)::text AS cost_usd,(array_agg(model ORDER BY occurred_at DESC))[1] AS model,MAX(occurred_at)::text AS last_used FROM usage_ledger WHERE ${current} AND ${actor.isAdmin ? sql`true` : sql`(owner_user_id IS NULL OR owner_user_id=${actor.userId}::uuid)`} GROUP BY source_kind,source_id ORDER BY MAX(occurred_at) DESC LIMIT 50`,
      )
    : [];
  return {
    start: start.toISOString(),
    end: end.toISOString(),
    summary: metrics(currentTotals[0]),
    previous: metrics(priorTotals[0]),
    daily: dates.map((date) => {
      const r = daily.find((x) => x.date === date);
      return { date, tokens: Number(r?.tokens ?? 0), costUsd: r?.cost_usd ?? null };
    }),
    leaderboard: entries.map((r, i) => {
      const rows = history.filter((h) => h.subject_id === r.subject_id);
      const previousTokens = rows.filter((h) => h.prior).reduce((n, h) => n + Number(h.tokens), 0);
      const m = metrics(r);
      return {
        ...m,
        id: r.subject_id,
        kind: r.subject_kind,
        name: r.name,
        avatarUrl: r.avatar_url,
        runtime: r.runtime,
        origin:
          r.subject_kind === "work"
            ? workOrigin({
                source: r.origin_source,
                runTarget: r.run_target,
                spawnedBy: r.spawned_by,
                ticketSource: r.ticket_source,
                triggers:
                  r.origin_triggers ??
                  (r.trigger_type ? [{ type: r.trigger_type, source: r.trigger_source }] : []),
              })
            : null,
        triggerType: r.trigger_type,
        triggerSource: r.trigger_source,
        spawnedBy: r.spawned_by,
        rank: page * PAGE_SIZE + i + 1,
        changePercent: previousTokens ? (100 * (m.tokens - previousTokens)) / previousTokens : null,
        trend: dates.map((d) => Number(rows.find((h) => !h.prior && h.date === d)?.tokens ?? 0)),
      };
    }),
    totalEntries: Number(entries[0]?.entry_count ?? 0),
    page,
    pageSize: PAGE_SIZE,
    models: modelRows.map((r) => ({
      model: r.model,
      tokens: Number(r.tokens),
      costUsd: r.cost_usd,
      runs: Number(r.runs),
    })),
    budgets,
    canManageBudgets: actor.isAdmin && !!actor.workspaceId,
    canInspect,
    activity: activity.map((r) => ({
      id: r.id,
      name: r.name,
      href: r.href,
      tokens: Number(r.tokens),
      costUsd: r.cost_usd,
      model: r.model,
      lastUsed: new Date(r.last_used).toISOString(),
    })),
  };
}
