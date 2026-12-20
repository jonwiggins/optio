import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { deploymentSettings } from "../db/schema.js";

/**
 * Deployment-wide settings a deployment admin changes in the app (Settings →
 * Access), over the deployment's own default from the environment (the
 * chart's values). One row per key in `deployment_settings`; a key with no
 * row follows the environment. Read from the table every time (no cache):
 * the API may run several replicas, and a change must hold on all of them
 * at once; nothing reads these on a hot path.
 *
 * Keys today:
 *
 * | Key                   | Values                   | Environment default                                                   |
 * | --------------------- | ------------------------ | --------------------------------------------------------------------- |
 * | `workspaces.creation` | `"admins"`, `"everyone"` | `OPTIO_WORKSPACE_CREATION` (chart `workspaces.creation`), `everyone`  |
 * | `onboarding.enabled`  | `true`, `false`          | `OPTIO_ONBOARDING` (chart `onboarding.enabled`), `false`              |
 * | `deployment-admins.all-workspaces` | `true`, `false` | `OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES` (chart `auth.deploymentAdminsAllWorkspaces`) pins it when set (config wins); else `false` |
 * | `retention.runLogDays` | 1 to 36500 days | `OPTIO_RUN_LOG_RETENTION_DAYS` (chart `retention.runLogsDays`) pins it when set; otherwise keep forever by default |
 *
 * Sign-in session and CLI key lifetimes are limits (services/credential-lifetimes.ts).
 * | `merge.confirmation`  | `true`, `false`          | `OPTIO_MERGE_CONFIRMATION` (chart `merge.confirmation`), `false`       |
 *
 * Other deployment-wide settings live here too:
 * `getDeploymentSetting(key)` / `setDeploymentSetting(key, value, userId)`,
 * an on / off behaviour is a `DeploymentSwitch` (`switchPolicy`), and a
 * whole-number limit a `DeploymentLimit` (`limitPolicy`, `limitValue`).
 */

/** The stored value of `key`, or undefined when it has none (follow the environment). */
export async function getDeploymentSetting<T = unknown>(key: string): Promise<T | undefined> {
  const [row] = await db
    .select({ value: deploymentSettings.value })
    .from(deploymentSettings)
    .where(eq(deploymentSettings.key, key));
  return row ? (row.value as T) : undefined;
}

/**
 * `getDeploymentSetting`, but a read that fails (no database reachable) is
 * "nothing stored": the environment's default applies.
 */
async function storedOrUndefined(key: string): Promise<unknown> {
  try {
    return await getDeploymentSetting(key);
  } catch {
    return undefined;
  }
}

/** Store `value` for `key` (null: remove it, so the environment's default applies). */
export async function setDeploymentSetting(
  key: string,
  value: unknown,
  updatedBy: string | null,
): Promise<void> {
  if (value === null || value === undefined) {
    await db.delete(deploymentSettings).where(eq(deploymentSettings.key, key));
  } else {
    await db
      .insert(deploymentSettings)
      .values({ key, value, updatedBy, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: deploymentSettings.key,
        set: { value, updatedBy, updatedAt: new Date() },
      });
  }
  switchCache.delete(key);
}

/**
 * Where a setting's value comes from: saved in the app, the deployment's
 * environment default (nothing saved), or the deployment's config pinning it
 * (`config`: see "Pinned by the deployment's config" below).
 */
type SettingSource = "app" | "environment" | "config";

// ── Pinned by the deployment's config ───────────────────────────────────────
//
// Most settings here treat their env var as a default the app may override.
// A setting can instead let the deployment's config win: declare it with
// `configWins: true`. Then, whenever its env var is set (non-empty), that
// value applies and the app's saved value doesn't; the API reports
// `source: "config"` and `configEnv` (the variable's name), the settings
// route refuses a change to it with a 409 (`configPinnedRefusal`), and the
// web shows the value greyed out. With the variable unset or empty, the app's
// value applies over the default as usual. A chart value for such a setting
// must render the variable only when it is explicitly set (default null), or
// config would always win. Switches and limits both honour it; another kind
// of setting reads `pinnedBy` the same way.

/** A setting the deployment's config may pin: the env var, and whether config wins. */
export interface ConfigPinnable {
  readonly env: string;
  /** When the env var is set, it wins over the app (and the app can't change it). */
  readonly configWins?: boolean;
}

/** The env var pinning this setting now, or null: the app's value applies. */
export function pinnedBy(
  setting: ConfigPinnable,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return setting.configWins && (env[setting.env] ?? "").trim() !== "" ? setting.env : null;
}

/**
 * The message refusing a change to settings the deployment's config pins
 * (the route answers 409 `{ error }`), or null when none of `changes` is pinned.
 * `changes` pairs each field in the request body with its setting.
 */
export function configPinnedRefusal(
  changes: ReadonlyArray<readonly [field: string, setting: ConfigPinnable]>,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const [, setting] of changes) {
    const by = pinnedBy(setting, env);
    if (by) return `Set by ${by} in the deployment config; change it there`;
  }
  return null;
}

// ── workspaces.creation ─────────────────────────────────────────────────────

export const WORKSPACE_CREATION_KEY = "workspaces.creation";
type WorkspaceCreation = "admins" | "everyone";

function isWorkspaceCreation(v: unknown): v is WorkspaceCreation {
  return v === "admins" || v === "everyone";
}

/** The environment's answer: `admins` only when it says so, else `everyone`. */
function envWorkspaceCreation(env: NodeJS.ProcessEnv = process.env): WorkspaceCreation {
  return env.OPTIO_WORKSPACE_CREATION?.trim().toLowerCase() === "admins" ? "admins" : "everyone";
}

export interface WorkspaceCreationPolicy {
  /** Who may create a workspace now. */
  value: WorkspaceCreation;
  source: SettingSource;
  /** The environment's default (what "follow the deployment" means). */
  environment: WorkspaceCreation;
}

export async function workspaceCreationPolicy(): Promise<WorkspaceCreationPolicy> {
  const environment = envWorkspaceCreation();
  // An unreadable saved policy must not grant creation via a permissive default.
  const stored = await getDeploymentSetting(WORKSPACE_CREATION_KEY);
  return isWorkspaceCreation(stored)
    ? { value: stored, source: "app", environment }
    : { value: environment, source: "environment", environment };
}

// ── On / off switches ───────────────────────────────────────────────────────
//
// Behaviours a deployment admin turns on in the app (Settings → Access), over
// the deployment's own default from the environment; off unless one of them
// says so. A feature declares its switch once and reads it with `switchPolicy`:
//
//   export const MY_SWITCH: DeploymentSwitch = { key: "my.feature", env: "OPTIO_MY_FEATURE" };
//   export const myFeatureOn = async () => (await switchPolicy(MY_SWITCH)).value;

/**
 * An on / off deployment setting: its key in the table and the env var that
 * gives its default (or, with `configWins`, pins it when set).
 */
export interface DeploymentSwitch extends ConfigPinnable {
  readonly key: string;
}

export interface SwitchPolicy {
  /** On now. */
  value: boolean;
  source: SettingSource;
  /** The environment's default (what "follow the deployment" means). */
  environment: boolean;
  /** The env var pinning it; present only with `source: "config"`. */
  configEnv?: string;
}

/** The environment's answer for a switch: on only when it says true. */
export function envSwitch(sw: DeploymentSwitch, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env[sw.env] ?? "").trim().toLowerCase();
  return ["true", "1", "yes", "on"].includes(raw);
}

/** The switch's value, where it comes from and the environment's default (the settings page). */
export async function switchPolicy(sw: DeploymentSwitch): Promise<SwitchPolicy> {
  const environment = envSwitch(sw);
  const configEnv = pinnedBy(sw);
  if (configEnv) return { value: environment, source: "config", environment, configEnv };
  const stored = await storedOrUndefined(sw.key);
  return typeof stored === "boolean"
    ? { value: stored, source: "app", environment }
    : { value: environment, source: "environment", environment };
}

const SWITCH_CACHE_MS = 5_000;
/** The saved value of each switch (undefined: none saved), remembered briefly. */
const switchCache = new Map<string, { stored: unknown; until: number }>();

/** The saved value of `key`, remembered for `SWITCH_CACHE_MS` (the hot path). */
async function storedRemembered(key: string): Promise<unknown> {
  const now = Date.now();
  let hit = switchCache.get(key);
  if (!hit || hit.until <= now) {
    hit = { stored: await storedOrUndefined(key), until: now + SWITCH_CACHE_MS };
    switchCache.set(key, hit);
  }
  return hit.stored;
}

/** Whether the switch is on now, remembered for `SWITCH_CACHE_MS` (the hot path). */
export async function switchEnabled(sw: DeploymentSwitch): Promise<boolean> {
  if (pinnedBy(sw)) return envSwitch(sw);
  const stored = await storedRemembered(sw.key);
  return typeof stored === "boolean" ? stored : envSwitch(sw);
}

// ── Limits ──────────────────────────────────────────────────────────────────
//
// A whole number a deployment admin may set (Settings → Access), over the
// environment's default; no limit unless one of them sets one. 0 is "no
// limit": saved in the app it overrides a limit from the environment. A value
// outside `min`..`max` (or not a whole number) counts as unset.

/**
 * A numeric deployment setting: its key, the env var giving its default (or,
 * with `configWins`, pinning it when set; "0" pins "no limit"), and its bounds.
 */
export interface DeploymentLimit extends ConfigPinnable {
  readonly key: string;
  readonly min: number;
  readonly max: number;
  /** Optional diagnostic when an invalid config value disables the limit. */
  readonly onInvalidEnv?: () => void;
}

export interface LimitPolicy {
  /** The limit now; null: none. */
  value: number | null;
  source: SettingSource;
  /** The environment's default (what "follow the deployment" means); null: none. */
  environment: number | null;
  /** The env var pinning it; present only with `source: "config"`. */
  configEnv?: string;
}

/** A limit's value as stored or set: a whole number in bounds, or 0 for none. */
export function isLimitValue(limit: DeploymentLimit, v: unknown): v is number {
  return (
    typeof v === "number" && Number.isInteger(v) && (v === 0 || (v >= limit.min && v <= limit.max))
  );
}

/** The environment's answer for a limit; null when unset, 0 or invalid. */
function envLimit(limit: DeploymentLimit, env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = (env[limit.env] ?? "").trim();
  if (!raw) return null;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (isLimitValue(limit, n)) return n === 0 ? null : n;
  limit.onInvalidEnv?.();
  return null;
}

function limitFrom(limit: DeploymentLimit, stored: unknown): LimitPolicy {
  const environment = envLimit(limit);
  const configEnv = pinnedBy(limit);
  if (configEnv) return { value: environment, source: "config", environment, configEnv };
  return isLimitValue(limit, stored)
    ? { value: stored === 0 ? null : stored, source: "app", environment }
    : { value: environment, source: "environment", environment };
}

/** The limit, where it comes from and the environment's default (the settings page). */
export async function limitPolicy(limit: DeploymentLimit): Promise<LimitPolicy> {
  return limitFrom(limit, await storedOrUndefined(limit.key));
}

/** The limit now (null: none), remembered for `SWITCH_CACHE_MS` (the hot path). */
export async function limitValue(limit: DeploymentLimit): Promise<number | null> {
  return limitFrom(limit, await storedRemembered(limit.key)).value;
}

/** Forget every remembered switch (tests). */
export function forgetSwitches(): void {
  switchCache.clear();
}

// ── onboarding.enabled ──────────────────────────────────────────────────────

/**
 * The getting-started checklist on the Overview and Help → Using Optio in
 * the account menu (docs/using-optio.md). Web only: nothing on the server
 * changes with it. Off by default.
 */
export const ONBOARDING: DeploymentSwitch = {
  key: "onboarding.enabled",
  env: "OPTIO_ONBOARDING",
};

// ── deployment-admins.all-workspaces ────────────────────────────────────────

/**
 * Deployment admins are admins of every workspace, member or not
 * (`getWorkspaceAccess` in workspace-service.ts; docs/sign-in.md). The
 * deployment's config pins it when it sets
 * `OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES` (Helm
 * `auth.deploymentAdminsAllWorkspaces`, unset by default): Settings → Access
 * then shows it and can't change it. Otherwise a deployment admin turns it on
 * or off there; each change is logged. Off by default: a deployment admin
 * then acts only in the workspaces they belong to.
 */
export const DEPLOYMENT_ADMINS_ALL_WORKSPACES: DeploymentSwitch = {
  key: "deployment-admins.all-workspaces",
  env: "OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES",
  configWins: true,
};
/**
 * Like `switchEnabled`, but a failed read of the saved value answers
 * `onError` instead of the environment's default: for a switch whose "on" is
 * the safe side, so a database hiccup never relaxes it. Only a successful
 * read is remembered.
 */
async function switchEnabledOr(sw: DeploymentSwitch, onError: boolean): Promise<boolean> {
  const now = Date.now();
  let hit = switchCache.get(sw.key);
  if (!hit || hit.until <= now) {
    try {
      hit = { stored: await getDeploymentSetting(sw.key), until: now + SWITCH_CACHE_MS };
    } catch {
      return onError;
    }
    switchCache.set(sw.key, hit);
  }
  return typeof hit.stored === "boolean" ? hit.stored : envSwitch(sw);
}

// ── merge.confirmation ──────────────────────────────────────────────────────

/**
 * Automatic merging needs the checkbox AND a confirmation dialog, and the
 * reconciler merges only what a person confirmed (docs/merge-confirmation.md,
 * shared work/auto-merge.ts). Off by default.
 */
export const MERGE_CONFIRMATION: DeploymentSwitch = {
  key: "merge.confirmation",
  env: "OPTIO_MERGE_CONFIRMATION",
};

/**
 * Whether automatic merging needs the confirmation now. A failed read says
 * yes: that only holds back merges nobody confirmed, never allows one.
 */
export function mergeConfirmationRequired(): Promise<boolean> {
  return switchEnabledOr(MERGE_CONFIRMATION, true);
}
