import { UsageBudgetSchema, UsageResponseSchema } from "../schemas/usage.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { usageBudgets } from "../db/schema.js";
import { getUsage, listUsageBudgets } from "../services/usage-service.js";
import { isAuthDisabled } from "../services/oauth/index.js";
import { actorOf } from "../services/ownership.js";
import { requireDeploymentAdmin, requireRole } from "../plugins/auth.js";
import { ErrorResponseSchema } from "../schemas/common.js";
import { UsageMetricsSchema } from "../schemas/usage.js";
import { logAction } from "../services/optio-action-service.js";
import {
  MAX_REPORT_DAYS,
  REPORT_GROUPS,
  getUsageReport,
  isIsoDate,
  reportRange,
  reportToCsv,
} from "../services/usage-report-service.js";

// Unlike ordinary local admin actions, a budget needs a real workspace
// because admission charges work only to the workspace it actually uses.
async function requireBudgetWorkspace(req: FastifyRequest, reply: FastifyReply) {
  if (isAuthDisabled() || !req.user?.id || !req.user.workspaceId)
    return reply
      .status(403)
      .send({ error: "To manage budgets, enable sign-in and sign in as a workspace admin." });
}

const BudgetBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    subjectKind: z.enum(["organization", "person", "work"]),
    subjectId: z.string().uuid().nullable().optional(),
    tokenLimit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    costLimit: z
      .string()
      .regex(/^\d{1,10}(\.\d{1,6})?$/)
      .refine((v) => Number(v) > 0)
      .nullable()
      .optional(),
    action: z.enum(["notify", "pause_new"]),
    enabled: z.boolean().optional(),
  })
  .refine((b) => b.tokenLimit != null || b.costLimit != null, {
    message: "Set a token or cost limit",
  })
  .refine((b) => (b.subjectKind === "organization" ? !b.subjectId : !!b.subjectId), {
    message: "Choose the budget subject",
  });

const isoDay = (what: string) =>
  z
    .string()
    .refine(isIsoDate, { message: `${what} must be a date written YYYY-MM-DD` })
    .optional();

const ReportQuery = z.object({
  from: isoDay("from").describe("First UTC day, inclusive (default: the first of this month)"),
  to: isoDay("to").describe("Last UTC day, inclusive (default: today)"),
  groupBy: z.enum(REPORT_GROUPS).optional().default("workspace").describe("How rows are grouped"),
  workspaceId: z.string().uuid().optional().describe("Only this workspace"),
});

const UsageReportSchema = z.object({
  from: z.string(),
  to: z.string(),
  groupBy: z.enum(REPORT_GROUPS),
  totals: UsageMetricsSchema,
  rows: z.array(UsageMetricsSchema.extend({ key: z.string().nullable(), name: z.string() })),
  truncated: z.boolean(),
});

const reportDescription =
  "Usage and cost from the usage ledger across every workspace, grouped by workspace, " +
  "person (work owner), repository, model, agent or calendar month (UTC), for a range of " +
  `whole UTC days (at most ${MAX_REPORT_DAYS}). Requires a deployment admin.`;

export async function usageRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();
  app.get(
    "/api/analytics/usage",
    {
      preHandler: [requireRole("member")],
      schema: {
        tags: ["Analytics"],
        operationId: "getUsage",
        summary: "Usage, people and organization work leaderboard",
        querystring: z.object({
          days: z.coerce.number().int().min(1).max(365).optional(),
          kind: z.enum(["all", "person", "work"]).optional(),
          sort: z.enum(["tokens", "cost", "runs"]).optional(),
          page: z.coerce.number().int().min(0).max(10000).optional(),
          q: z.string().max(120).optional(),
          subjectId: z.string().uuid().optional(),
          model: z.string().max(160).optional(),
          repoUrl: z.string().max(2048).optional(),
        }),
        response: { 200: UsageResponseSchema },
      },
    },
    async (req) => getUsage(req.query, actorOf(req)),
  );
  app.post(
    "/api/usage/budgets",
    {
      preHandler: [requireRole("admin"), requireBudgetWorkspace],
      schema: {
        tags: ["Analytics"],
        operationId: "saveUsageBudget",
        description: "Requires a signed-in workspace admin.",
        summary: "Save a calendar-month usage budget",
        body: BudgetBody,
        response: {
          200: z.object({ budgets: z.array(UsageBudgetSchema) }),
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const actor = actorOf(req),
        b = req.body;
      if (b.subjectKind !== "organization") {
        const [valid] = await db.execute(
          sql`SELECT 1 FROM usage_ledger WHERE workspace_id=${actor.workspaceId}::uuid AND subject_kind=${b.subjectKind} AND subject_id=${b.subjectId}::uuid LIMIT 1`,
        );
        if (!valid)
          return reply
            .status(400)
            .send({ error: "Choose a person or work from this organization’s usage leaderboard" });
      }
      await db.execute(sql`INSERT INTO usage_budgets(workspace_id,subject_kind,subject_id,name,token_limit,cost_limit,action,enabled)
      VALUES(${actor.workspaceId}::uuid,${b.subjectKind},${b.subjectId ?? null}::uuid,${b.name},${b.tokenLimit ?? null},${b.costLimit ?? null}::numeric,${b.action},${b.enabled ?? true})
      ON CONFLICT (workspace_id,subject_kind,(COALESCE(subject_id,'00000000-0000-0000-0000-000000000000'::uuid))) DO UPDATE SET name=EXCLUDED.name,token_limit=EXCLUDED.token_limit,cost_limit=EXCLUDED.cost_limit,action=EXCLUDED.action,enabled=EXCLUDED.enabled,updated_at=now()`);
      return { budgets: await listUsageBudgets(actor.workspaceId) };
    },
  );
  app.delete(
    "/api/usage/budgets/:id",
    {
      preHandler: [requireRole("admin"), requireBudgetWorkspace],
      schema: {
        tags: ["Analytics"],
        operationId: "deleteUsageBudget",
        description: "Requires a signed-in workspace admin.",
        summary: "Remove a usage budget",
        params: z.object({ id: z.string().uuid() }),
        response: { 204: z.void(), 403: ErrorResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const actor = actorOf(req);
      const rows = await db
        .delete(usageBudgets)
        .where(
          and(
            eq(usageBudgets.id, req.params.id),
            sql`${usageBudgets.workspaceId}=${actor.workspaceId}::uuid`,
          ),
        )
        .returning({ id: usageBudgets.id });
      if (!rows.length) return reply.status(404).send({ error: "Budget not found" });
      return reply.status(204).send();
    },
  );

  app.get(
    "/api/admin/usage/report",
    {
      preHandler: [requireDeploymentAdmin],
      schema: {
        tags: ["Analytics"],
        operationId: "getDeploymentUsageReport",
        summary: "Deployment-wide usage and cost report",
        description: reportDescription,
        querystring: ReportQuery,
        response: { 200: UsageReportSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const range = reportRange(req.query);
      if ("error" in range) return reply.status(400).send({ error: range.error });
      return getUsageReport({
        ...range,
        groupBy: req.query.groupBy,
        workspaceId: req.query.workspaceId,
      });
    },
  );
  app.get(
    "/api/admin/usage/report.csv",
    {
      preHandler: [requireDeploymentAdmin],
      schema: {
        tags: ["Analytics"],
        operationId: "exportDeploymentUsageReport",
        summary: "Download the deployment usage and cost report as CSV",
        description:
          reportDescription +
          " The same rows as the JSON report, as CSV. Every download is recorded in the action log.",
        querystring: ReportQuery,
        response: { 200: z.string(), 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const range = reportRange(req.query);
      if ("error" in range) return reply.status(400).send({ error: range.error });
      const { groupBy, workspaceId } = req.query;
      const report = await getUsageReport({ ...range, groupBy, workspaceId });
      // Recorded before anything is sent: no export leaves without its entry.
      await logAction({
        workspaceId: null,
        userId: req.user?.id,
        action: "usage.export",
        params: { kind: groupBy },
        result: {
          from: range.from,
          to: range.to,
          groupBy,
          workspaceId: workspaceId ?? null,
          count: report.rows.length,
        },
        success: true,
      });
      reply
        .header("content-type", "text/csv; charset=utf-8")
        .header(
          "content-disposition",
          `attachment; filename="optio-usage-${groupBy}-${range.from}-${range.to}.csv"`,
        )
        .header("cache-control", "no-store");
      return reply.send(reportToCsv(report));
    },
  );
}
