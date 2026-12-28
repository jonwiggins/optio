import { errorMessage } from "../utils/log-errors.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { cancelAsPerson, editAsPerson, runAsPerson } from "../services/agent-team-person.js";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import * as workflowService from "../services/workflow-service.js";
import { validateRunLocation } from "../services/local-run-service.js";
import { requireRole } from "../plugins/auth.js";
import { logAction } from "../services/optio-action-service.js";
import {
  planNewWork,
  planWorkUpdate,
  workActor,
  workChangeError,
} from "../services/work-ownership.js";
import { actorOf, canSee, withOwnerNames } from "../services/ownership.js";
import { withManagedBy } from "../services/config/managed.js";
import { commandTemplateRefusal } from "../services/command-template-check.js";
import { SHELL_RUNTIME } from "@optio/shared";
import { ErrorResponseSchema, IdParamsSchema } from "../schemas/common.js";
import {
  WorkflowSchema,
  WorkflowRunSchema,
  WorkflowRunLogEntrySchema,
  WorkflowRunStatsSchema,
} from "../schemas/workflow.js";

const createWorkflowSchema = z
  .object({
    name: z.string().min(1).describe("Unique workflow name"),
    description: z.string().optional().describe("Optional human-readable description"),
    promptTemplate: z
      .string()
      .min(1)
      .describe("Handlebars-style prompt template with {{param}} placeholders"),
    runTitle: z
      .string()
      .max(200)
      .nullable()
      .optional()
      .describe(
        "Name each run gets: a {{param}} template rendered with the trigger's params; null = the workflow's name",
      ),
    agentRuntime: z.string().optional().describe("Agent runtime (defaults to `claude-code`)"),
    model: z.string().optional().describe("Optional model override"),
    agentOptions: z
      .record(z.union([z.string(), z.boolean()]))
      .nullable()
      .optional()
      .describe(
        "Per-run agent parameters keyed like the provider catalog (claudeModel, claudeEffort, geminiApprovalMode, …). Null = the runtime's defaults.",
      ),
    maxTurns: z.number().int().positive().optional().describe("Optional hard turn limit per run"),
    budgetUsd: z.string().optional().describe("Optional per-run budget in USD (decimal string)"),
    maxConcurrent: z.number().int().positive().optional().describe("Max concurrent runs allowed"),
    maxRetries: z.number().int().min(0).optional().describe("Max retry attempts on run failure"),
    warmPoolSize: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Number of warm pods kept ready for fast runs"),
    maxPodInstances: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe(
        "Pod replicas for this workflow. Extra pods spin up when demand exceeds single-pod capacity.",
      ),
    maxAgentsPerPod: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Max concurrent agents (runs) in a single pod."),
    enabled: z.boolean().optional().describe("If false, new runs are blocked"),
    environmentSpec: z
      .record(z.unknown())
      .optional()
      .describe("Kubernetes env overrides for the worker pod"),
    paramsSchema: z
      .record(z.unknown())
      .optional()
      .describe("JSON Schema describing allowed run params"),
    runTarget: z
      .enum(["cluster", "local"])
      .optional()
      .describe("Where runs execute: `cluster` (default) or `local` (the caller's paired machine)"),
    // Null is how a pod location spells "none" (the web forms always send all
    // three); validateRunLocation ignores them unless runTarget is `local`.
    localHostId: z
      .string()
      .uuid()
      .nullable()
      .optional()
      .describe("Local runs: your paired host id"),
    localDir: z
      .string()
      .min(1)
      .max(1000)
      .nullable()
      .optional()
      .describe("Local runs: absolute directory on the host (must be in its allowlist)"),
    localSessionMode: z
      .enum(["interactive", "headless"])
      .nullable()
      .optional()
      .describe("Local runs: `headless` (default) exits when done; `interactive` stays open"),
    owner: z
      .enum(["workspace", "me"])
      .optional()
      .describe(
        "Who the work belongs to: `workspace` (the organization) or `me` (runs with your own secrets / model providers; only you can change it). Default: `me` when it runs on your machine or picks something personal, else `workspace`.",
      ),
    podSecrets: z
      .array(z.string().min(1).max(128))
      .max(100)
      .nullable()
      .optional()
      .describe("Secrets (by name) the agent gets in its pod; null = the workspace's default"),
  })
  .describe("Body for creating a new workflow template");

const updateWorkflowSchema = z
  .object({
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    promptTemplate: z.string().min(1).optional(),
    runTitle: z.string().max(200).nullable().optional(),
    agentRuntime: z.string().optional(),
    model: z.string().nullable().optional(),
    agentOptions: z
      .record(z.union([z.string(), z.boolean()]))
      .nullable()
      .optional(),
    maxTurns: z.number().int().positive().nullable().optional(),
    budgetUsd: z.string().nullable().optional(),
    maxConcurrent: z.number().int().positive().optional(),
    maxRetries: z.number().int().min(0).optional(),
    warmPoolSize: z.number().int().min(0).optional(),
    maxPodInstances: z.number().int().min(1).max(20).optional(),
    maxAgentsPerPod: z.number().int().min(1).max(50).optional(),
    enabled: z.boolean().optional(),
    environmentSpec: z.record(z.unknown()).nullable().optional(),
    paramsSchema: z.record(z.unknown()).nullable().optional(),
    runTarget: z.enum(["cluster", "local"]).optional(),
    localHostId: z.string().uuid().nullable().optional(),
    localDir: z.string().min(1).max(1000).nullable().optional(),
    localSessionMode: z.enum(["interactive", "headless"]).nullable().optional(),
    owner: z
      .enum(["workspace", "me"])
      .optional()
      .describe(
        "Who the work belongs to: `workspace` (the organization) or `me` (runs with your own secrets / model providers; only you can change it). Default: `me` when it runs on your machine or picks something personal, else `workspace`.",
      ),
    podSecrets: z
      .array(z.string().min(1).max(128))
      .max(100)
      .nullable()
      .optional()
      .describe("Secrets (by name) the agent gets in its pod; null = the workspace's default"),
  })
  .describe("Partial update to a workflow template");

const limitQuerySchema = z
  .object({
    limit: z.string().optional().describe("Max number of items to return (stringified int)"),
  })
  .describe("Query parameter: page limit");

const runWorkflowBodySchema = z
  .object({
    params: z
      .record(z.unknown())
      .optional()
      .describe("Runtime parameter values substituted into the prompt template"),
    triggerId: z.string().optional().describe("Trigger that caused this run, if any"),
  })
  .optional()
  .default({})
  .describe("Body for creating a new workflow run");

const logsQuerySchema = z
  .object({
    logType: z.string().optional().describe("Filter by log category"),
    limit: z.coerce.number().int().positive().optional().describe("Max entries to return"),
  })
  .describe("Query parameters for workflow run log pagination");

const WorkflowListResponseSchema = z
  .object({
    workflows: z.array(WorkflowSchema),
  })
  .describe("All workflows in the current workspace, with aggregate run stats");

const WorkflowResponseSchema = z
  .object({
    workflow: WorkflowSchema,
  })
  .describe("Single workflow envelope");

const WorkflowRunResponseSchema = z
  .object({
    run: WorkflowRunSchema,
  })
  .describe("Single workflow run envelope");

const WorkflowRunsListResponseSchema = z
  .object({
    runs: z.array(WorkflowRunSchema),
  })
  .describe("List of workflow runs");

const WorkflowRunLogsResponseSchema = z
  .object({
    logs: z.array(WorkflowRunLogEntrySchema),
  })
  .describe("Paginated logs for a workflow run");

const WorkflowRunStatsResponseSchema = z
  .object({
    stats: WorkflowRunStatsSchema,
  })
  .describe("Aggregated workflow-run counts for the current workspace");

/**
 * Resolve a workflow by id, enforcing workspace ownership. Returns the
 * workflow row when it exists and belongs to the caller's workspace (or is
 * an unscoped legacy row), otherwise null. Callers translate null into a
 * 404 so foreign resources are indistinguishable from missing ones.
 */
/**
 * Why a command Job's template can't be saved (it hands a `{{param}}` to a
 * second parser — command-template-check.ts), or null. Checked when it is
 * saved: created, changed, or newly a command; a stored one keeps running.
 */
function unsafeCommand(
  runtime: string | undefined,
  template: string | undefined,
  before?: { agentRuntime: string; promptTemplate: string },
): string | null {
  if (runtime !== SHELL_RUNTIME || template === undefined) return null;
  if (before?.agentRuntime === SHELL_RUNTIME && before.promptTemplate === template) return null;
  return commandTemplateRefusal(template);
}

async function requireWorkflowInWorkspace(req: FastifyRequest, id: string) {
  const workflow = await workflowService.getWorkflow(id);
  if (!workflow) return null;
  const wsId = req.user?.workspaceId;
  if (wsId && workflow.workspaceId && workflow.workspaceId !== wsId) {
    return null;
  }
  // Someone else's private Job reads as missing (see services/ownership.ts).
  if (!canSee(workflow.ownerUserId, actorOf(req))) return null;
  return workflow;
}

/**
 * Resolve a workflow run by id, enforcing workspace ownership via its parent
 * workflow. Runs carry no workspace column of their own, so ownership is
 * derived from the workflow they belong to. Returns null (→ 404) for a
 * missing run or one whose workflow lives in another workspace.
 */
async function requireWorkflowRunInWorkspace(req: FastifyRequest, runId: string) {
  const run = await workflowService.getWorkflowRun(runId);
  if (!run) return null;
  const wsId = req.user?.workspaceId;
  if (wsId) {
    const parent = run.workflowId ? await workflowService.getWorkflow(run.workflowId) : null;
    if (parent && parent.workspaceId && parent.workspaceId !== wsId) {
      return null;
    }
    if (parent && !canSee(parent.ownerUserId, actorOf(req))) return null;
  }
  return run;
}

/** Whether the caller may act on a Job's run, by the Job's current owner. */
async function runChangeError(
  workflowId: string,
  req: FastifyRequest,
  action: "run" | "delete",
): Promise<string | null> {
  const job = await workflowService.getWorkflow(workflowId);
  return workChangeError(job?.ownerUserId, workActor(req), action);
}

export async function workflowRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  app.get(
    "/api/jobs/stats",
    {
      schema: {
        operationId: "getWorkflowRunStats",
        summary: "Get aggregated workflow run stats",
        description:
          "Returns counts of `workflow_runs` grouped by state for the current " +
          "workspace. No pagination — mirrors `/api/tasks/stats` so dashboards " +
          "can render a standalone-run stats bar symmetrically with repo-tasks.",
        tags: ["Workflows"],
        response: {
          200: WorkflowRunStatsResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const stats = await workflowService.getWorkflowRunStats(req.user?.workspaceId ?? null);
      reply.send({ stats });
    },
  );

  app.get(
    "/api/jobs",
    {
      schema: {
        operationId: "listWorkflows",
        summary: "List workflows",
        description:
          "List all workflow templates in the current workspace with aggregate " +
          "run stats: `runCount`, `lastRunAt`, `totalCostUsd`.",
        tags: ["Workflows"],
        response: {
          200: WorkflowListResponseSchema,
        },
      },
    },
    async (req, reply) => {
      // The organization's Jobs and the caller's own; admins see every one.
      const workflows = await workflowService.listWorkflowsWithStats(
        req.user?.workspaceId ?? undefined,
        actorOf(req),
      );
      reply.send({ workflows });
    },
  );

  app.post(
    "/api/jobs",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "createWorkflow",
        summary: "Create a workflow",
        description: "Create a new workflow template. Requires `member` role.",
        tags: ["Workflows"],
        body: createWorkflowSchema,
        response: {
          403: ErrorResponseSchema,
          201: WorkflowResponseSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const input = req.body;
      const unsafe = unsafeCommand(input.agentRuntime, input.promptTemplate);
      if (unsafe) return reply.status(400).send({ error: unsafe });
      const location = await validateRunLocation(
        {
          runTarget: input.runTarget,
          localHostId: input.localHostId,
          localDir: input.localDir,
          localSessionMode: input.localSessionMode,
          agentType: input.agentRuntime ?? "claude-code",
        },
        req.user?.id,
      );
      if (!location.ok) return reply.status(400).send({ error: location.error });
      const { owner, podSecrets: _podSecrets, ...fields } = input;
      const plan = await planNewWork(input, workActor(req), {
        agentType: input.agentRuntime ?? "claude-code",
        agentOptions: input.agentOptions,
        runsOn: location.location.runTarget === "local" ? "local" : "pod",
      });
      if (!plan.ok) return reply.status(plan.status).send({ error: plan.error });
      try {
        const workflow = await workflowService.createWorkflow({
          ...fields,
          ...location.location,
          ownerUserId: plan.ownerUserId,
          ...(plan.podSecrets !== undefined ? { podSecrets: plan.podSecrets } : {}),
          workspaceId: req.user?.workspaceId ?? undefined,
          createdBy: req.user?.id,
        });
        logAction({
          workspaceId: req.user?.workspaceId ?? null,
          userId: req.user?.id,
          action: "workflow.create",
          params: { name: input.name },
          result: { id: workflow.id },
          success: true,
        }).catch(() => {});
        reply.status(201).send({ workflow });
      } catch (err) {
        reply.status(400).send({ error: errorMessage(err) });
      }
    },
  );

  app.get(
    "/api/jobs/:id",
    {
      schema: {
        operationId: "getWorkflow",
        summary: "Get a workflow",
        description: "Fetch a single workflow template with aggregate run stats.",
        tags: ["Workflows"],
        params: IdParamsSchema,
        response: {
          200: WorkflowResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const workflow = await workflowService.getWorkflowWithStats(id);
      if (!workflow) return reply.status(404).send({ error: "Workflow not found" });
      const wsId = req.user?.workspaceId;
      if (wsId && workflow.workspaceId && workflow.workspaceId !== wsId) {
        return reply.status(404).send({ error: "Workflow not found" });
      }
      if (!canSee(workflow.ownerUserId, actorOf(req))) {
        return reply.status(404).send({ error: "Workflow not found" });
      }
      const [named] = await withManagedBy(await withOwnerNames([workflow]), "work_definitions");
      reply.send({ workflow: named });
    },
  );

  app.patch(
    "/api/jobs/:id",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "updateWorkflow",
        summary: "Update a workflow",
        description: "Partial update to a workflow template. Requires `member` role.",
        tags: ["Workflows"],
        params: IdParamsSchema,
        body: updateWorkflowSchema,
        response: {
          403: ErrorResponseSchema,
          200: WorkflowResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const input = req.body;
      const existing = await requireWorkflowInWorkspace(req, id);
      if (!existing) return reply.status(404).send({ error: "Workflow not found" });
      const changeErr = await workChangeError(existing.ownerUserId, workActor(req), "edit");
      if (changeErr) return reply.status(403).send({ error: changeErr });
      const unsafe = unsafeCommand(
        input.agentRuntime ?? existing.agentRuntime,
        input.promptTemplate ?? existing.promptTemplate,
        existing,
      );
      if (unsafe) return reply.status(400).send({ error: unsafe });

      // Re-validate the run location whenever anything that feeds it changes,
      // merging the patch over the stored row (a partial PATCH may only move
      // the dir, or only switch the agent runtime).
      const touchesLocation =
        input.runTarget !== undefined ||
        input.localHostId !== undefined ||
        input.localDir !== undefined ||
        input.localSessionMode !== undefined ||
        input.agentRuntime !== undefined;
      let patch: Parameters<typeof workflowService.updateWorkflow>[1] = input;
      if (touchesLocation) {
        const location = await validateRunLocation(
          {
            runTarget: input.runTarget ?? existing.runTarget,
            localHostId: input.localHostId !== undefined ? input.localHostId : existing.localHostId,
            localDir: input.localDir !== undefined ? input.localDir : existing.localDir,
            localSessionMode:
              input.localSessionMode !== undefined
                ? input.localSessionMode
                : existing.localSessionMode,
            // A command Job ("shell") runs anywhere: there is no agent to check.
            agentType: workflowService.agentTypeOf(input.agentRuntime ?? existing.agentRuntime),
          },
          req.user?.id,
        );
        if (!location.ok) return reply.status(400).send({ error: location.error });
        patch = { ...input, ...location.location };
      }
      const { owner: _owner, podSecrets: _podSecrets, ...patchFields } = patch as typeof input;
      const plan = await planWorkUpdate(existing, input, workActor(req), {
        agentType: patchFields.agentRuntime ?? existing.agentRuntime,
        runsOn: (patchFields.runTarget ?? existing.runTarget) === "local" ? "local" : "pod",
        touchesRuntime: touchesLocation,
      });
      if (!plan.ok) return reply.status(plan.status).send({ error: plan.error });
      const { ownerUserId, podSecrets } = plan;
      try {
        const workflow = await editAsPerson(id, input.enabled === true, () =>
          workflowService.updateWorkflow(id, {
            ...patchFields,
            ...(ownerUserId !== existing.ownerUserId ? { ownerUserId } : {}),
            ...(podSecrets !== undefined ? { podSecrets } : {}),
          }),
        );
        if (!workflow) return reply.status(404).send({ error: "Workflow not found" });
        logAction({
          workspaceId: req.user?.workspaceId ?? null,
          userId: req.user?.id,
          priorOwnerId: existing.ownerUserId ?? undefined,
          action:
            input.enabled !== undefined
              ? input.enabled
                ? "workflow.enable"
                : "workflow.disable"
              : "workflow.update",
          params: { workflowId: id, ...input },
          result: { id },
          success: true,
        }).catch(() => {});
        reply.send({ workflow });
      } catch (err) {
        reply.status(400).send({ error: errorMessage(err) });
      }
    },
  );

  app.post(
    "/api/jobs/:id/clone",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "cloneWorkflow",
        summary: "Clone a workflow",
        description:
          "Clone an existing workflow and its non-webhook triggers. The " +
          "clone has a new ID and is owned by the current workspace. " +
          "Requires `member` role.",
        tags: ["Workflows"],
        params: IdParamsSchema,
        response: {
          201: WorkflowResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const source = await requireWorkflowInWorkspace(req, id);
      if (!source) return reply.status(404).send({ error: "Workflow not found" });
      const cloned = await workflowService.cloneWorkflow(id, {
        workspaceId: req.user?.workspaceId ?? undefined,
        createdBy: req.user?.id,
      });
      if (!cloned) return reply.status(404).send({ error: "Workflow not found" });
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "workflow.clone",
        priorOwnerId: source.ownerUserId ?? undefined,
        params: { sourceWorkflowId: id },
        result: { id: cloned.id },
        success: true,
      }).catch(() => {});
      reply.status(201).send({ workflow: cloned });
    },
  );

  app.delete(
    "/api/jobs/:id",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "deleteWorkflow",
        summary: "Delete a workflow",
        description:
          "Delete a workflow and all of its runs. Returns 204 on success. " +
          "Requires `member` role.",
        tags: ["Workflows"],
        params: IdParamsSchema,
        response: {
          403: ErrorResponseSchema,
          204: z.null().describe("Workflow deleted"),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const existing = await requireWorkflowInWorkspace(req, id);
      if (!existing) return reply.status(404).send({ error: "Workflow not found" });
      const changeErr = await workChangeError(existing.ownerUserId, workActor(req), "delete");
      if (changeErr) return reply.status(403).send({ error: changeErr });
      const deleted = await workflowService.deleteWorkflow(id);
      if (!deleted) return reply.status(404).send({ error: "Workflow not found" });
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "workflow.delete",
        priorOwnerId: existing.ownerUserId,
        params: { workflowId: id },
        result: { id },
        success: true,
      }).catch(() => {});
      reply.status(204).send(null);
    },
  );

  // ── Workflow Runs ─────────────────────────────────────────────────────────

  app.post(
    "/api/jobs/:id/runs",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "createWorkflowRun",
        summary: "Create a workflow run",
        description:
          "Create a new workflow run and enqueue it for the workflow worker. " +
          "The run is returned immediately in `queued` state — monitor its " +
          "progress via `/api/workflow-runs/:id` or the WebSocket log stream. " +
          "Requires `member` role.",
        tags: ["Workflows"],
        params: IdParamsSchema,
        body: runWorkflowBodySchema,
        response: {
          403: ErrorResponseSchema,
          201: WorkflowRunResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const workflow = await requireWorkflowInWorkspace(req, id);
      if (!workflow) return reply.status(404).send({ error: "Workflow not found" });
      const changeErr = await workChangeError(workflow.ownerUserId, workActor(req), "run");
      if (changeErr) return reply.status(403).send({ error: changeErr });
      try {
        // createWorkflowRun enqueues on workflowRunQueue internally
        const run = await runAsPerson([id], () => workflowService.createWorkflowRun(id, req.body));

        logAction({
          workspaceId: req.user?.workspaceId ?? null,
          userId: req.user?.id,
          action: "workflow_run.create",
          params: { workflowId: id },
          result: { id: run.id },
          success: true,
        }).catch(() => {});
        reply.status(201).send({ run });
      } catch (err) {
        reply.status(400).send({ error: errorMessage(err) });
      }
    },
  );

  app.get(
    "/api/jobs/:id/runs",
    {
      schema: {
        operationId: "listWorkflowRuns",
        summary: "List runs for a workflow",
        description: "Return the most recent runs for a workflow, newest first.",
        tags: ["Workflows"],
        params: IdParamsSchema,
        querystring: limitQuerySchema,
        response: {
          200: WorkflowRunsListResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const workflow = await requireWorkflowInWorkspace(req, id);
      if (!workflow) return reply.status(404).send({ error: "Workflow not found" });
      const { limit } = req.query;
      const runs = await workflowService.listWorkflowRuns(id, limit ? parseInt(limit, 10) : 50);
      reply.send({ runs });
    },
  );

  app.get(
    "/api/workflow-runs/:id",
    {
      schema: {
        operationId: "getWorkflowRun",
        summary: "Get a workflow run",
        description: "Fetch a single workflow run by ID.",
        tags: ["Workflows"],
        params: IdParamsSchema,
        response: {
          200: WorkflowRunResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const run = await requireWorkflowRunInWorkspace(req, id);
      if (!run) return reply.status(404).send({ error: "Workflow run not found" });
      reply.send({ run });
    },
  );

  app.post(
    "/api/workflow-runs/:id/retry",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "retryWorkflowRun",
        summary: "Retry a workflow run",
        description:
          "Re-queue a failed workflow run, or start one now that is queued and waits to be " +
          "tried again. Returns 400 if the run is not retryable, 403 if " +
          "the Job is someone else's personal work. Requires `member` role.",
        tags: ["Workflows"],
        params: IdParamsSchema,
        response: {
          200: WorkflowRunResponseSchema,
          403: ErrorResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const existing = await requireWorkflowRunInWorkspace(req, id);
      if (!existing) return reply.status(404).send({ error: "Workflow run not found" });
      // A retry runs again with the Job owner's credentials: only they may.
      const changeErr = await runChangeError(existing.workflowId, req, "run");
      if (changeErr) return reply.status(403).send({ error: changeErr });
      try {
        const run = await runAsPerson([id], () => workflowService.retryWorkflowRun(id));
        logAction({
          workspaceId: req.user?.workspaceId ?? null,
          userId: req.user?.id,
          action: "workflow_run.retry",
          params: { workflowRunId: id },
          result: { id },
          success: true,
        }).catch(() => {});
        reply.send({ run });
      } catch (err) {
        reply.status(400).send({ error: errorMessage(err) });
      }
    },
  );

  app.post(
    "/api/workflow-runs/:id/cancel",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "cancelWorkflowRun",
        summary: "Cancel a workflow run",
        description:
          "Cancel a running workflow run. Returns 400 if the run is not cancellable, 403 if " +
          "the Job is someone else's personal work (admins may). Requires `member` role.",
        tags: ["Workflows"],
        params: IdParamsSchema,
        response: {
          200: WorkflowRunResponseSchema,
          403: ErrorResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const existing = await requireWorkflowRunInWorkspace(req, id);
      if (!existing) return reply.status(404).send({ error: "Workflow run not found" });
      // Stopping a personal Job's run is its owner's (or an admin's) to do.
      const changeErr = await runChangeError(existing.workflowId, req, "delete");
      if (changeErr) return reply.status(403).send({ error: changeErr });
      try {
        const run = await cancelAsPerson([id], () => workflowService.cancelWorkflowRun(id));
        logAction({
          workspaceId: req.user?.workspaceId ?? null,
          userId: req.user?.id,
          action: "workflow_run.cancel",
          params: { workflowRunId: id },
          result: { id },
          success: true,
        }).catch(() => {});
        reply.send({ run });
      } catch (err) {
        reply.status(400).send({ error: errorMessage(err) });
      }
    },
  );

  app.get(
    "/api/workflow-runs/:id/logs",
    {
      schema: {
        operationId: "getWorkflowRunLogs",
        summary: "Get workflow run logs",
        description: "Return aggregated logs for a workflow run.",
        tags: ["Workflows"],
        params: IdParamsSchema,
        querystring: logsQuerySchema,
        response: {
          200: WorkflowRunLogsResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const run = await requireWorkflowRunInWorkspace(req, id);
      if (!run) return reply.status(404).send({ error: "Workflow run not found" });
      const opts = req.query;
      const logs = await workflowService.getWorkflowRunLogs(id, opts);
      reply.send({ logs });
    },
  );
}
