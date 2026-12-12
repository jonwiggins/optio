import {
  REMOTE_WORKSPACES_SWITCH,
  remoteWorkspacesPolicy,
} from "../services/remote-workspace-policy.js";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { ErrorResponseSchema } from "../schemas/common.js";
import {
  mayCreateWorkspace,
  refuseUnlessDeploymentAdmin,
  requesterIsDeploymentAdmin,
} from "../services/deployment-admin-gates.js";
import {
  ConfigManagedError,
  ONBOARDING,
  WORKSPACE_CREATION_KEY,
  configOverride,
  isLimitValue,
  limitPolicy,
  overridablePolicy,
  setDeploymentSetting,
  setOverridable,
  switchPolicy,
  workspaceCreationPolicy,
  type DeploymentLimit,
} from "../services/deployment-settings.js";
import {
  CLI_KEY_MAX_DAYS,
  SESSION_IDLE_MINUTES,
  SESSION_MAX_HOURS,
} from "../services/credential-lifetimes.js";
import { logAction } from "../services/optio-action-service.js";
import { isAuthDisabled } from "../services/oauth/index.js";
import {
  RETENTION_MAX_DAYS,
  RETENTION_MIN_DAYS,
  RUN_RETENTION,
} from "../services/run-retention.js";

/**
 * Deployment-wide settings (services/deployment-settings.ts), on
 * Settings → Access. Anyone signed in reads them (the web app shows "New
 * workspace" by `mayCreateWorkspace`); only a deployment admin changes them.
 * A value of null goes back to the deployment's own default
 * (`OPTIO_WORKSPACE_CREATION` / chart `workspaces.creation`,
 * `OPTIO_ONBOARDING` / chart `onboarding.enabled`, and the session and CLI
 * key lifetimes in services/credential-lifetimes.ts).
 *
 * The run retention (services/run-retention.ts) goes the other way: saved
 * here unless the deployment's config sets it (`OPTIO_RUN_LOG_RETENTION_DAYS`,
 * chart `retention.runLogsDays`), which then wins; a change while it does is
 * a 409 (`ConfigManagedError`), and nothing in the request is saved.
 *
 * A feature that adds a setting adds its field to `SettingsResponseSchema`
 * and `UpdateBodySchema`, and its line to `current` and the `changes` below;
 * an on / off one answers as a `DeploymentSwitchSchema`.
 */

const SettingSourceSchema = z
  .enum(["app", "environment"])
  .describe("Saved in the app, or the deployment's environment default");

/** An on / off behaviour (services/deployment-settings.ts `SwitchPolicy`). */
const DeploymentSwitchSchema = z.object({
  value: z.boolean().describe("On now"),
  source: SettingSourceSchema,
  environment: z.boolean().describe("The environment's default"),
});

const WorkspaceCreationSchema = z.enum(["admins", "everyone"]);

/** A whole-number limit (services/deployment-settings.ts `LimitPolicy`). */
const DeploymentLimitSchema = z.object({
  value: z.number().int().nullable().describe("The limit now; null: none"),
  source: SettingSourceSchema,
  environment: z.number().int().nullable().describe("The environment's default; null: none"),
  min: z.number().int(),
  max: z.number().int(),
});

/** A limit to save: a whole number in bounds, 0 for "no limit", null to follow the deployment. */
const limitInput = (limit: DeploymentLimit, what: string) =>
  z
    .number()
    .int()
    .refine((v) => isLimitValue(limit, v), {
      message: `${what} must be 0 (no limit) or between ${limit.min} and ${limit.max}`,
    })
    .nullable()
    .optional()
    .describe(`${what}; 0 = no limit, null = the deployment's default`);

const withBounds = async (limit: DeploymentLimit) => ({
  ...(await limitPolicy(limit)),
  min: limit.min,
  max: limit.max,
});

/** A setting the deployment's config overrides (services/deployment-settings.ts `OverridablePolicy`). */
const RunRetentionSchema = z.object({
  value: z
    .number()
    .int()
    .nullable()
    .describe("Days finished work's logs, transcripts and prompts are kept; null = kept forever"),
  source: z
    .enum(["config", "app", "default"])
    .describe("config: set by the deployment's config (read-only here); app: saved here; default"),
  env: z.string().describe("The env var that overrides the setting when set"),
  min: z.number().int(),
  max: z.number().int(),
});

const SettingsResponseSchema = z.object({
  remoteWorkspaces: DeploymentSwitchSchema,
  workspaceCreation: z
    .object({
      value: WorkspaceCreationSchema,
      source: SettingSourceSchema,
      environment: WorkspaceCreationSchema,
    })
    .describe("Who may create a workspace (everyone by default)"),
  onboarding: DeploymentSwitchSchema.describe(
    "The getting-started checklist and the in-app guide (off by default)",
  ),
  sessionMaxHours: DeploymentLimitSchema.describe(
    "Hours a sign-in session lasts at most (none: the built-in 30 days)",
  ),
  sessionIdleMinutes: DeploymentLimitSchema.describe(
    "Minutes unused after which a session ends (none: the built-in 7 days)",
  ),
  cliKeyMaxDays: DeploymentLimitSchema.describe(
    "Days a key made by a CLI login lasts (none: it never expires); new keys only",
  ),
  runRetention: RunRetentionSchema.describe(
    "Days after which finished work's logs, transcripts and prompts are deleted, in every workspace (off by default)",
  ),
  canEdit: z.boolean().describe("The caller is a deployment admin"),
  mayCreateWorkspace: z.boolean().describe("The caller may create a workspace now"),
});

const UpdateBodySchema = z
  .object({
    remoteWorkspaces: z.boolean().nullable().optional(),
    workspaceCreation: WorkspaceCreationSchema.nullable()
      .optional()
      .describe("Who may create a workspace; null = the deployment's default"),
    onboarding: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "Show the getting-started checklist and the guide; null = the deployment's default",
      ),
    sessionMaxHours: limitInput(SESSION_MAX_HOURS, "Session max lifetime in hours"),
    sessionIdleMinutes: limitInput(SESSION_IDLE_MINUTES, "Session idle timeout in minutes"),
    cliKeyMaxDays: limitInput(CLI_KEY_MAX_DAYS, "CLI key lifetime in days"),
    runRetentionDays: z
      .number()
      .int()
      .min(RETENTION_MIN_DAYS)
      .max(RETENTION_MAX_DAYS)
      .nullable()
      .optional()
      .describe(
        `Delete finished work's logs, transcripts and prompts after this many days ` +
          `(${RETENTION_MIN_DAYS} to ${RETENTION_MAX_DAYS}); null = keep them forever. ` +
          "409 while OPTIO_RUN_LOG_RETENTION_DAYS sets it",
      ),
  })
  .describe("Deployment settings to change");

export async function deploymentSettingsRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  const current = async (req: Parameters<typeof mayCreateWorkspace>[0]) => ({
    workspaceCreation: await workspaceCreationPolicy(),
    remoteWorkspaces: await remoteWorkspacesPolicy(),
    onboarding: await switchPolicy(ONBOARDING),
    sessionMaxHours: await withBounds(SESSION_MAX_HOURS),
    sessionIdleMinutes: await withBounds(SESSION_IDLE_MINUTES),
    cliKeyMaxDays: await withBounds(CLI_KEY_MAX_DAYS),
    runRetention: {
      ...(await overridablePolicy(RUN_RETENTION)),
      min: RETENTION_MIN_DAYS,
      max: RETENTION_MAX_DAYS,
    },
    canEdit: await requesterIsDeploymentAdmin(req),
    mayCreateWorkspace: await mayCreateWorkspace(req),
  });

  app.get(
    "/api/deployment-settings",
    {
      schema: {
        operationId: "getDeploymentSettings",
        summary: "Deployment-wide settings",
        description:
          "Who may create workspaces, whether the getting-started guide shows, and the " +
          "session and CLI key lifetimes, the run retention (and where each comes from), whether the caller may change the settings, and " +
          "whether the caller may create a workspace now.",
        tags: ["Setup & Settings"],
        response: { 200: SettingsResponseSchema, 401: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      // With auth disabled the local dev user acts as the admin, as on every settings route.
      if (!req.user && !isAuthDisabled()) {
        return reply.status(401).send({ error: "Authentication required" });
      }
      reply.send(await current(req));
    },
  );

  app.put(
    "/api/deployment-settings",
    {
      schema: {
        operationId: "updateDeploymentSettings",
        summary: "Change deployment-wide settings",
        description:
          "Deployment admins only. `null` returns a setting to the deployment's default " +
          "(for `runRetentionDays`: keep forever). 409, saving nothing, when the request " +
          "changes a setting the deployment's config sets.",
        tags: ["Setup & Settings"],
        body: UpdateBodySchema,
        response: {
          200: SettingsResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user && !isAuthDisabled()) {
        return reply.status(401).send({ error: "Authentication required" });
      }
      const refused = await refuseUnlessDeploymentAdmin(
        req,
        reply,
        "Only a deployment admin changes deployment settings",
      );
      if (refused) return reply;
      // Refused before anything is saved: the config owns the retention.
      if (req.body.runRetentionDays !== undefined && configOverride(RUN_RETENTION)) {
        return reply.status(409).send({ error: new ConfigManagedError(RUN_RETENTION.env).message });
      }
      const changes: Array<[string, unknown]> = [];
      if (req.body.remoteWorkspaces !== undefined)
        changes.push([REMOTE_WORKSPACES_SWITCH.key, req.body.remoteWorkspaces]);
      if (req.body.workspaceCreation !== undefined)
        changes.push([WORKSPACE_CREATION_KEY, req.body.workspaceCreation]);
      if (req.body.onboarding !== undefined) changes.push([ONBOARDING.key, req.body.onboarding]);
      for (const [field, limit] of [
        ["sessionMaxHours", SESSION_MAX_HOURS],
        ["sessionIdleMinutes", SESSION_IDLE_MINUTES],
        ["cliKeyMaxDays", CLI_KEY_MAX_DAYS],
      ] as const) {
        if (req.body[field] !== undefined) changes.push([limit.key, req.body[field]]);
      }
      if (req.body.runRetentionDays !== undefined)
        changes.push([RUN_RETENTION.key, req.body.runRetentionDays]);
      for (const [key, value] of changes) {
        if (key === RUN_RETENTION.key) {
          await setOverridable(RUN_RETENTION, value as number | null, req.user?.id ?? null);
        } else {
          await setDeploymentSetting(key, value, req.user?.id ?? null);
        }
        logAction({
          // The deployment's, not the admin's current workspace's: deployment admins only.
          workspaceId: null,
          userId: req.user?.id,
          action: "deployment_settings.update",
          params: { name: key },
          // The log keeps only allowlisted params (optio-action-service.ts).
          result: { key, value },
          success: true,
        }).catch(() => {});
      }
      reply.send(await current(req));
    },
  );
}
