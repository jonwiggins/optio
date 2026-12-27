import { errorMessage } from "../utils/log-errors.js";
import { agentTerminalEnabled } from "../services/agent-terminal.js";
import {
  subagentHistoryParams,
  subagentHistoryQuery,
  subagentSchema,
} from "../schemas/subagent.js";
import { LocalTranscriptEntrySchema } from "../schemas/local.js";
import { deleteSessionText, TextNotDeletable } from "../services/session-text-service.js";
import { workflowPodsLeft } from "../services/workflow-pool-service.js";
import { isAuthDisabled } from "../services/oauth/index.js";
import { canJoinSession } from "../services/session-sharing-service.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { eq, and, isNull } from "drizzle-orm";
import * as sessionService from "../services/interactive-session-service.js";
import { db } from "../db/client.js";
import { repos } from "../db/schema.js";
import { logAction } from "../services/optio-action-service.js";
import { ErrorResponseSchema, IdParamsSchema } from "../schemas/common.js";
import {
  InteractiveSessionSchema,
  SessionChatEventSchema,
  SessionModelConfigSchema,
  SessionPrSchema,
} from "../schemas/session.js";
import { requireRole } from "../plugins/auth.js";

const sessionChatQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(5000)
      .default(1000)
      .describe("How many of the newest events to return (oldest first)"),
  })
  .describe("Query parameters for session chat history");

const SessionChatResponseSchema = z
  .object({
    events: z.array(SessionChatEventSchema),
  })
  .describe("Persisted chat events for a session, oldest first");

const listSessionsQuerySchema = z
  .object({
    repoUrl: z.string().optional().describe("Filter by exact repo URL"),
    state: z.string().optional().describe("Filter by session state"),
    limit: z.coerce.number().int().min(1).max(1000).default(50).describe("Page size (1–1000)"),
    offset: z.coerce.number().int().min(0).default(0).describe("Offset from start"),
  })
  .describe("List sessions query parameters");

const createSessionSchema = z
  .object({
    repoUrl: z.string().url().describe("Repository URL for the session to check out"),
    title: z.string().max(200).optional().describe("A name for the session"),
  })
  .describe("Body for creating a new interactive session");

const addSessionPrSchema = z
  .object({
    prUrl: z.string().min(1).describe("Pull request URL"),
    prNumber: z.number().int().positive().describe("Pull request number"),
  })
  .describe("Body for attaching a PR to a session");

const activeCountQuerySchema = z
  .object({
    repoUrl: z.string().optional().describe("Scope the count to a single repo"),
  })
  .describe("Query parameters for active session count");

const SessionListResponseSchema = z
  .object({
    sessions: z.array(InteractiveSessionSchema),
    activeCount: z.number().int(),
  })
  .describe("Paginated session list with active count");

const SessionDetailResponseSchema = z
  .object({
    session: InteractiveSessionSchema,
    modelConfig: SessionModelConfigSchema.nullable(),
    agentTerminal: z.boolean().optional(),
    podTextLeft: z
      .boolean()
      .optional()
      .describe("Its chat text was deleted, but the pod that also has it could not be"),
  })
  .describe("Session + repo model configuration");

const SessionResponseSchema = z
  .object({
    session: InteractiveSessionSchema,
  })
  .describe("Single session envelope");

const SessionPrListResponseSchema = z
  .object({
    prs: z.array(SessionPrSchema),
  })
  .describe("List of PRs opened during a session");

const SessionPrResponseSchema = z
  .object({
    pr: SessionPrSchema,
  })
  .describe("Single session PR envelope");

const ActiveCountResponseSchema = z
  .object({
    count: z.number().int(),
  })
  .describe("Active session count");

const SessionStatsSchema = z
  .object({
    total: z.number().int(),
    active: z.number().int(),
    ended: z.number().int(),
  })
  .describe(
    "Counts of interactive sessions grouped by state. `ended` is windowed " +
      "to the last 24 hours.",
  );

const SessionStatsResponseSchema = z
  .object({
    stats: SessionStatsSchema,
  })
  .describe("Aggregated session counts for the current workspace");

export async function sessionRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  app.get(
    "/api/sessions",
    {
      schema: {
        operationId: "listSessions",
        summary: "List interactive sessions",
        description:
          "Return all interactive sessions for the current user, with " +
          "filters on `repoUrl` and `state` plus offset-based pagination. " +
          "The response also includes the active session count across the " +
          "same scope for header badges.",
        tags: ["Sessions"],
        querystring: listSessionsQuerySchema,
        response: {
          200: SessionListResponseSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { repoUrl, state, limit, offset } = req.query;
      const sessions = await sessionService.listSessions({
        repoUrl,
        state,
        limit,
        offset,
        userId: req.user?.id,
        workspaceId: req.user?.workspaceId ?? null,
      });
      const activeCount = await sessionService.getActiveSessionCount(
        repoUrl,
        req.user?.workspaceId ?? null,
        req.user?.id,
      );
      reply.send({ sessions, activeCount });
    },
  );

  app.get(
    "/api/sessions/stats",
    {
      schema: {
        operationId: "getSessionStats",
        summary: "Get aggregated interactive session stats",
        description:
          "Returns counts of `interactive_sessions` grouped by state for the " +
          "current workspace. Mirrors `/api/tasks/stats` so dashboards can " +
          "render a Sessions stats bar symmetrically with tasks. The `ended` " +
          "bucket is windowed to the last 24 hours so the bar reflects " +
          "recent activity rather than lifetime totals.",
        tags: ["Sessions"],
        response: {
          200: SessionStatsResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const stats = await sessionService.getSessionStats(req.user?.workspaceId ?? null);
      reply.send({ stats });
    },
  );

  app.get(
    "/api/sessions/active-count",
    {
      schema: {
        operationId: "getActiveSessionCount",
        summary: "Get the active session count",
        description:
          "Returns the current number of active interactive sessions, " +
          "optionally scoped to a single repo URL. Used for header " +
          "indicator badges in the web UI.",
        tags: ["Sessions"],
        querystring: activeCountQuerySchema,
        response: {
          200: ActiveCountResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { repoUrl } = req.query;
      const count = await sessionService.getActiveSessionCount(
        repoUrl,
        req.user?.workspaceId ?? null,
        req.user?.id,
      );
      reply.send({ count });
    },
  );

  app.get(
    "/api/sessions/:id",
    {
      schema: {
        operationId: "getSession",
        summary: "Get an interactive session",
        description:
          "Fetch a single session by ID plus the repo-configured Claude " +
          "model (used by the web UI model picker). Returns 404 if the " +
          "session does not exist or does not belong to the current user.",
        tags: ["Sessions"],
        params: IdParamsSchema,
        response: {
          200: SessionDetailResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const session = await sessionService.getSession(id);
      if (!session) return reply.status(404).send({ error: "Session not found" });

      if (!(await canJoinSession("pod", session, req.user))) {
        return reply.status(404).send({ error: "Session not found" });
      }

      let modelConfig: { claudeModel: string; availableModels: string[] } | null = null;
      try {
        const [repoConfig] = await db
          .select()
          .from(repos)
          .where(
            and(
              eq(repos.repoUrl, session.repoUrl),
              session.workspaceId
                ? eq(repos.workspaceId, session.workspaceId)
                : isNull(repos.workspaceId),
            ),
          );
        modelConfig = {
          claudeModel: repoConfig?.claudeModel ?? "sonnet",
          availableModels: ["haiku", "sonnet", "opus"],
        };
      } catch {
        // Non-critical
      }

      reply.send({
        session,
        modelConfig,
        ...(agentTerminalEnabled(session) ? { agentTerminal: true } : {}),
        ...(session.movedFrom?.textDeletedAt && (await workflowPodsLeft(id))
          ? { podTextLeft: true }
          : {}),
      });
    },
  );

  app.post(
    "/api/sessions",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "createSession",
        summary: "Create an interactive session",
        description:
          "Provision a new interactive session for the given repository. " +
          "The session is created in `active` state; the worker then spins " +
          "up the pod asynchronously.",
        tags: ["Sessions"],
        body: createSessionSchema,
        response: {
          201: SessionResponseSchema,
          400: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const input = req.body;
      const userId = req.user?.id;
      const session = await sessionService.createSession({
        repoUrl: input.repoUrl,
        userId,
        workspaceId: req.user?.workspaceId ?? null,
        title: input.title,
      });
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "session.create",
        params: { repoUrl: input.repoUrl },
        result: { id: session.id },
        success: true,
      }).catch(() => {});
      reply.status(201).send({ session });
    },
  );

  app.patch(
    "/api/sessions/:id",
    {
      preHandler: requireRole("member"),
      schema: {
        operationId: "renameSession",
        summary: "Rename an interactive session",
        tags: ["Sessions"],
        params: IdParamsSchema,
        body: z.object({ title: z.string().trim().min(1).max(200) }),
        response: { 200: SessionResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const session = await sessionService.getSession(id);
      if (
        !session ||
        !(await canJoinSession("pod", session, req.user)) ||
        (req.user?.id && session.userId && session.userId !== req.user.id)
      ) {
        return reply.status(404).send({ error: "Session not found" });
      }
      const updated = await sessionService.renameSession(id, req.body.title);
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "session.rename",
        params: { sessionId: id },
        result: { id },
        success: true,
      }).catch(() => {});
      return reply.send({ session: updated });
    },
  );

  app.post(
    "/api/sessions/:id/end",
    {
      schema: {
        operationId: "endSession",
        summary: "End an interactive session",
        description:
          "Terminate a session. The session is marked `ended` and the " +
          "backing pod is torn down. Returns the updated session record.",
        tags: ["Sessions"],
        params: IdParamsSchema,
        response: {
          200: SessionResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const session = await sessionService.getSession(id);
      if (!session) return reply.status(404).send({ error: "Session not found" });

      if (
        !(await canJoinSession("pod", session, req.user)) ||
        (req.user?.id && session.userId && session.userId !== req.user.id)
      ) {
        return reply.status(404).send({ error: "Session not found" });
      }

      try {
        const updated = await sessionService.endSession(id);
        logAction({
          workspaceId: req.user?.workspaceId ?? null,
          userId: req.user?.id,
          action: "session.end",
          params: { sessionId: id },
          result: { id },
          success: true,
        }).catch(() => {});
        reply.send({ session: updated });
      } catch (err) {
        reply.status(400).send({ error: errorMessage(err) });
      }
    },
  );

  app.get(
    "/api/sessions/:id/subagents",
    {
      schema: {
        operationId: "listPodSessionSubagents",
        summary: "List subagents for a pod session",
        tags: ["Sessions"],
        params: IdParamsSchema,
        response: { 200: z.object({ agents: z.array(subagentSchema) }), 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const session = await sessionService.getSession(req.params.id);
      if (!session || !(await canJoinSession("pod", session, req.user)))
        return reply.status(404).send({ error: "Session not found" });
      return { agents: await sessionService.listSessionSubagents(session.id) };
    },
  );

  app.get(
    "/api/sessions/:id/subagents/:agentId",
    {
      schema: {
        operationId: "getPodSubagentHistory",
        summary: "Read a pod subagent transcript",
        tags: ["Sessions"],
        params: subagentHistoryParams,
        querystring: subagentHistoryQuery,
        response: {
          200: z.object({ entries: z.array(LocalTranscriptEntrySchema) }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const session = await sessionService.getSession(req.params.id);
      if (!session || !(await canJoinSession("pod", session, req.user)))
        return reply.status(404).send({ error: "Session not found" });
      return {
        entries: await sessionService.sessionSubagentHistory(
          session.id,
          req.params.agentId,
          req.query.after,
          req.query.limit,
        ),
      };
    },
  );

  app.get(
    "/api/sessions/:id/chat",
    {
      schema: {
        operationId: "getSessionChat",
        summary: "Get persisted chat history for a session",
        description:
          "Returns the newest `limit` persisted chat events for a session " +
          "(default 1000, up to the 5000 a session keeps), in chronological " +
          "order. Used by the web UI to rehydrate the conversation when the " +
          "session detail page mounts, so navigating away and back doesn't " +
          "lose history. The session WebSocket also replays history on " +
          "connect, but this REST endpoint is the primary loader to mirror " +
          "how `useLogs` / `useWorkflowRunLogs` work.",
        tags: ["Sessions"],
        params: IdParamsSchema,
        querystring: sessionChatQuerySchema,
        response: {
          200: SessionChatResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const session = await sessionService.getSession(id);
      if (!session) return reply.status(404).send({ error: "Session not found" });

      if (!(await canJoinSession("pod", session, req.user))) {
        return reply.status(404).send({ error: "Session not found" });
      }

      const { limit } = req.query;
      const events = await sessionService.listSessionChatEvents(id, { limit });
      reply.send({ events });
    },
  );

  app.delete(
    "/api/sessions/:id/chat",
    {
      schema: {
        operationId: "deleteSessionChatText",
        summary: "Delete the chat text of an ended session moved from a machine",
        description:
          "For the session's owner, signed in: not with an API key, so not for an agent " +
          "either. Deletes the stored messages, prompts, approvals and links for good, then " +
          "the session's pod with its copy of the conversation. The session, its usage and " +
          "cost, and the original on the machine stay. 409 until the session has ended and " +
          "stopped. `podTextLeft` when the pod couldn't be deleted: call it again to retry.",
        tags: ["Sessions"],
        params: IdParamsSchema,
        response: {
          200: z.object({ session: InteractiveSessionSchema, podTextLeft: z.boolean() }),
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const session = await sessionService.getSession(id);
      if (
        !session ||
        !(await canJoinSession("pod", session, req.user)) ||
        (!isAuthDisabled() && (!req.user || session.userId !== req.user.id))
      )
        return reply.status(404).send({ error: "Session not found" });
      if (req.authenticatedByApiKey)
        return reply
          .status(403)
          .send({ error: "Sign in to Optio to delete chat text. An API key can't." });
      try {
        const { podTextLeft } = await deleteSessionText(id);
        logAction({
          workspaceId: req.user?.workspaceId ?? null,
          userId: req.user?.id,
          action: "session.delete_chat_text",
          params: { sessionId: id },
          result: { id, podTextLeft },
          success: true,
        }).catch(() => {});
        return reply.send({ session: (await sessionService.getSession(id))!, podTextLeft });
      } catch (err) {
        if (!(err instanceof TextNotDeletable)) throw err;
        return reply.status(409).send({ error: errorMessage(err) });
      }
    },
  );

  app.get(
    "/api/sessions/:id/prs",
    {
      schema: {
        operationId: "listSessionPrs",
        summary: "List PRs opened during a session",
        description: "Return all PRs recorded against a session, chronological.",
        tags: ["Sessions"],
        params: IdParamsSchema,
        response: {
          200: SessionPrListResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const session = await sessionService.getSession(id);
      if (!session) return reply.status(404).send({ error: "Session not found" });

      if (!(await canJoinSession("pod", session, req.user))) {
        return reply.status(404).send({ error: "Session not found" });
      }

      const prs = await sessionService.getSessionPrs(id);
      reply.send({ prs });
    },
  );

  app.post(
    "/api/sessions/:id/prs",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "addSessionPr",
        summary: "Attach a PR to a session",
        description:
          "Record a pull request against a session so the session knows " +
          "which PRs it has produced. Called by the web UI after the " +
          "agent opens a PR during a session.",
        tags: ["Sessions"],
        params: IdParamsSchema,
        body: addSessionPrSchema,
        response: {
          201: SessionPrResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const session = await sessionService.getSession(id);
      if (!session) return reply.status(404).send({ error: "Session not found" });

      if (!(await canJoinSession("pod", session, req.user))) {
        return reply.status(404).send({ error: "Session not found" });
      }

      const body = req.body;
      const pr = await sessionService.addSessionPr(id, body.prUrl, body.prNumber);
      reply.status(201).send({ pr });
    },
  );
}
