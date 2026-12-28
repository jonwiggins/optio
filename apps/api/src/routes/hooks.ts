import { receiverFor } from "../services/feature-guard.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { SelfSecretTriggerType } from "@optio/shared";
import { getTrigger, getWebhookTriggerByPath } from "../services/trigger-service.js";
import type { TriggerFireResult } from "../services/trigger-dispatch.js";
import {
  fireTriggerDurably as fireTrigger,
  DeliveryPendingError,
  deliveryKey,
} from "../services/trigger-delivery.js";
import { UnfinishedTicketRunError } from "../services/ticket-run-dedup.js";
import {
  firingFor,
  normalizeAlertmanagerEvent,
  normalizeDatadogEvent,
  normalizeJenkinsEvent,
  normalizePylonEvent,
  jenkinsDeliveryKey,
  type EventOf,
} from "../services/event-trigger-service.js";
import {
  captureRawBody,
  hmacHex,
  presentedSecret,
  rawBodyOf,
  safeEqualHex,
  verifyTriggerSecret,
  TriggerSecretBusyError,
} from "../utils/webhook-signature.js";
import { logger } from "../logger.js";
import { ErrorResponseSchema } from "../schemas/common.js";

const webhookPathSchema = z
  .object({
    webhookPath: z.string().min(1).describe("Opaque path configured on the webhook trigger"),
  })
  .describe("Path parameters: webhook path");

const webhookBodySchema = z
  .record(z.unknown())
  .default({})
  .describe("Arbitrary JSON payload from the upstream webhook provider");

const WebhookAcceptedResponseSchema = z
  .object({
    deliveryId: z.string().optional(),
    queued: z.boolean().optional(),
    runId: z.string().optional().describe("Workflow run id when the target is a job"),
    taskId: z.string().optional().describe("Task id when the target is a task_config"),
    terminalId: z
      .string()
      .optional()
      .describe("Local terminal id when the target is a local_blueprint"),
  })
  .describe("Webhook accepted and run/task queued");

const SelfSecretAcceptedResponseSchema = WebhookAcceptedResponseSchema.extend({
  matched: z
    .boolean()
    .optional()
    .describe("false when the delivery's event kind isn't one the trigger listens for"),
  skipped: z
    .boolean()
    .optional()
    .describe("true when the Work already has an unfinished run for the event's ticket"),
  reason: z.string().optional().describe("Why nothing started, when skipped"),
}).describe("Delivery accepted; what it started, if it matched");

const selfSecretParamsSchema = z
  .object({ triggerId: z.string().uuid().describe("The trigger's id") })
  .describe("Path parameters: trigger id");

/**
 * The self-secret receivers: a provider that can't sign its deliveries posts
 * to its trigger's own URL with the trigger's secret, and the delivery is
 * matched and fired for that one trigger.
 */
const SELF_SECRET_RECEIVERS: Record<
  SelfSecretTriggerType,
  {
    name: string;
    operationId: string;
    description: string;
    normalize: (body: unknown) => EventOf<SelfSecretTriggerType> | null;
    /**
     * The delivery's identity when the payload carries one, so a sender
     * that reports one happening twice (or retries) starts one thing.
     * An `Idempotency-Key` header wins.
     */
    deliveryKeyOf?: (event: EventOf<SelfSecretTriggerType>) => string | null;
  }
> = {
  pylon: {
    name: "Pylon",
    operationId: "triggerPylonWebhook",
    description:
      "Where a Pylon trigger (Pylon → Settings → Triggers, a webhook action) " +
      "posts. Pylon doesn't sign deliveries, so each Optio Pylon trigger has " +
      "its own shared secret — returned once when the trigger is created — " +
      "which the delivery must carry in an `X-Optio-Secret` header (or as " +
      "`Authorization: Bearer <secret>`), added as a custom request header in " +
      "Pylon. The payload is whatever the Pylon trigger sends; its event kind " +
      "(`event` / `event_type` / `type` / `trigger` / `data.event`) is matched " +
      "against the trigger's `events` filter, and its issue fields become " +
      "prompt params. Rate limited to 60/minute.",
    normalize: normalizePylonEvent,
  },
  alertmanager: {
    name: "Alertmanager",
    operationId: "triggerAlertmanagerWebhook",
    description:
      "Where a Prometheus Alertmanager `webhook_config` or a Grafana Alerting " +
      "webhook contact point posts for one Optio trigger. Neither signs, so the " +
      "delivery carries the trigger's shared secret — returned once when the " +
      "trigger is created — as `Authorization: Bearer <secret>`, as the password " +
      "of HTTP basic auth (any user), or in an `X-Optio-Secret` header. One " +
      "delivery is one alert group; its status (firing / resolved), alert " +
      "names, severities and receiver are matched against the trigger's filters " +
      "and every alert's labels and annotations become prompt params. Rate " +
      "limited to 60/minute.",
    normalize: normalizeAlertmanagerEvent,
  },
  datadog: {
    name: "Datadog",
    operationId: "triggerDatadogWebhook",
    description:
      "Where a Datadog webhook (Integrations → Webhooks, then `@webhook-<name>` " +
      "in a monitor's message) posts for one Optio trigger. Datadog doesn't " +
      "sign, so the webhook's custom headers carry the trigger's shared secret " +
      "— returned once when the trigger is created — as `X-Optio-Secret` (or " +
      "`Authorization: Bearer <secret>`). The payload is the webhook's template: " +
      "use `DATADOG_PAYLOAD_TEMPLATE` so the transition, priority, tags and the " +
      "monitor's query reach the trigger's filters and prompt params. Rate " +
      "limited to 60/minute.",
    normalize: normalizeDatadogEvent,
  },
  jenkins: {
    name: "Jenkins",
    operationId: "triggerJenkinsWebhook",
    description:
      "Where Jenkins reports a build for one Optio trigger: the Notification " +
      "plugin (JSON format) or a Jenkinsfile `post` step (docs/jenkins.md). " +
      "Jenkins doesn't sign, so the delivery carries the trigger's shared " +
      "secret — returned once when the trigger is created — as `X-Optio-Secret`, " +
      "`Authorization: Bearer <secret>`, or the password of HTTP basic auth. The " +
      "build's result (started / succeeded / failed / unstable / aborted / " +
      "not built), job and branch are matched against the trigger's filters, " +
      "and its job, number, URL, branch, commit, parameters and any log lines " +
      "sent become prompt params. One build result starts one run, whichever " +
      "phases the plugin reports. Rate limited to 60/minute.",
    normalize: normalizeJenkinsEvent,
    deliveryKeyOf: (event) => jenkinsDeliveryKey(event as EventOf<"jenkins">),
  },
};

/** The 202 for what a firing started, in the generic hook's shape. */
function accepted(fired: TriggerFireResult): Record<string, string> {
  switch (fired.kind) {
    case "workflow_run":
      return { runId: fired.id };
    case "task":
      return { taskId: fired.id };
    case "local_terminal":
      return { terminalId: fired.id };
    case "persistent_agent":
      // The agent id rides in runId for back-compat with the original
      // webhook response shape.
      return { runId: fired.id };
    default:
      return {};
  }
}

/**
 * Resolve a simple JSON-path expression (e.g. "$.foo.bar") against an object.
 * Supports dotted property access only — no arrays, filters, or wildcards.
 */
function resolveJsonPath(obj: unknown, path: string): unknown {
  const normalized = path.startsWith("$.") ? path.slice(2) : path;
  const segments = normalized.split(".");

  let current: unknown = obj;
  for (const seg of segments) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[seg];
  }
  return current;
}

function applyParamMapping(
  body: Record<string, unknown>,
  mapping: Record<string, unknown>,
): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [key, pathExpr] of Object.entries(mapping)) {
    if (typeof pathExpr === "string") {
      params[key] = resolveJsonPath(body, pathExpr);
    }
  }
  return params;
}

export async function hookRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  receiverFor(app, "webhook").post(
    "/api/hooks/:webhookPath",
    {
      preParsing: captureRawBody,
      config: {
        rateLimit: {
          max: 60,
          timeWindow: "1 minute",
        },
      },
      schema: {
        operationId: "triggerWebhookWorkflow",
        summary: "Webhook trigger ingress",
        description:
          "Public webhook ingress for workflow triggers. Each configured " +
          "webhook trigger has a unique `webhookPath` the upstream caller " +
          "posts to. Deployments can block triggers without a signing key. " +
          "If the trigger has a secret configured, the request " +
          "must include an `X-Optio-Signature` header with an HMAC-SHA256 " +
          "digest of the raw request body. The body is passed through the " +
          "trigger's `paramMapping` to build workflow params, then a " +
          "workflow run is created. Rate limited to 60/minute per webhook.",
        tags: ["System"],
        security: [],
        params: webhookPathSchema,
        body: webhookBodySchema,
        response: {
          202: WebhookAcceptedResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { webhookPath } = req.params;

      const match = await getWebhookTriggerByPath(webhookPath);
      if (!match?.trigger.enabled) {
        return reply.status(404).send({ error: "Webhook trigger not found" });
      }

      const { trigger, signingKey } = match;
      // Apply the deployment policy at ingress for every writer, including
      // legacy triggers and manifests that carry only the webhook path.
      if (
        signingKey === null &&
        process.env.OPTIO_REQUIRE_SIGNED_WEBHOOKS?.trim().toLowerCase() === "true"
      ) {
        return reply.status(401).send({ error: "This deployment requires a webhook signing key" });
      }
      if (signingKey !== null) {
        const signature = req.headers["x-optio-signature"];

        if (!signature) {
          return reply
            .status(401)
            .send({ error: "Missing X-Optio-Signature header — signature required" });
        }

        if (
          !signingKey ||
          typeof signature !== "string" ||
          !safeEqualHex(hmacHex(signingKey, rawBodyOf(req)), signature)
        ) {
          return reply.status(401).send({ error: "Invalid signature" });
        }
      }

      const body = req.body;
      const paramMapping = trigger.paramMapping;
      const params = paramMapping ? applyParamMapping(body, paramMapping) : body;

      // One dispatcher for every target: a Job run, a Task, a Local terminal,
      // a persistent-agent message. A spawn that fails (no host, dir
      // unresolved) is the caller's 404-ish outcome, not a 500 — the trigger
      // itself was valid.
      let fired;
      try {
        fired = await fireTrigger(
          trigger,
          {
            source: "webhook",
            params,
            message:
              typeof body === "string"
                ? body
                : `Webhook payload:\n${JSON.stringify(params ?? body, null, 2)}`,
          },
          typeof req.headers["idempotency-key"] === "string"
            ? `hook:${trigger.id}:${deliveryKey(req.headers["idempotency-key"])}`
            : undefined,
        );
      } catch (err) {
        if (err instanceof DeliveryPendingError)
          return reply.status(202).send({ queued: err.queued, deliveryId: err.deliveryId });
        throw err;
      }
      if (!fired) {
        return reply.status(404).send({ error: "Trigger target not found or disabled" });
      }
      return reply.status(202).send(accepted(fired));
    },
  );

  for (const [type, receiver] of Object.entries(SELF_SECRET_RECEIVERS) as [
    SelfSecretTriggerType,
    (typeof SELF_SECRET_RECEIVERS)[SelfSecretTriggerType],
  ][]) {
    receiverFor(app, type).post(
      `/api/hooks/${type}/:triggerId`,
      {
        config: {
          rateLimit: {
            max: 60,
            timeWindow: "1 minute",
          },
        },
        schema: {
          operationId: receiver.operationId,
          summary: `${receiver.name} trigger ingress`,
          description: receiver.description,
          tags: ["System"],
          security: [],
          params: selfSecretParamsSchema,
          body: webhookBodySchema,
          response: {
            202: SelfSecretAcceptedResponseSchema,
            503: ErrorResponseSchema,
            401: ErrorResponseSchema,
            404: ErrorResponseSchema,
          },
        },
      },
      async (req, reply) => {
        const trigger = await getTrigger(req.params.triggerId);
        if (!trigger || trigger.type !== type || !trigger.enabled) {
          return reply.status(404).send({ error: `${receiver.name} trigger not found` });
        }
        const config = trigger.config ?? {};
        const secret = config.secret;
        if (!secret) {
          logger.error(
            { triggerId: trigger.id, type },
            `${receiver.name} trigger has no secret — rejecting`,
          );
          return reply.status(401).send({ error: `${receiver.name} trigger has no secret` });
        }
        try {
          if (!(await verifyTriggerSecret(presentedSecret(req.headers), secret))) {
            return reply.status(401).send({ error: "Invalid or missing X-Optio-Secret" });
          }
        } catch (error) {
          if (error instanceof TriggerSecretBusyError) {
            reply.header("Retry-After", "2");
            return reply.status(503).send({ error: error.message });
          }
          throw error;
        }

        const event = receiver.normalize(req.body);
        if (!event) return reply.status(202).send({ matched: false });
        const firing = firingFor(type, event, config);
        if (!firing) return reply.status(202).send({ matched: false });
        const { matched: _matched, ...rest } = firing;
        const idempotencyKey =
          typeof req.headers["idempotency-key"] === "string"
            ? req.headers["idempotency-key"]
            : (receiver.deliveryKeyOf?.(event) ?? null);

        let fired;
        try {
          fired = await fireTrigger(
            trigger,
            rest,
            idempotencyKey ? `hook:${trigger.id}:${deliveryKey(idempotencyKey)}` : undefined,
          );
        } catch (err) {
          if (err instanceof DeliveryPendingError)
            return reply.status(202).send({ queued: err.queued, deliveryId: err.deliveryId });
          if (err instanceof UnfinishedTicketRunError)
            return reply.status(202).send({ skipped: true, reason: err.message });
          throw err;
        }
        if (!fired) {
          return reply.status(404).send({ error: "Trigger target not found or disabled" });
        }
        return reply.status(202).send(accepted(fired));
      },
    );
  }
}
