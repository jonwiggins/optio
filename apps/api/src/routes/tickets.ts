import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { captureRawBody, rawBodyOf } from "../utils/webhook-signature.js";
import { db } from "../db/client.js";
import { ticketProviders, authEvents, workspaces } from "../db/schema.js";
import { TaskState } from "@optio/shared";
import * as taskService from "../services/task-service.js";
import { syncAllTickets } from "../services/ticket-sync-service.js";
import { storeSecret, deleteSecret } from "../services/secret-service.js";
import {
  SENSITIVE_PROVIDER_FIELDS,
  providerSecretName,
  publicProvider,
  storedProviderSecrets,
} from "../services/ticket-provider-credentials.js";
import { RECENT_AUTH_FAILURE_WINDOW_MS } from "../services/auth-failure-detector.js";
import { isSsrfSafeUrl, isSsrfSafeHost } from "../utils/ssrf.js";
import { HmacSha256Verifier } from "../services/crypto/signer.js";
import { logger } from "../logger.js";
import { claimDelivery } from "./event-ingress.js";
import { ErrorResponseSchema, IdParamsSchema } from "../schemas/common.js";
import { TicketProviderSchema } from "../schemas/integration.js";
import { requireDeploymentAdmin, requireRole } from "../plugins/auth.js";
import { receiverFor, ticketSourceRefusal } from "../services/feature-guard.js";
import { isAuthDisabled } from "../services/oauth/index.js";

// ── Zod schemas for ticket provider config ─────────────────────────────────

/** The workspace a new provider belongs to (see `placeNewProvider`). */
const providerWorkspaceId = z
  .string()
  .uuid()
  .optional()
  .describe(
    "The workspace the provider belongs to: its tickets become tasks and fire ticket " +
      "triggers there only. Defaults to the workspace the request is made in",
  );

const jiraConfigSchema = z.object({
  source: z.literal("jira"),
  config: z
    .object({
      baseUrl: z.string().url().refine(isSsrfSafeUrl, {
        message: "URL must not target private or internal addresses",
      }),
      flavor: z
        .enum(["cloud", "data-center"])
        .optional()
        .describe(
          "`cloud` (default): Atlassian Cloud, email + API token. `data-center`: a self-hosted " +
            "Jira Data Center or Server node, username + password or a personal access token",
        ),
      authType: z
        .enum(["basic", "pat"])
        .optional()
        .describe(
          "Data Center only: `basic` (default, username + password) or `pat` (personal access token)",
        ),
      email: z.string().optional().describe("Cloud: the Atlassian account's email"),
      username: z.string().optional().describe("Data Center `basic`: the login name"),
      apiToken: z
        .string()
        .min(1)
        .describe(
          "The credential, stored encrypted: the Cloud API token, the Data Center password " +
            "(`basic`) or the Data Center personal access token (`pat`)",
        ),
      projectKey: z.string().optional(),
      label: z.string().optional(),
      maxPages: z.number().int().positive().optional(),
      doneStatusName: z.string().optional(),
      todoStatusName: z.string().optional(),
      repoUrl: z.string().url().optional(),
    })
    .superRefine((c, ctx) => {
      if ((c.flavor ?? "cloud") === "cloud") {
        if (c.authType === "pat") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["authType"],
            message:
              "Jira Cloud signs in with email + API token; a personal access token is Data Center only",
          });
        }
        if (!z.string().email().safeParse(c.email).success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["email"],
            message: "Jira Cloud needs the account's email",
          });
        }
        return;
      }
      if ((c.authType ?? "basic") === "basic" && !c.username?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["username"],
          message: "Jira Data Center basic auth needs a username (the login, not an email)",
        });
      }
    }),
  enabled: z.boolean().optional(),
  workspaceId: providerWorkspaceId,
});

const gitlabConfigSchema = z.object({
  source: z.literal("gitlab"),
  config: z
    .object({
      host: z.string().min(1).refine(isSsrfSafeHost, {
        message: "Host must not target private or internal addresses",
      }),
      token: z.string().min(1),
      projectPath: z.string().min(1).optional(),
      groupPath: z
        .string()
        .min(1)
        .optional()
        .describe("A group instead of a project: the issues of all its projects"),
      label: z.string().optional(),
      maxPages: z.number().int().positive().optional(),
    })
    .refine((c) => !!c.projectPath || !!c.groupPath, {
      message: "Give a projectPath or a groupPath",
      path: ["projectPath"],
    }),
  enabled: z.boolean().optional(),
  workspaceId: providerWorkspaceId,
});

const githubConfigSchema = z.object({
  source: z.literal("github"),
  config: z.object({
    token: z.string().optional(),
    owner: z.string().optional(),
    repo: z.string().optional(),
    label: z.string().optional(),
    maxPages: z.number().int().positive().optional(),
  }),
  enabled: z.boolean().optional(),
  workspaceId: providerWorkspaceId,
});

const linearConfigSchema = z.object({
  source: z.literal("linear"),
  config: z.object({
    apiKey: z.string().min(1),
    teamId: z.string().optional(),
    projectId: z.string().optional(),
    label: z.string().optional(),
    maxPages: z.number().int().positive().optional(),
    repoUrl: z.string().url().optional(),
  }),
  enabled: z.boolean().optional(),
  workspaceId: providerWorkspaceId,
});

const notionConfigSchema = z.object({
  source: z.literal("notion"),
  config: z.object({
    apiKey: z.string().min(1),
    databaseId: z.string().min(1),
    label: z.string().optional(),
    statusProperty: z.string().optional(),
    doneValue: z.string().optional(),
    titleProperty: z.string().optional(),
    maxPages: z.number().int().positive().optional(),
    repoUrl: z.string().url().optional(),
  }),
  enabled: z.boolean().optional(),
  workspaceId: providerWorkspaceId,
});

export const ticketProviderConfigSchema = z
  .discriminatedUnion("source", [
    jiraConfigSchema,
    gitlabConfigSchema,
    githubConfigSchema,
    linearConfigSchema,
    notionConfigSchema,
  ])
  .describe("Ticket provider configuration (discriminated by `source`)");

const ProviderListResponseSchema = z.object({ providers: z.array(TicketProviderSchema) });
const ProviderResponseSchema = z.object({ provider: TicketProviderSchema });
const SyncResponseSchema = z
  .object({ synced: z.unknown() })
  .describe("Aggregated sync counts by provider");
const WebhookOkResponseSchema = z.object({ ok: z.boolean() });

const moveProviderSchema = z
  .object({
    workspaceId: z.string().uuid().describe("The workspace the provider belongs to from now on"),
  })
  .describe("Move a ticket provider to another workspace");

async function workspaceExists(id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, id));
  return !!row;
}

type ProviderPlacement =
  { workspaceId: string; deploymentWide: false } | { workspaceId: null; deploymentWide: true };

/**
 * Where a new provider is filed. The workspace its deployment admin named,
 * when it exists; else the workspace the request is made in, which is where
 * the person adding it will look for its tasks and tickets (the setup wizard
 * names none). With sign-in off there is no such workspace and one tenant:
 * the provider is deployment-wide and routes by repo, as every provider did
 * before #867, so repos with or without a workspace keep working. Anything
 * else is refused: a provider is never stored where it would sync nothing,
 * and never under a workspace nobody chose.
 */
async function placeNewProvider(
  requested: string | undefined,
  req: FastifyRequest,
): Promise<ProviderPlacement | { error: string }> {
  if (requested) {
    return (await workspaceExists(requested))
      ? { workspaceId: requested, deploymentWide: false }
      : { error: "Workspace not found" };
  }
  const current = req.user?.workspaceId;
  if (current && (await workspaceExists(current))) {
    return { workspaceId: current, deploymentWide: false };
  }
  if (isAuthDisabled()) return { workspaceId: null, deploymentWide: true };
  return { error: "Choose the workspace this ticket provider belongs to (workspaceId)" };
}

/**
 * What the settings list says about where a provider's tickets go:
 * `workspace` (its own), `deployment` (deployment-wide: by who registered
 * the repo, the routing from before #867) or `none` (its workspace was
 * deleted; it syncs nothing until it is given one). `needsWorkspace` asks a
 * deployment admin to pick one: always for `none`, and for `deployment`
 * whenever sign-in is on.
 */
function providerRouting(row: { workspaceId: string | null; deploymentWide: boolean }) {
  const routing = row.workspaceId ? "workspace" : row.deploymentWide ? "deployment" : "none";
  return {
    routing,
    needsWorkspace: routing === "none" || (routing === "deployment" && !isAuthDisabled()),
  } as const;
}

/** Each provider row with its workspace's name, for the settings list. */
async function withWorkspaceNames<
  T extends { workspaceId: string | null; deploymentWide: boolean },
>(
  rows: T[],
): Promise<Array<T & { workspaceName: string | null } & ReturnType<typeof providerRouting>>> {
  const ids = [...new Set(rows.map((r) => r.workspaceId).filter((id): id is string => !!id))];
  const names = new Map<string, string>();
  if (ids.length > 0) {
    const found = await db
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces)
      .where(inArray(workspaces.id, ids));
    for (const w of found) names.set(w.id, w.name);
  }
  return rows.map((r) => ({
    ...r,
    workspaceName: r.workspaceId ? (names.get(r.workspaceId) ?? null) : null,
    ...providerRouting(r),
  }));
}

export async function verifyGitHubSignature(
  rawBody: Buffer,
  signature: string,
  secret: string,
): Promise<boolean> {
  const prefix = "sha256=";
  if (!signature.startsWith(prefix)) return false;
  const sigBytes = Buffer.from(signature.slice(prefix.length), "hex");

  const verifier = new HmacSha256Verifier(secret);
  return verifier.verify(rawBody, sigBytes);
}

export async function ticketRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  // A ticket provider belongs to one workspace, but which one is the
  // deployment admin's choice: creating, moving, listing and removing
  // providers all take a deployment admin, so a workspace admin can neither
  // read another workspace's provider nor point one at their own workspace.
  app.get(
    "/api/tickets/providers",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "listTicketProviders",
        summary: "List configured ticket providers",
        description:
          "Return the deployment's ticket providers (deployment admins only), each with the " +
          "workspace it belongs to (`workspaceId`, `workspaceName`), how its tickets are " +
          "routed (`routing`: `workspace` | `deployment` | `none`) and whether it still " +
          "`needsWorkspace`. Credentials are never returned: `hasToken` says whether one is stored.",
        tags: ["Repos & Integrations"],
        response: { 200: ProviderListResponseSchema },
      },
    },
    async (_req, reply) => {
      const providers = await withWorkspaceNames(await db.select().from(ticketProviders));

      // Annotate each provider with auth failure status from both:
      // 1. The provider row itself (last_error, consecutive_failures)
      // 2. Legacy auth_events table for backwards compat
      const cutoff = new Date(Date.now() - RECENT_AUTH_FAILURE_WINDOW_MS);
      const failedRows = await db
        .selectDistinct({ source: authEvents.source })
        .from(authEvents)
        .where(
          and(gt(authEvents.createdAt, cutoff), sql`${authEvents.source} LIKE 'ticket-sync:%'`),
        );
      const failedIds = new Set(
        failedRows.map((r) => r.source?.replace("ticket-sync:", "")).filter(Boolean),
      );
      const stored = await storedProviderSecrets();
      const annotated = providers.map((p) => ({
        ...publicProvider(p, stored),
        hasAuthFailure: failedIds.has(p.id) || (p.consecutiveFailures ?? 0) > 0,
      }));

      reply.send({ providers: annotated });
    },
  );

  app.post(
    "/api/tickets/sync",
    {
      preHandler: [requireRole("member")],
      schema: {
        operationId: "syncTicketProviders",
        summary: "Force a ticket sync",
        description:
          "Trigger an immediate sync across all enabled ticket providers. Useful " +
          "for debugging — the sync worker runs this automatically on a schedule.",
        tags: ["Repos & Integrations"],
        response: { 200: SyncResponseSchema },
      },
    },
    async (_req, reply) => {
      const synced = await syncAllTickets();
      reply.send({ synced });
    },
  );

  app.post(
    "/api/tickets/providers",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "createTicketProvider",
        summary: "Configure a ticket provider",
        description:
          "Register a new ticket provider (jira, gitlab, github, linear, notion). " +
          "Sensitive fields (API tokens) are stored as encrypted secrets " +
          "linked to the provider record. The provider belongs to one workspace " +
          "(`workspaceId`, default the workspace the request is made in): its tickets " +
          "become tasks and fire ticket triggers there only.",
        tags: ["Repos & Integrations"],
        body: ticketProviderConfigSchema,
        response: { 201: ProviderResponseSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const body = req.body;
      // A ticket source the deployment leaves out (OPTIO_TICKET_SOURCES).
      const unavailable = ticketSourceRefusal(body.source);
      if (unavailable) return reply.status(400).send({ error: unavailable });

      const placement = await placeNewProvider(body.workspaceId, req);
      if ("error" in placement) return reply.status(400).send({ error: placement.error });

      const sensitiveFields = SENSITIVE_PROVIDER_FIELDS[body.source] ?? [];
      const safeConfig: Record<string, unknown> = { ...body.config };
      const sensitiveValues: Record<string, string> = {};

      for (const field of sensitiveFields) {
        if (safeConfig[field]) {
          sensitiveValues[field] = safeConfig[field] as string;
          delete safeConfig[field];
        }
      }

      const [provider] = await db
        .insert(ticketProviders)
        .values({
          source: body.source,
          config: safeConfig,
          enabled: body.enabled ?? true,
          ...placement,
        })
        .returning();

      const hasSecret = Object.keys(sensitiveValues).length > 0;
      if (hasSecret) {
        await storeSecret(
          providerSecretName(provider.id),
          JSON.stringify(sensitiveValues),
          "ticket-provider",
        );
      }

      const [named] = await withWorkspaceNames([provider]);
      reply.status(201).send({
        provider: publicProvider(
          named,
          new Set(hasSecret ? [providerSecretName(provider.id)] : []),
        ),
      });
    },
  );

  app.delete(
    "/api/tickets/providers/:id",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "deleteTicketProvider",
        summary: "Delete a ticket provider",
        description: "Delete a ticket provider and its encrypted credentials.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        response: { 204: z.null() },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      await db.delete(ticketProviders).where(eq(ticketProviders.id, id));
      await deleteSecret(providerSecretName(id), "ticket-provider");
      reply.status(204).send(null);
    },
  );

  app.patch(
    "/api/tickets/providers/:id",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "moveTicketProvider",
        summary: "Move a ticket provider to another workspace",
        description:
          "Give a ticket provider a workspace, or another one (deployment admins only). From " +
          "the next sync its tickets become tasks and fire ticket triggers in that " +
          "workspace only; tasks it already created stay where they are.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        body: moveProviderSchema,
        response: {
          200: ProviderResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const { workspaceId } = req.body;
      if (!(await workspaceExists(workspaceId))) {
        return reply.status(400).send({ error: "Workspace not found" });
      }
      const [provider] = await db
        .update(ticketProviders)
        .set({ workspaceId, deploymentWide: false, updatedAt: new Date() })
        .where(eq(ticketProviders.id, id))
        .returning();
      if (!provider) return reply.status(404).send({ error: "Provider not found" });
      const [named] = await withWorkspaceNames([provider]);
      reply.send({ provider: publicProvider(named, await storedProviderSecrets()) });
    },
  );

  app.patch(
    "/api/tickets/providers/:id/re-enable",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "reEnableTicketProvider",
        summary: "Re-enable a ticket provider",
        description:
          "Clear error state and re-enable a ticket provider that was auto-disabled " +
          "after consecutive sync failures. Use after refreshing the provider's token.",
        tags: ["Repos & Integrations"],
        params: IdParamsSchema,
        response: { 200: ProviderResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { id } = req.params;
      const [provider] = await db
        .update(ticketProviders)
        .set({
          enabled: true,
          lastError: null,
          lastErrorAt: null,
          consecutiveFailures: 0,
        })
        .where(eq(ticketProviders.id, id))
        .returning();
      if (!provider) {
        return reply.status(404).send({ error: "Provider not found" });
      }
      reply.send({ provider: publicProvider(provider, await storedProviderSecrets()) });
    },
  );

  // GitHub webhook — hidden from spec because request body is verified via HMAC
  // and response is trivial. Uses preParsing to capture the raw bytes for the
  // signature check before JSON parsing.
  // Never registered when OPTIO_TRIGGERS leaves out GitHub: a delivery answers 404.
  receiverFor(app, "github").post("/api/webhooks/github", {
    schema: {
      hide: true,
      operationId: "githubWebhook",
      summary: "GitHub webhook receiver",
      description:
        "Inbound webhook endpoint for GitHub issue and PR events. Secured via " +
        "HMAC-SHA256 signature. Hidden from the public spec.",
      tags: ["Repos & Integrations"],
      response: { 200: WebhookOkResponseSchema, 401: ErrorResponseSchema },
    },
    // Bounded by the route's bodyLimit while reading (the endpoint is public).
    preParsing: captureRawBody,
    handler: async (req, reply) => {
      const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET;

      if (!webhookSecret) {
        logger.error("GITHUB_WEBHOOK_SECRET is not set — rejecting webhook request");
        return reply.status(401).send({ error: "Webhook secret not configured" });
      }

      const signature = req.headers["x-hub-signature-256"] as string | undefined;
      if (!signature) {
        logger.warn("Webhook request missing X-Hub-Signature-256 header");
        return reply.status(401).send({ error: "Missing signature" });
      }

      const rawBody = rawBodyOf(req);
      if (!(await verifyGitHubSignature(rawBody, signature, webhookSecret))) {
        logger.warn("Webhook signature verification failed");
        return reply.status(401).send({ error: "Invalid signature" });
      }

      const event = req.headers["x-github-event"];
      const rawPayload = req.body;
      const payload = rawPayload as Record<string, Record<string, unknown> | string | undefined>;
      {
        // Anything about a repo may change its PRs' state in the PR panel.
        const repoUrl = (payload.repository as Record<string, unknown> | undefined)?.html_url;
        if (typeof repoUrl === "string") {
          const { invalidatePrInboxRepo } = await import("../services/pr-inbox-cache.js");
          invalidatePrInboxRepo(repoUrl);
        }
      }
      if (typeof event === "string") {
        const { normalizeGitHubEvent } = await import("../services/event-trigger-service.js");
        const { acceptTriggerEvent } = await import("../services/trigger-delivery.js");
        const normalized = normalizeGitHubEvent(event, rawPayload);
        if (normalized)
          await acceptTriggerEvent(
            "github",
            typeof req.headers["x-github-delivery"] === "string"
              ? req.headers["x-github-delivery"]
              : undefined,
            normalized,
          );
      }

      // GitHub signs no timestamp, so a captured delivery stays validly
      // signed forever. Drop replays (and GitHub's own redeliveries) by the
      // unique X-GitHub-Delivery id, claimed in the database so every API
      // instance sees the claim.
      const delivery = req.headers["x-github-delivery"];
      if (typeof delivery === "string" && !(await claimDelivery("github", delivery))) {
        logger.info({ delivery }, "Ignoring already-processed GitHub delivery");
        return reply.status(200).send({ ok: true });
      }

      // A comment mentioning Optio's GitHub bot, when it is on
      // (services/gitlab-bot/, docs/gitlab-bot.md; off by default).
      if (event === "issue_comment") {
        const { acceptGitHubMention } = await import("../services/gitlab-bot/ingress.js");
        await acceptGitHubMention(rawPayload, typeof delivery === "string" ? delivery : undefined);
      }

      if (event === "issues" && payload.action === "labeled") {
        const label = (payload.label as Record<string, unknown> | undefined)?.name;
        if (label === "optio") {
          logger.info(
            { issue: (payload.issue as Record<string, unknown> | undefined)?.number },
            "GitHub issue labeled with optio",
          );
          await syncAllTickets();
        }
      }

      if (
        event === "pull_request" &&
        payload.action === "closed" &&
        (payload.pull_request as Record<string, unknown> | undefined)?.merged
      ) {
        const prUrl = String((payload.pull_request as Record<string, unknown>).html_url ?? "");
        const matchingTask = await taskService.getTaskByPrUrl(prUrl);

        if (matchingTask) {
          try {
            await taskService.transitionTask(
              matchingTask.id,
              TaskState.COMPLETED,
              "pr_merged",
              prUrl,
            );
            logger.info({ taskId: matchingTask.id, prUrl }, "Task completed via PR merge");
          } catch {
            // May already be completed
          }
        }
      }

      reply.status(200).send({ ok: true });
    },
  });
}
