import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import * as workspaceService from "../services/workspace-service.js";
import { isDeploymentAdmin } from "../services/sign-in-config-service.js";
import { ErrorResponseSchema, IdParamsSchema } from "../schemas/common.js";
import { WorkspaceSchema, WorkspaceMemberSchema } from "../schemas/workspace.js";
import { workspaceCreationRefusal } from "../services/deployment-admin-gates.js";
import { accessNotingDeploymentAdmin } from "../services/deployment-admin-audit.js";

/**
 * The caller's role in workspace `id` (from the path, which need not be their
 * active workspace): a deployment admin acting there through the grant is
 * noted in that workspace's activity log, as the auth plugin does for the
 * active one.
 */
async function roleIn(id: string, userId: string) {
  return (await accessNotingDeploymentAdmin(id, userId))?.role ?? null;
}

const createWorkspaceSchema = z
  .object({
    name: z.string().min(1).max(100),
    slug: z
      .string()
      .min(1)
      .max(50)
      .regex(/^[a-z0-9-]+$/, "lowercase alphanumeric with hyphens only")
      .describe("URL-safe workspace slug"),
    description: z.string().max(500).optional(),
  })
  .describe("Body for creating a workspace");

const updateWorkspaceSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    slug: z
      .string()
      .min(1)
      .max(50)
      .regex(/^[a-z0-9-]+$/)
      .optional(),
    description: z.string().max(500).nullable().optional(),
    allowDockerInDocker: z.boolean().optional(),
    autoJoinDomains: z
      .array(z.string().max(253))
      .max(20)
      .optional()
      .describe(
        "Email domains whose people join this workspace when they sign in with a verified email (e.g. `acme.com`); public mail domains are refused",
      ),
    autoJoinRole: z
      .enum(["member", "viewer"])
      .optional()
      .describe("The role people joining by email domain get"),
    restrictPodSecrets: z
      .boolean()
      .optional()
      .describe(
        "Pods get only the secrets a piece of work picks (off: work that picks none gets every org secret, as before)",
      ),
  })
  .describe("Partial update to a workspace");

/**
 * Why `user` may not add these auto-join domains to workspace `id`, or null.
 *
 * Anyone signed in can create a workspace and be its admin, so a domain on
 * the list is a claim on everyone who signs in from it: they join the
 * workspace (and a first-timer gets it as their default). A workspace admin
 * may add their own email's domain — only when their sign-in provider
 * verified that email (`users.email_verified`); any other domain needs a
 * deployment admin. Removing domains, or keeping ones already there, is
 * always allowed.
 */
async function autoJoinClaimError(
  user: { id: string; email?: string | null },
  id: string,
  requested: string[],
): Promise<string | null> {
  const normalized = workspaceService.normalizeAutoJoinDomains(requested);
  if ("error" in normalized) return null; // the update refuses it with a 400
  const current = await workspaceService.getWorkspace(id);
  const existing = new Set(current?.autoJoinDomains ?? []);
  const added = normalized.domains.filter((d) => !existing.has(d));
  if (added.length === 0) return null;
  if (await isDeploymentAdmin({ id: user.id, email: user.email })) return null;
  const own = await workspaceService.verifiedEmailDomain(user.id);
  const foreign = added.find((d) => d !== own);
  if (!foreign) return null;
  return own
    ? `Only a deployment admin can let everyone from ${foreign} join — you can add your own domain (${own})`
    : `Only a deployment admin can let everyone from ${foreign} join`;
}

const addMemberSchema = z
  .object({
    userId: z.string().uuid(),
    role: z.enum(["admin", "member", "viewer"]).optional(),
  })
  .describe("Body for adding a workspace member");

const updateMemberSchema = z
  .object({
    role: z.enum(["admin", "member", "viewer"]),
  })
  .describe("Body for updating a member's role");

const memberParamsSchema = z
  .object({
    id: z.string().describe("Workspace UUID"),
    userId: z.string().describe("User UUID"),
  })
  .describe("Path parameters: workspace id + user id");

const WorkspaceListResponseSchema = z.object({
  workspaces: z.array(WorkspaceSchema),
  currentWorkspaceId: z
    .string()
    .nullable()
    .optional()
    .describe("The workspace this request was served in"),
});
const WorkspaceResponseSchema = z.object({ workspace: WorkspaceSchema });
const WorkspaceDetailResponseSchema = z.object({
  workspace: WorkspaceSchema,
  role: z.string(),
});
const MemberListResponseSchema = z.object({
  members: z.array(WorkspaceMemberSchema),
  deploymentAdmins: z
    .array(
      z.object({
        userId: z.string(),
        email: z.string(),
        displayName: z.string(),
        avatarUrl: z.string().nullable(),
        membershipRole: z
          .enum(["admin", "member", "viewer"])
          .nullable()
          .describe("Their own membership role here; null when they aren't a member"),
      }),
    )
    .describe(
      "Deployment admins, who are admins here through the grant while deployment admins " +
        "are admins of every workspace (empty while that is off)",
    ),
});
const OkResponseSchema = z.object({ ok: z.boolean() });

export async function workspaceRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  app.get(
    "/api/workspaces",
    {
      schema: {
        operationId: "listUserWorkspaces",
        summary: "List the current user's workspaces",
        description:
          "Return the workspaces the authenticated user is a member of. When the deployment " +
          "makes deployment admins admins of every workspace " +
          "(`OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES`), a deployment admin gets every " +
          "workspace, as admin; the ones that role comes from are marked `viaDeploymentAdmin`. " +
          "Also returns the one this request was served in (its `x-workspace-id`, else the " +
          "user's default).",
        tags: ["Workspaces"],
        response: { 200: WorkspaceListResponseSchema, 401: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.status(401).send({ error: "Authentication required" });
      const workspaces = await workspaceService.listUserWorkspaces(req.user.id);
      // Only when the request has a workspace: someone in none gets the list alone.
      reply.send(
        req.user.workspaceId
          ? { workspaces, currentWorkspaceId: req.user.workspaceId }
          : { workspaces },
      );
    },
  );

  app.get(
    "/api/workspaces/:id",
    {
      schema: {
        operationId: "getWorkspace",
        summary: "Get a workspace",
        description: "Fetch a single workspace by ID. Returns 403 if the caller is not a member.",
        tags: ["Workspaces"],
        params: IdParamsSchema,
        response: {
          200: WorkspaceDetailResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.status(401).send({ error: "Authentication required" });
      const { id } = req.params;
      const workspace = await workspaceService.getWorkspace(id);
      if (!workspace) return reply.status(404).send({ error: "Workspace not found" });

      const role = await roleIn(id, req.user.id);
      if (!role) return reply.status(403).send({ error: "Not a member of this workspace" });

      reply.send({ workspace, role });
    },
  );

  app.post(
    "/api/workspaces",
    {
      schema: {
        operationId: "createWorkspace",
        summary: "Create a workspace",
        description:
          "Create a new workspace. The creator is automatically added as admin. Only a " +
          "deployment admin may, when the deployment says so (`workspaces.creation`).",
        tags: ["Workspaces"],
        body: createWorkspaceSchema,
        response: {
          201: WorkspaceResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.status(401).send({ error: "Authentication required" });
      // Who may create workspaces (deployment-admin-gates.ts): everyone, by default.
      const refused = await workspaceCreationRefusal(req);
      if (refused) return reply.status(403).send({ error: refused });
      const workspace = await workspaceService.createWorkspace(req.body, req.user.id);
      reply.status(201).send({ workspace });
    },
  );

  app.patch(
    "/api/workspaces/:id",
    {
      schema: {
        operationId: "updateWorkspace",
        summary: "Update a workspace",
        description: "Partial update to a workspace. Requires admin role in the workspace.",
        tags: ["Workspaces"],
        params: IdParamsSchema,
        body: updateWorkspaceSchema,
        response: {
          400: ErrorResponseSchema,
          200: WorkspaceResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.status(401).send({ error: "Authentication required" });
      const { id } = req.params;

      const role = await roleIn(id, req.user.id);
      if (role !== "admin") return reply.status(403).send({ error: "Admin role required" });

      if (req.body.autoJoinDomains !== undefined) {
        const claimError = await autoJoinClaimError(req.user, id, req.body.autoJoinDomains);
        if (claimError) return reply.status(403).send({ error: claimError });
      }

      let workspace;
      try {
        workspace = await workspaceService.updateWorkspace(id, req.body);
      } catch (err) {
        if (err instanceof workspaceService.WorkspaceSettingsError) {
          return reply.status(400).send({ error: err.message });
        }
        throw err;
      }
      if (!workspace) return reply.status(404).send({ error: "Workspace not found" });
      reply.send({ workspace });
    },
  );

  app.delete(
    "/api/workspaces/:id",
    {
      schema: {
        operationId: "deleteWorkspace",
        summary: "Delete a workspace",
        description: "Delete a workspace and all of its associated data. Requires admin role.",
        tags: ["Workspaces"],
        params: IdParamsSchema,
        response: {
          204: z.null(),
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.status(401).send({ error: "Authentication required" });
      const { id } = req.params;

      const access = await accessNotingDeploymentAdmin(id, req.user.id);
      if (access?.role !== "admin") return reply.status(403).send({ error: "Admin role required" });

      await workspaceService.deleteWorkspace(
        id,
        access.viaDeploymentAdmin ? req.user.id : undefined,
      );
      reply.status(204).send(null);
    },
  );

  app.post(
    "/api/workspaces/:id/switch",
    {
      schema: {
        operationId: "switchActiveWorkspace",
        summary: "Switch the active workspace",
        description:
          "Update the current user's active workspace ID. Affects which " +
          "workspace is scoped on subsequent requests.",
        tags: ["Workspaces"],
        params: IdParamsSchema,
        response: {
          200: OkResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.status(401).send({ error: "Authentication required" });
      const { id } = req.params;
      // Noted in the workspace switched to when it is reached through the grant.
      await roleIn(id, req.user.id);
      try {
        await workspaceService.switchWorkspace(req.user.id, id);
      } catch (err) {
        if (err instanceof Error && err.message === "Not a member of this workspace") {
          return reply.status(403).send({ error: err.message });
        }
        throw err;
      }
      reply.send({ ok: true });
    },
  );

  app.get(
    "/api/workspaces/:id/members",
    {
      schema: {
        operationId: "listWorkspaceMembers",
        summary: "List workspace members",
        description:
          "Return all members of a workspace, and the deployment admins who are admins of it " +
          "through the grant (`deployment-admins.all-workspaces`). Any member can call this.",
        tags: ["Workspaces"],
        params: IdParamsSchema,
        response: {
          200: MemberListResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.status(401).send({ error: "Authentication required" });
      const { id } = req.params;

      const role = await roleIn(id, req.user.id);
      if (!role) return reply.status(403).send({ error: "Not a member of this workspace" });

      const [members, deploymentAdmins] = await Promise.all([
        workspaceService.listMembers(id),
        workspaceService.listWorkspaceDeploymentAdmins(id),
      ]);
      reply.send({ members, deploymentAdmins });
    },
  );

  app.post(
    "/api/workspaces/:id/members",
    {
      schema: {
        operationId: "addWorkspaceMember",
        summary: "Add a member to a workspace",
        description:
          "Add an existing user to a workspace with the given role. Requires " +
          "admin role. Returns 404 if the target user does not exist, and 409 " +
          "if the user is already a member (use the role-update endpoint to " +
          "change an existing member's role).",
        tags: ["Workspaces"],
        params: IdParamsSchema,
        body: addMemberSchema,
        response: {
          201: OkResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.status(401).send({ error: "Authentication required" });
      const { id } = req.params;

      const callerRole = await roleIn(id, req.user.id);
      if (callerRole !== "admin") return reply.status(403).send({ error: "Admin role required" });

      try {
        await workspaceService.addMember(id, req.body.userId, req.body.role);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "User not found") {
          return reply.status(404).send({ error: "User not found" });
        }
        if (msg === "User is already a member of this workspace") {
          return reply.status(409).send({ error: msg });
        }
        throw err;
      }
      reply.status(201).send({ ok: true });
    },
  );

  app.patch(
    "/api/workspaces/:id/members/:userId",
    {
      schema: {
        operationId: "updateWorkspaceMemberRole",
        summary: "Update a member's role",
        description: "Change a workspace member's role. Requires admin role.",
        tags: ["Workspaces"],
        params: memberParamsSchema,
        body: updateMemberSchema,
        response: {
          200: OkResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.status(401).send({ error: "Authentication required" });
      const { id, userId } = req.params;

      const callerRole = await roleIn(id, req.user.id);
      if (callerRole !== "admin") return reply.status(403).send({ error: "Admin role required" });

      await workspaceService.updateMemberRole(id, userId, req.body.role);
      reply.send({ ok: true });
    },
  );

  app.delete(
    "/api/workspaces/:id/members/:userId",
    {
      schema: {
        operationId: "removeWorkspaceMember",
        summary: "Remove a member from a workspace",
        description: "Remove a member. Requires admin role. Returns 204 on success.",
        tags: ["Workspaces"],
        params: memberParamsSchema,
        response: {
          204: z.null(),
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) return reply.status(401).send({ error: "Authentication required" });
      const { id, userId } = req.params;

      const callerRole = await roleIn(id, req.user.id);
      if (callerRole !== "admin") return reply.status(403).send({ error: "Admin role required" });

      await workspaceService.removeMember(id, userId);
      reply.status(204).send(null);
    },
  );
}
