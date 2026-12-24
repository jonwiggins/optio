import { searchSignInGroups } from "../services/sign-in-groups.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { ErrorResponseSchema } from "../schemas/common.js";
import {
  OidcSettingsSchema,
  samlSettingsSchema,
  giteaSettingsSchema,
  bitbucketSettingsSchema,
  ldapSettingsSchema,
} from "../schemas/sign-in.js";
import { isAuthDisabled } from "../services/oauth/index.js";
import { logAction } from "../services/optio-action-service.js";
import {
  SignInConfigError,
  addDeploymentAdmin,
  deleteSignInConfig,
  hasDeploymentAdmin,
  isBootstrapMode,
  isDeploymentAdmin,
  listDeploymentAdmins,
  listSignInProviders,
  recordBootstrapClaim,
  removeDeploymentAdmin,
  saveSignInConfig,
  testSignInProvider,
  setupTokenUsable,
  verifySetupToken,
} from "../services/sign-in-config-service.js";
import { normalizeAutoJoinDomains } from "../services/workspace-service.js";
import { ldapTlsRequired } from "../utils/idp-url.js";
import { db } from "../db/client.js";
import { users } from "../db/schema.js";
import { eq } from "drizzle-orm";

/**
 * How everyone signs in — `GET/PUT/DELETE /api/auth/sign-in[/:provider]` and
 * the deployment admins who may change it. See
 * services/sign-in-config-service.ts for the rules.
 *
 * Who may call what:
 * - A **deployment admin** (signed in): everything.
 * - The **setup token** (`X-Optio-Setup-Token`) while it is usable — nobody
 *   can sign in yet (bootstrap; the request has no session, the auth plugin
 *   lets `/api/auth/sign-in*` through then), or the deployment has no
 *   deployment admin yet (a signed-in person claims the role): save the first
 *   provider, claim the role.
 * - Anyone signed in: `GET` (what's configured, never a secret), so the
 *   Settings card can show status; `canEdit` says whether they may change it.
 */

const SETUP_TOKEN_HEADER = "x-optio-setup-token";

const saveSchema = z.object({
  settings: z
    .union([
      OidcSettingsSchema.describe("Settings for provider=oidc"),
      samlSettingsSchema.describe("Settings for provider=saml"),
      giteaSettingsSchema.describe("Settings for provider=gitea"),
      ldapSettingsSchema.describe("Settings for provider=ldap"),
      bitbucketSettingsSchema
        .strict()
        .describe("Settings for provider=bitbucket; other providers use no settings"),
    ])
    .optional()
    .describe(
      "The settings variant must match :provider in the URL; the service enforces this match.",
    ),
  clientId: z.string().trim().max(500).optional(),
  clientSecret: z.string().min(1).optional(),
  allowedDomains: z.array(z.string()).max(20).optional(),
  allowedEmails: z
    .array(z.string().max(320))
    .max(100)
    .optional()
    .describe("Google: accounts that may sign in whatever their domain; absent keeps the list"),
  enabled: z.boolean().optional(),
  displayName: z.string().max(60).nullable().optional(),
  /**
   * Bootstrap only: the organization's name. The first person to sign in
   * becomes the deployment admin and their workspace takes this name, with
   * the allowed domains auto-joining it.
   */
  organizationName: z.string().min(1).max(100).optional(),
});

const providerParams = z.object({ provider: z.string() });

async function tokenGrantsAccess(req: FastifyRequest): Promise<boolean> {
  const token = req.headers[SETUP_TOKEN_HEADER];
  if (typeof token !== "string" || !token) return false;
  return (await setupTokenUsable()) && (await verifySetupToken(token));
}

/** Deployment admins, or the setup token while it is usable. */
async function requireDeploymentAdminOrToken(req: FastifyRequest, reply: FastifyReply) {
  if (isAuthDisabled()) return;
  if (req.user && (await isDeploymentAdmin(req.user))) return;
  if (await tokenGrantsAccess(req)) return;
  const bootstrap = await isBootstrapMode();
  return reply.status(403).send({
    error: bootstrap
      ? "The setup token is required (see the API log, or OPTIO_SETUP_TOKEN)"
      : "Only a deployment admin can change how people sign in",
  });
}

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof SignInConfigError)
    return reply.status(err.status).send({
      error: err.message,
      ...(err.candidates ? { details: "ambiguous_email", candidates: err.candidates } : {}),
    });
  throw err;
}

const AmbiguousEmailResponseSchema = z.object({
  error: z.string(),
  details: z.literal("ambiguous_email").optional(),
  candidates: z
    .array(
      z.object({
        id: z.string(),
        displayName: z.string(),
        provider: z.string(),
        createdAt: z.string(),
        lastLoginAt: z.string(),
      }),
    )
    .optional()
    .describe("When several accounts share the email: the ones to choose from, by `userId`"),
});

export async function signInRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  app.get(
    "/api/auth/sign-in",
    {
      schema: {
        operationId: "getSignInConfig",
        summary: "How people sign in",
        description:
          "Every OAuth provider — stored in the app or from the environment — with its " +
          "redirect URI, allowed domains and how many accounts are allowed by email (the list " +
          "itself only for who may change it; never a secret), whether the deployment is in " +
          "bootstrap mode (nobody can sign in yet), whether the caller may change it, whether " +
          "LDAP must use TLS (`ldapRequireTls`), and the " +
          "deployment admins (deployment admins only). Public while in bootstrap mode.",
        tags: ["Auth & Sessions"],
        response: { 200: z.unknown() },
      },
    },
    async (req, reply) => {
      const bootstrap = await isBootstrapMode();
      const admin = isAuthDisabled() || (!!req.user && (await isDeploymentAdmin(req.user)));
      const tokenOk = !admin && (await tokenGrantsAccess(req));
      const canEdit = admin || tokenOk;
      // A signed-in person with no deployment admin anywhere can claim the role with the token.
      const canClaim = !!req.user && !admin && !(await hasDeploymentAdmin());
      const providers = await listSignInProviders();
      reply.send({
        bootstrap,
        canEdit,
        canClaim,
        publicUrl: process.env.PUBLIC_URL ?? null,
        ldapRequireTls: ldapTlsRequired(),
        // People's addresses are for who may change them; everyone else gets the count.
        providers: canEdit ? providers : providers.map((p) => ({ ...p, allowedEmails: undefined })),
        deploymentAdmins: admin ? await listDeploymentAdmins() : undefined,
      });
    },
  );

  app.put(
    "/api/auth/sign-in/:provider",
    {
      preHandler: [requireDeploymentAdminOrToken],
      schema: {
        operationId: "saveSignInProvider",
        summary: "Configure a sign-in provider",
        description:
          "Store a provider's OAuth client, its allowed domains and whether " +
          "it is enabled. The client secret is encrypted at rest and never returned. Needs a " +
          "deployment admin, or the setup token while nobody can sign in yet.",
        tags: ["Auth & Sessions"],
        params: providerParams,
        body: saveSchema,
        response: { 200: z.unknown(), 400: ErrorResponseSchema, 403: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { provider } = req.params;
      const { organizationName, ...input } = req.body;
      try {
        const view = await saveSignInConfig(provider, input, req.user?.id ?? null);
        // Bootstrapping: remember what the first sign-in should complete.
        if (!(await hasDeploymentAdmin())) {
          const domains = input.allowedDomains
            ? normalizeAutoJoinDomains(input.allowedDomains)
            : { domains: [] as string[] };
          await recordBootstrapClaim({
            provider,
            organizationName: organizationName?.trim() || null,
            domains: "domains" in domains ? domains.domains : [],
            emails: view.allowedEmails?.length ? view.allowedEmails : undefined,
          });
        }
        logAction({
          userId: req.user?.id,
          action: "sign_in.provider_saved",
          params: {
            provider,
            allowedDomains: input.allowedDomains,
            enabled: input.enabled,
            fields: Object.keys(input),
          },
          result: { provider },
          success: true,
        }).catch(() => {});
        reply.send({ provider: view, bootstrap: await isBootstrapMode() });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.post(
    "/api/auth/sign-in/:provider/test",
    {
      preHandler: [requireDeploymentAdminOrToken],
      schema: {
        operationId: "testSignInProvider",
        summary: "Try a provider's settings before saving them",
        description:
          "`oidc`: fetch the issuer's discovery document (through the given CA) and report its " +
          "endpoints, scopes and claims. Nothing is stored.",
        tags: ["Auth & Sessions"],
        params: providerParams,
        body: saveSchema.partial().extend({ sampleUsername: z.string().max(200).optional() }),
        response: { 200: z.unknown(), 403: ErrorResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      try {
        reply.send(await testSignInProvider(req.params.provider, req.body));
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.delete(
    "/api/auth/sign-in/:provider",
    {
      preHandler: [requireDeploymentAdminOrToken],
      schema: {
        operationId: "deleteSignInProvider",
        summary:
          "Forget a provider's stored config (its environment config, if any, applies again)",
        tags: ["Auth & Sessions"],
        params: providerParams,
        response: { 204: z.null(), 403: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      await deleteSignInConfig(req.params.provider);
      logAction({
        userId: req.user?.id,
        action: "sign_in.provider_deleted",
        params: { provider: req.params.provider },
        result: { provider: req.params.provider },
        success: true,
      }).catch(() => {});
      reply.status(204).send(null);
    },
  );

  // ── Deployment admins ─────────────────────────────────────────────────────

  app.get(
    "/api/auth/deployment-admins",
    {
      preHandler: [requireDeploymentAdminOrToken],
      schema: {
        operationId: "listDeploymentAdmins",
        summary: "The people who may change how everyone signs in",
        tags: ["Auth & Sessions"],
        response: { 200: z.object({ admins: z.array(z.unknown()) }), 403: ErrorResponseSchema },
      },
    },
    async (_req, reply) => {
      reply.send({ admins: await listDeploymentAdmins() });
    },
  );

  app.post(
    "/api/auth/deployment-admins",
    {
      preHandler: [requireDeploymentAdminOrToken],
      schema: {
        operationId: "addDeploymentAdmin",
        summary: "Make an existing user a deployment admin, by email or user id",
        description:
          "By `email`: the one account that has verified it. When several have, nothing is " +
          "granted: 409 lists them, and the call is repeated with the chosen `userId`.",
        tags: ["Auth & Sessions"],
        body: z.union([
          z.object({ email: z.string().email() }).strict(),
          z.object({ userId: z.string().uuid() }).strict(),
        ]),
        response: {
          201: z.unknown(),
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: AmbiguousEmailResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        const admin = await addDeploymentAdmin(req.body);
        logAction({
          userId: req.user?.id,
          action: "sign_in.deployment_admin_added",
          params: req.body,
          result: { id: admin.id },
          success: true,
        }).catch(() => {});
        reply.status(201).send({ admin });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.delete(
    "/api/auth/deployment-admins/:id",
    {
      preHandler: [requireDeploymentAdminOrToken],
      schema: {
        operationId: "removeDeploymentAdmin",
        summary: "Take the deployment-admin role from someone (never the last one)",
        tags: ["Auth & Sessions"],
        params: z.object({ id: z.string().uuid() }),
        response: {
          204: z.null(),
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      try {
        await removeDeploymentAdmin(req.params.id, req.user?.id ?? null);
        logAction({
          userId: req.user?.id,
          action: "sign_in.deployment_admin_removed",
          params: { id: req.params.id },
          result: { id: req.params.id },
          success: true,
        }).catch(() => {});
        reply.status(204).send(null);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  /**
   * A signed-in person claims the role with the setup token — only while the
   * deployment has no deployment admin at all (an upgrade from before the
   * role existed). The token is useless once someone holds the role.
   */
  app.post(
    "/api/auth/deployment-admins/claim",
    {
      schema: {
        operationId: "claimDeploymentAdmin",
        summary: "Become the first deployment admin with the setup token",
        tags: ["Auth & Sessions"],
        response: { 200: z.unknown(), 401: ErrorResponseSchema, 403: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      if (isAuthDisabled()) return reply.send({ ok: true });
      if (!req.user) return reply.status(401).send({ error: "Sign in first" });
      if (await hasDeploymentAdmin()) {
        return reply.status(403).send({ error: "This deployment already has a deployment admin" });
      }
      const token = req.headers[SETUP_TOKEN_HEADER];
      if (typeof token !== "string" || !(await verifySetupToken(token))) {
        return reply.status(403).send({ error: "That isn't the setup token (see the API log)" });
      }
      await db.update(users).set({ deploymentAdmin: true }).where(eq(users.id, req.user.id));
      logAction({
        userId: req.user.id,
        action: "sign_in.deployment_admin_claimed",
        params: {},
        result: { id: req.user.id },
        success: true,
      }).catch(() => {});
      reply.send({ ok: true });
    },
  );
  app.get(
    "/api/auth/groups",
    {
      preHandler: [requireDeploymentAdminOrToken],
      schema: {
        operationId: "searchSignInGroups",
        summary: "Search identity-provider groups",
        description:
          "Groups whose name contains `q`: from groups people signed in with, provider settings and workspace access groups.",
        tags: ["Auth & Sessions"],
        querystring: z.object({
          q: z.string().max(200).default(""),
          limit: z.coerce.number().int().min(1).max(50).default(50),
        }),
        response: { 200: z.unknown(), 401: ErrorResponseSchema, 403: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      if (!isAuthDisabled() && !req.user) {
        return reply.status(401).send({ error: "Authentication required" });
      }
      reply.send(await searchSignInGroups(req.query.q, req.query.limit));
    },
  );
}
