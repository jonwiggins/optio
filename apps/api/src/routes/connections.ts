import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { workActor } from "../services/work-ownership.js";
import { withOwnerNames } from "../services/ownership.js";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import * as connectionService from "../services/connection-service.js";
import { requireRole } from "../plugins/auth.js";
import { logAction } from "../services/optio-action-service.js";
import { ErrorResponseSchema, IdParamsSchema } from "../schemas/common.js";
import { WorkEnvironmentEntrySchema } from "../schemas/work.js";
import { connectionCatalog } from "../services/connection-catalog-service.js";
import { FeatureUnavailableError, connectionProviderRefusal } from "../services/feature-guard.js";
import {
  ConnectionProviderSchema,
  ConnectionSchema,
  ConnectionAssignmentSchema,
} from "../schemas/integration.js";
import { withManagedBy } from "../services/config/managed.js";

// ── Request schemas ───────────────────────────────────────────────────────

const SlugParamsSchema = z
  .object({ slug: z.string().describe("Provider slug (e.g. 'notion', 'postgres')") })
  .describe("Path parameters: provider slug");

const createProviderSchema = z
  .object({
    slug: z.string().min(1).describe("Unique slug for the provider"),
    name: z.string().min(1).describe("Display name"),
    description: z.string().optional(),
    icon: z.string().optional(),
    category: z.string().optional().describe("Category: productivity | database | cloud | custom"),
    type: z.string().optional().describe("Provider type: mcp | http | database"),
    configSchema: z.record(z.unknown()).optional().describe("JSON Schema for setup form"),
    requiredSecrets: z.array(z.string()).optional(),
    mcpConfig: z
      .object({
        command: z.string(),
        args: z.array(z.string()),
        envMapping: z.record(z.string()),
        installCommand: z.string().optional(),
        env: z
          .record(z.string())
          .optional()
          .describe("Static env, `{{key}}` templates over config"),
        enabledBy: z.string().optional().describe("Tools only when this boolean config key is on"),
      })
      .optional(),
    shellEnv: z
      .record(z.string())
      .optional()
      .describe("Vars exported into the agent's shell, `{{key}}` templates over config"),
    note: z.string().optional().describe("Text given to the agent on how to use the service"),
    healthCheck: z
      .union([
        z.object({
          kind: z.literal("http"),
          method: z.enum(["GET", "POST"]).optional(),
          url: z.string(),
          headers: z.record(z.string()).optional(),
          expectStatus: z.number().int().optional(),
        }),
        z.object({ kind: z.literal("aws-sts") }),
      ])
      .optional(),
    capabilities: z.array(z.string()).optional(),
    docsUrl: z.string().optional(),
  })
  .describe("Body for creating a custom connection provider");

const createConnectionSchema = z
  .object({
    name: z.string().min(1).describe("Display name for the connection"),
    providerSlug: z.string().optional().describe("Provider slug (resolves to providerId)"),
    providerId: z.string().optional().describe("Provider UUID"),
    config: z.record(z.unknown()).optional().describe("Provider-specific configuration"),
    scope: z.string().optional().describe("'global' or repo URL"),
    repoUrl: z.string().optional().describe("Repo URL (sets scope automatically)"),
    enabled: z.boolean().optional(),
    owner: z
      .enum(["workspace", "me"])
      .optional()
      .describe(
        "`workspace` (default, admins only) or `me`: a personal connection reaches only work you own",
      ),
    assignments: z
      .array(
        z.object({
          repoId: z.string().uuid().nullable().optional().describe("Repo ID or null for all repos"),
          agentTypes: z.array(z.string()).optional().describe("Agent types or empty for all"),
          permission: z.string().optional().describe("Permission: read | write | full"),
        }),
      )
      .optional()
      .describe("Inline assignment creation"),
  })
  .describe("Body for creating a connection");

const updateConnectionSchema = z
  .object({
    name: z.string().min(1).optional(),
    config: z
      .record(z.unknown())
      .optional()
      .describe(
        "Merged into the stored config. A secret field omitted or empty keeps its value; null clears it.",
      ),
    enabled: z.boolean().optional(),
    exportShellEnv: z
      .boolean()
      .optional()
      .describe("Whether the provider's shell env is exported into the agent's shell"),
    assignments: z
      .array(
        z.object({
          id: z.string().uuid().optional(),
          repoId: z.string().uuid().nullable().optional(),
          agentTypes: z.array(z.string()).nullable().optional(),
          permission: z.string().optional(),
          enabled: z.boolean().optional(),
        }),
      )
      .optional()
      .describe("When given, replaces global assignments and assignments in this workspace"),
  })
  .describe("Partial update to a connection");

const createAssignmentSchema = z
  .object({
    repoId: z.string().uuid().nullable().optional().describe("Repo ID or null for all repos"),
    agentTypes: z.array(z.string()).optional().describe("Agent types or empty for all"),
    permission: z.string().optional().describe("Permission: read | write | full"),
  })
  .describe("Body for creating a connection assignment");

const updateAssignmentSchema = z
  .object({
    agentTypes: z.array(z.string()).optional(),
    permission: z.string().optional(),
    enabled: z.boolean().optional(),
  })
  .describe("Partial update to a connection assignment");

// ── Response schemas ──────────────────────────────────────────────────────

const ProvidersListResponse = z.object({ providers: z.array(ConnectionProviderSchema) });
const ProviderResponse = z.object({ provider: ConnectionProviderSchema });
const ConnectionsListResponse = z.object({ connections: z.array(ConnectionSchema) });
const ConnectionResponse = z.object({ connection: ConnectionSchema });
const AssignmentsListResponse = z.object({ assignments: z.array(ConnectionAssignmentSchema) });
const AssignmentResponse = z.object({ assignment: ConnectionAssignmentSchema });

// ── Routes ────────────────────────────────────────────────────────────────

/**
 * Resolve a connection by id, enforcing workspace ownership. On a missing or
 * foreign connection it sends a 404 (foreign resources are indistinguishable
 * from missing ones) and returns null; otherwise returns the connection.
 * Callers must `return` when null is received.
 *
 * `see` follows `GET /api/connections/:id` (someone else's private
 * connection is a 404 to a member). `change` follows `PATCH`: the
 * organization's need an admin, a private one its owner — assignments decide
 * which work gets a connection's credentials, so they change by the same rule.
 */
async function requireOwnedConnection(
  req: FastifyRequest,
  reply: FastifyReply,
  connectionId: string,
  access: "see" | "change" = "see",
): Promise<Awaited<ReturnType<typeof connectionService.getConnection>>> {
  const conn = await connectionService.getConnection(connectionId, req.user?.workspaceId ?? null);
  if (!conn) {
    reply.status(404).send({ error: "Connection not found" });
    return null;
  }
  const wsId = req.user?.workspaceId;
  if (wsId && conn.workspaceId && conn.workspaceId !== wsId) {
    reply.status(404).send({ error: "Connection not found" });
    return null;
  }
  const actor = workActor(req);
  if (conn.ownerUserId && conn.ownerUserId !== actor.userId && !actor.isAdmin) {
    reply.status(404).send({ error: "Connection not found" });
    return null;
  }
  if (access === "change") {
    const allowed = conn.ownerUserId ? conn.ownerUserId === actor.userId : actor.isAdmin;
    if (!allowed) {
      reply.status(403).send({
        error: conn.ownerUserId
          ? "Only its owner can change a personal connection"
          : "Forbidden: requires admin role",
      });
      return null;
    }
  }
  return conn;
}

export async function connectionRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  // ── Provider routes ───────────────────────────────────────────────────

  app.get(
    "/api/connection-providers",
    {
      schema: {
        operationId: "listConnectionProviders",
        summary: "List connection providers",
        description:
          "List all available connection providers (built-in + workspace-scoped custom ones).",
        tags: ["Repos & Integrations"],
        response: { 200: ProvidersListResponse },
      },
    },
    async (req, reply) => {
      const workspaceId = req.user?.workspaceId ?? null;
      const providers = await connectionService.listProviders(workspaceId);
      reply.send({ providers });
    },
  );

  app.get(
    "/api/connection-providers/:slug",
    {
      schema: {
        operationId: "getConnectionProviderBySlug",
        summary: "Get a connection provider by slug",
        description: "Fetch a single connection provider by its slug.",
        tags: ["Repos & Integrations"],
        params: SlugParamsSchema,
        response: { 200: ProviderResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const workspaceId = req.user?.workspaceId ?? null;
      const provider = await connectionService.getProviderBySlug(req.params.slug, workspaceId);
      if (!provider || (provider.builtIn && connectionProviderRefusal(provider.slug)))
        return reply.status(404).send({ error: "Connection provider not found" });
      reply.send({ provider });
    },
  );

  app.post(
    "/api/connection-providers",
    {
      preHandler: [requireRole("admin")],
      schema: {
        operationId: "createConnectionProvider",
        summary: "Create a custom connection provider",
        description: "Register a new custom connection provider.",
        tags: ["Repos & Integrations"],
        body: createProviderSchema,
        response: { 201: ProviderResponse },
      },
    },
    async (req, reply) => {
      const workspaceId = req.user?.workspaceId ?? null;
      const provider = await connectionService.createProvider(req.body, workspaceId);
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "connection_provider.create",
        params: { slug: req.body.slug, name: req.body.name },
        result: { id: provider.id },
        success: true,
      }).catch(() => {});
      reply.status(201).send({ provider });
    },
  );

  // ── Connection routes ─────────────────────────────────────────────────

  app.get(
    "/api/connections",
    {
      schema: {
        operationId: "listConnections",
        summary: "List connections",
        description: "List all configured connections with joined provider info.",
        tags: ["Repos & Integrations"],
        response: { 200: ConnectionsListResponse },
      },
    },
    async (req, reply) => {
      const workspaceId = req.user?.workspaceId ?? null;
      const actor = workActor(req);
      // Private connections: their owner's (and, by name, admins').
      const conns = await withOwnerNames(
        (await connectionService.listConnections(workspaceId)).filter(
          (c) => !c.ownerUserId || c.ownerUserId === actor.userId || actor.isAdmin,
        ),
      );
      reply.send({ connections: await withManagedBy(conns, "connections") });
    },
  );

  app.get(
    "/api/connections/catalog",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "listConnectionCatalog",
        summary: "Everything work can be connected to",
        description:
          "Provider connections, bare secrets, and hand-written MCP servers as one list — a " +
          "logo, a name, whose it is, and what it gives the agent (`parts`). `kind` says " +
          "which setting a toggle changes. Deployment secrets are left out.",
        tags: ["Repos & Integrations"],
        response: { 200: z.object({ entries: z.array(WorkEnvironmentEntrySchema) }) },
      },
    },
    async (req, reply) => {
      // Connections of providers the deployment leaves out aren't offered (OPTIO_CONNECTION_PROVIDERS).
      const entries = (await connectionCatalog(workActor(req))).filter(
        (e) => e.kind !== "connection" || !connectionProviderRefusal(e.providerSlug),
      );
      reply.send({ entries });
    },
  );

  app.post(
    "/api/connections",
    {
      // Members add their own (`owner: me`); the organization's need an admin.
      preHandler: [requireRole("member")],
      schema: {
        operationId: "createConnection",
        summary: "Create a connection",
        description: "Create a new connection instance. Optionally provide inline assignments.",
        tags: ["Repos & Integrations"],
        body: createConnectionSchema,
        response: {
          201: ConnectionResponse,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const workspaceId = req.user?.workspaceId ?? null;
      const actor = workActor(req);
      const { owner, ...input } = req.body;
      const ownerUserId = owner === "me" && actor.userId ? actor.userId : null;
      if (!ownerUserId && !actor.isAdmin) {
        return reply
          .status(403)
          .send({ error: "Only admins can add a connection for the organization" });
      }
      let conn;
      try {
        conn = await connectionService.createConnection({ ...input, ownerUserId }, workspaceId);
      } catch (err) {
        if (err instanceof connectionService.AssignmentRepoNotFoundError) {
          return reply.status(404).send({ error: err.message });
        }
        if (err instanceof FeatureUnavailableError) {
          return reply.status(400).send({ error: err.message });
        }
        throw err;
      }
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "connection.create",
        params: { name: req.body.name, providerSlug: req.body.providerSlug },
        result: { id: conn.id },
        success: true,
      }).catch(() => {});
      reply.status(201).send({ connection: conn });
    },
  );

  app.get(
    "/api/connections/:id",
    {
      schema: {
        operationId: "getConnection",
        summary: "Get a connection",
        description: "Fetch a single connection by ID, including provider info and assignments.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        response: { 200: ConnectionResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const conn = await requireOwnedConnection(req, reply, req.params.id);
      if (!conn) return;
      reply.send({ connection: (await withManagedBy([conn], "connections"))[0] });
    },
  );

  app.patch(
    "/api/connections/:id",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "updateConnection",
        summary: "Update a connection",
        description: "Partial update to a connection.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        body: updateConnectionSchema,
        response: { 403: ErrorResponseSchema, 200: ConnectionResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const existing = await connectionService.getConnection(
        req.params.id,
        req.user?.workspaceId ?? null,
      );
      if (!existing) return reply.status(404).send({ error: "Connection not found" });
      const wsId = req.user?.workspaceId;
      if (wsId && existing.workspaceId && existing.workspaceId !== wsId) {
        return reply.status(404).send({ error: "Connection not found" });
      }
      {
        // The organization's: admins. A personal one: its owner (admins may delete it).
        const actor = workActor(req);
        const allowed = existing.ownerUserId
          ? existing.ownerUserId === actor.userId
          : actor.isAdmin;
        if (!allowed) {
          return reply.status(403).send({
            error: existing.ownerUserId
              ? "Only its owner can change a personal connection"
              : "Forbidden: requires admin role",
          });
        }
      }
      let conn;
      try {
        conn = await connectionService.updateConnection(req.params.id, req.body, wsId ?? null);
      } catch (err) {
        if (err instanceof connectionService.AssignmentRepoNotFoundError) {
          return reply.status(404).send({ error: err.message });
        }
        throw err;
      }
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "connection.update",
        params: { connectionId: req.params.id, ...req.body },
        result: { id: req.params.id },
        success: true,
      }).catch(() => {});
      reply.send({ connection: conn });
    },
  );

  app.delete(
    "/api/connections/:id",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "deleteConnection",
        summary: "Delete a connection",
        description: "Delete a connection and all its assignments. Returns 204 on success.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        response: { 403: ErrorResponseSchema, 204: z.null(), 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const existing = await connectionService.getConnection(
        req.params.id,
        req.user?.workspaceId ?? null,
      );
      if (!existing) return reply.status(404).send({ error: "Connection not found" });
      const wsId = req.user?.workspaceId;
      if (wsId && existing.workspaceId && existing.workspaceId !== wsId) {
        return reply.status(404).send({ error: "Connection not found" });
      }
      {
        // The organization's: admins. A personal one: its owner (admins may delete it).
        const actor = workActor(req);
        const allowed = existing.ownerUserId
          ? existing.ownerUserId === actor.userId || actor.isAdmin
          : actor.isAdmin;
        if (!allowed) {
          return reply.status(403).send({
            error: existing.ownerUserId
              ? "Only its owner can change a personal connection"
              : "Forbidden: requires admin role",
          });
        }
      }
      await connectionService.deleteConnection(req.params.id);
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "connection.delete",
        priorOwnerId: existing.ownerUserId,
        params: { connectionId: req.params.id },
        result: { id: req.params.id },
        success: true,
      }).catch(() => {});
      reply.status(204).send(null);
    },
  );

  app.post(
    "/api/connections/:id/test",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "testConnection",
        summary: "Test connection health",
        description:
          "Run the provider's health check with the connection's own values and record the " +
          "outcome. The organization's connections need an admin; a private one its owner.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        response: { 200: ConnectionResponse, 403: ErrorResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      try {
        const existing = await connectionService.getConnection(
          req.params.id,
          req.user?.workspaceId ?? null,
        );
        if (!existing) return reply.status(404).send({ error: "Connection not found" });
        const wsId = req.user?.workspaceId;
        if (wsId && existing.workspaceId && existing.workspaceId !== wsId) {
          return reply.status(404).send({ error: "Connection not found" });
        }
        const actor = workActor(req);
        const allowed = existing.ownerUserId
          ? existing.ownerUserId === actor.userId
          : actor.isAdmin;
        if (!allowed) {
          return reply.status(403).send({ error: "You can't test this connection" });
        }
        const conn = await connectionService.testConnection(req.params.id, wsId ?? null);
        logAction({
          workspaceId: req.user?.workspaceId ?? null,
          userId: req.user?.id,
          action: "connection.test",
          params: { id: req.params.id },
          result: { status: conn.status },
          success: conn.status === "healthy",
        }).catch(() => {});
        reply.send({ connection: conn });
      } catch (err) {
        if (err instanceof Error && err.message === "Connection not found") {
          return reply.status(404).send({ error: "Connection not found" });
        }
        throw err;
      }
    },
  );

  // ── Assignment routes ─────────────────────────────────────────────────

  app.get(
    "/api/connections/:id/assignments",
    {
      schema: {
        operationId: "listConnectionAssignments",
        summary: "List connection assignments",
        description: "List global and workspace repo assignments for a connection.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        response: { 200: AssignmentsListResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const conn = await requireOwnedConnection(req, reply, req.params.id);
      if (!conn) return;
      reply.send({ assignments: conn.assignments ?? [] });
    },
  );

  app.post(
    "/api/connections/:id/assignments",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "createConnectionAssignment",
        summary: "Create a connection assignment",
        description: "Assign a connection to a repo/agent combination. Requires `member` role.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        body: createAssignmentSchema,
        response: { 201: AssignmentResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const conn = await requireOwnedConnection(req, reply, req.params.id, "change");
      if (!conn) return;
      let assignment;
      try {
        assignment = await connectionService.createAssignment(
          req.params.id,
          req.body,
          req.user?.workspaceId ?? null,
        );
      } catch (err) {
        if (err instanceof connectionService.AssignmentRepoNotFoundError) {
          return reply.status(404).send({ error: err.message });
        }
        throw err;
      }
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "connection.assign",
        params: { connectionId: req.params.id, ...req.body },
        result: { id: assignment.id },
        success: true,
      }).catch(() => {});
      reply.status(201).send({ assignment });
    },
  );

  app.patch(
    "/api/connection-assignments/:id",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "updateConnectionAssignment",
        summary: "Update a connection assignment",
        description: "Partial update to a connection assignment. Requires `member` role.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        body: updateAssignmentSchema,
        response: { 200: AssignmentResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const workspaceId = req.user?.workspaceId ?? null;
      const existing = await connectionService.getAssignment(req.params.id, workspaceId);
      if (!existing) return reply.status(404).send({ error: "Assignment not found" });
      const conn = await requireOwnedConnection(req, reply, existing.connectionId, "change");
      if (!conn) return;
      const assignment = await connectionService.updateAssignment(
        req.params.id,
        req.body,
        workspaceId,
      );
      if (!assignment) return reply.status(404).send({ error: "Assignment not found" });
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "connection_assignment.update",
        params: { assignmentId: req.params.id, ...req.body },
        result: { id: req.params.id },
        success: true,
      }).catch(() => {});
      reply.send({ assignment });
    },
  );

  app.delete(
    "/api/connection-assignments/:id",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "deleteConnectionAssignment",
        summary: "Delete a connection assignment",
        description:
          "Delete a connection assignment. Returns 204 on success. Requires `member` role.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        response: { 204: z.null(), 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const workspaceId = req.user?.workspaceId ?? null;
      const existing = await connectionService.getAssignment(req.params.id, workspaceId);
      if (!existing) return reply.status(404).send({ error: "Assignment not found" });
      const conn = await requireOwnedConnection(req, reply, existing.connectionId, "change");
      if (!conn) return;
      await connectionService.deleteAssignment(req.params.id, workspaceId);
      logAction({
        workspaceId: req.user?.workspaceId ?? null,
        userId: req.user?.id,
        action: "connection_assignment.delete",
        priorOwnerId: conn.ownerUserId,
        params: { assignmentId: req.params.id },
        result: { id: req.params.id },
        success: true,
      }).catch(() => {});
      reply.status(204).send(null);
    },
  );

  // ── Repo-scoped route ─────────────────────────────────────────────────

  app.get(
    "/api/repos/:id/connections",
    {
      schema: {
        operationId: "listRepoConnections",
        summary: "List connections for a repo",
        description:
          "Return every enabled connection with an enabled assignment covering the " +
          "repo (repo-specific or global), including ones limited to specific agent " +
          "types. Each carries its assignments plus `agentTypes`: the agent types it " +
          "is injected for on this repo (empty = every agent).",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        response: { 200: ConnectionsListResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const actor = workActor(req);
      const rows = await connectionService.listConnectionsForRepo(
        { id: req.params.id },
        actor.workspaceId,
      );
      if (!rows) return reply.status(404).send({ error: "Repo not found" });
      // Personal connections: their owner's (and, by name, admins') — as /api/connections.
      const conns = await withOwnerNames(
        rows.filter((c) => !c.ownerUserId || c.ownerUserId === actor.userId || actor.isAdmin),
      );
      reply.send({ connections: await withManagedBy(conns, "connections") });
    },
  );
}
