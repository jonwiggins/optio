import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { ALL_PROVIDER_IDS, PROVIDER_CATALOGS } from "@optio/shared";
import {
  getProviderOptions,
  type ProviderOptionsResult,
} from "../services/agent-options-service.js";
import { isAuthDisabled } from "../services/oauth/index.js";
import { ErrorResponseSchema } from "../schemas/common.js";
import { providerAllowed, unavailableMessage } from "../services/feature-guard.js";

const providerParamsSchema = z.object({
  provider: z.enum([
    "anthropic",
    "openai",
    "gemini",
    "copilot",
    "opencode",
    "openclaw",
    "cursor",
    "pi",
  ]),
});

const refreshQuerySchema = z.object({
  refresh: z
    .union([z.literal("true"), z.literal("false"), z.literal("1"), z.literal("0")])
    .optional(),
  hostId: z
    .string()
    .uuid()
    .optional()
    .describe(
      "A run on this paired machine: offer the models its agent CLI lists (Codex); otherwise the freshest list any of the caller's machines reported",
    ),
});

const ProviderOptionsResponseSchema = z
  .object({
    provider: z.string(),
    source: z.enum(["baseline", "live"]),
    cached: z.boolean(),
    refreshedAt: z.number().nullable(),
    error: z.string().optional(),
    errorDetail: z
      .string()
      .optional()
      .describe(
        "Why the live probe failed, as the probe saw it (it can name the gateway): sent to deployment admins only",
      ),
    liveFrom: z
      .string()
      .optional()
      .describe('Where a machine-reported model list came from ("Codex on MacBook-Pro")'),
    catalog: z.unknown(),
  })
  .describe("Provider options catalog, optionally augmented by a live probe");

const ProviderListResponseSchema = z
  .object({
    providers: z.array(z.unknown()),
  })
  .describe("All provider catalogs (hardcoded baseline only)");

const requireAdminWhenAuthenticated = async (req: FastifyRequest, reply: FastifyReply) => {
  if (isAuthDisabled()) return;
  if (!req.user) return;
  if (req.user.workspaceRole !== "admin") {
    return reply.status(403).send({
      error: "Admin role required for agent options refresh",
    });
  }
};

/**
 * May this caller force a fresh upstream probe? A probe runs with the
 * workspace's agent credential — or, failing that, the deployment's — so it
 * takes the role that manages them: a workspace admin (the same gate as
 * `POST …/options/refresh`). Anyone else asking for `refresh=true` gets the
 * ordinary, cached answer: the web picker, iOS and Android send it from a
 * Refresh button every member sees.
 */
function mayForceRefresh(req: FastifyRequest): boolean {
  if (isAuthDisabled()) return true;
  return req.user?.workspaceRole === "admin";
}

/**
 * May this caller read the probe's own error? It can name the gateway in
 * `ANTHROPIC_BASE_URL`, which may be the deployment's secret, so only a
 * deployment admin (or, before anyone claimed the role, an admin of the
 * founding workspace — `requireDeploymentAdmin`'s rule).
 */
async function maySeeProbeDetail(req: FastifyRequest): Promise<boolean> {
  if (isAuthDisabled()) return true;
  if (!req.user) return false;
  const { isDeploymentAdmin, hasDeploymentAdmin, isFoundingWorkspaceAdmin } =
    await import("../services/sign-in-config-service.js");
  try {
    if (await isDeploymentAdmin(req.user)) return true;
    return !(await hasDeploymentAdmin()) && (await isFoundingWorkspaceAdmin(req.user.id));
  } catch {
    return false;
  }
}

async function optionsResponse(
  req: FastifyRequest,
  provider: string,
  result: ProviderOptionsResult,
) {
  const errorDetail =
    result.errorDetail && (await maySeeProbeDetail(req)) ? result.errorDetail : undefined;
  return {
    provider,
    source: result.source,
    cached: result.cached,
    refreshedAt: result.refreshedAt,
    ...(result.error ? { error: result.error } : {}),
    ...(errorDetail ? { errorDetail } : {}),
    ...(result.liveFrom ? { liveFrom: result.liveFrom } : {}),
    catalog: result.catalog,
  };
}

export async function agentOptionsRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  app.get(
    "/api/agents/options",
    {
      schema: {
        operationId: "listAgentOptions",
        summary: "List hardcoded agent options for every provider",
        description:
          "Return the per-provider hardcoded catalog (models, aliases, options) " +
          "without consulting any upstream list-models API. Used by the UI on " +
          "first paint before a live refresh kicks in.",
        tags: ["Setup & Settings"],
        response: { 200: ProviderListResponseSchema },
      },
    },
    async (_req, reply) => {
      const providers = ALL_PROVIDER_IDS.filter(providerAllowed).map((id) => PROVIDER_CATALOGS[id]);
      reply.send({ providers });
    },
  );

  app.get(
    "/api/agents/:provider/options",
    {
      schema: {
        operationId: "getAgentProviderOptions",
        summary: "Get model & options for a specific agent provider",
        description:
          "Return the catalog for a single provider. If `refresh=true` and the " +
          "caller is a workspace admin, bypass the Redis cache and reprobe the " +
          "provider's list-models API (at most once per credential every 30s); " +
          "anyone else gets the ordinary, cached answer. " +
          "Providers without a public list-models endpoint (Copilot, OpenCode, " +
          "OpenClaw) always return the hardcoded baseline. OpenAI (Codex) also " +
          "merges the model catalog the caller's Optio Local machines read from " +
          "Codex itself — its models and each one's reasoning efforts.",
        tags: ["Setup & Settings"],
        params: providerParamsSchema,
        querystring: refreshQuerySchema,
        response: {
          200: ProviderOptionsResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const provider = req.params.provider;
      if (!providerAllowed(provider)) {
        return reply.status(404).send({ error: unavailableMessage(provider) });
      }
      const forceRefresh =
        (req.query.refresh === "true" || req.query.refresh === "1") && mayForceRefresh(req);

      const workspaceId = req.user?.workspaceId ?? null;
      const result = await getProviderOptions(provider, {
        workspaceId,
        forceRefresh,
        machines: { userId: req.user?.id, hostId: req.query.hostId },
      });

      reply.send(await optionsResponse(req, provider, result));
    },
  );

  app.post(
    "/api/agents/:provider/options/refresh",
    {
      preHandler: [requireAdminWhenAuthenticated],
      schema: {
        operationId: "refreshAgentProviderOptions",
        summary: "Reprobe a provider, bypassing the cache",
        description:
          "Admin-only shortcut for explicit refresh from the UI's Refresh " +
          "button. Equivalent to `GET /api/agents/:provider/options?refresh=true` " +
          "(including the once-per-credential-every-30s bound) but always POST " +
          "so browsers/proxies don't cache it.",
        tags: ["Setup & Settings"],
        params: providerParamsSchema,
        response: {
          200: ProviderOptionsResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const provider = req.params.provider;
      if (!providerAllowed(provider)) {
        return reply.status(404).send({ error: unavailableMessage(provider) });
      }
      const workspaceId = req.user?.workspaceId ?? null;
      const result = await getProviderOptions(provider, {
        workspaceId,
        forceRefresh: true,
        machines: { userId: req.user?.id },
      });
      reply.send(await optionsResponse(req, provider, result));
    },
  );
}
