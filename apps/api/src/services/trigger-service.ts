/**
 * Triggers — the *When* of any definition. One CRUD over `workflow_triggers`
 * for every target type (a Job, a scheduled Task, a Local automation, a
 * persistent agent, a PR review): the routes for each target call in here,
 * so a schedule, a webhook path, a ticket filter, or a GitHub / GitLab /
 * Slack / Linear / Jira / Pylon / PagerDuty / Sentry / Alertmanager / Datadog / Jenkins
 * event behaves the same whatever it starts. Firing is the dispatcher's job
 * (`trigger-dispatch.ts`).
 */
import { randomBytes } from "node:crypto";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import {
  ALERTMANAGER_EVENT_KINDS,
  DATADOG_EVENT_KINDS,
  DATADOG_PRIORITIES,
  JENKINS_EVENT_KINDS,
  BODY_PATTERN_MAX,
  GITHUB_EVENT_KINDS,
  GITHUB_PERSONAL_EVENT_KINDS,
  GITHUB_POSTED_BY,
  GITHUB_REVIEW_STATES,
  GITLAB_EVENT_KINDS,
  GITLAB_PERSONAL_EVENT_KINDS,
  JIRA_EVENT_KINDS,
  JIRA_PERSONAL_EVENT_KINDS,
  LINEAR_EVENT_KINDS,
  LINEAR_PERSONAL_EVENT_KINDS,
  PAGERDUTY_EVENT_KINDS,
  PAGERDUTY_URGENCIES,
  SELF_SECRET_TRIGGER_TYPES,
  SENTRY_EVENT_KINDS,
  SENTRY_LEVELS,
  SLACK_POSTED_BY,
  TRIGGER_TYPES_FOR_TARGET,
  isSelfSecretTriggerType,
  parseBodyPattern,
  type TriggerTargetType,
  type TriggerType,
} from "@optio/shared";
import { db } from "../db/client.js";
import { triggerSigningKeys, workflowTriggers } from "../db/schema.js";
import { triggerSecretDigest } from "../utils/webhook-signature.js";
import { openTriggerSigningKey, storeTriggerSigningKey } from "./trigger-signing-keys.js";
import { computeNextFire } from "../utils/cron.js";
import { updatedAtMatches } from "../utils/pg-timestamp.js";
import { ticketSourceRefusal, triggerRefusal } from "./feature-guard.js";
// The pool, or a transaction — so a trigger can be written with the row it starts.
import type { Db } from "./work-definition-service.js";

export type TriggerRow = typeof workflowTriggers.$inferSelect;

/** Slack channel ids look like C0123ABCD. */
const SLACK_CHANNEL_ID = /^[A-Z][A-Z0-9]{5,}$/;

/**
 * Trigger types whose config carries a shared secret the receiver checks:
 * the generic webhook (optional) and the self-secret event types, whose
 * senders can't sign (Pylon, Alertmanager / Grafana, Datadog, Jenkins).
 */
const SECRET_BEARING_TYPES: ReadonlySet<string> = new Set([
  "webhook",
  ...SELF_SECRET_TRIGGER_TYPES,
]);

const PYLON_EVENTS_MAX = 20;
const PYLON_EVENT_MAX_LEN = 100;

/** A non-empty string, else null. */
function nonEmpty(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/**
 * The shared rules of a typed event trigger: `events` ⊆ `kinds` (when
 * given), the identity field when a personal kind is wanted (or no kinds
 * are named, which means every kind), and string-array filters. Returns the
 * problem, or null.
 */
function validateEventConfig(
  type: string,
  config: Record<string, unknown> | undefined,
  rules: {
    kinds: readonly string[];
    personalKinds?: readonly string[];
    identity?: { key: string; hint: string };
    lists?: string[];
  },
): string | null {
  if (config?.events !== undefined) {
    if (!Array.isArray(config.events)) return `${type}.events must be an array`;
    const bad = config.events.find((e) => !rules.kinds.includes(e as string));
    if (bad !== undefined) return `Unknown ${type} event kind: ${String(bad)}`;
  }
  if (rules.identity && rules.personalKinds) {
    const events = config?.events as string[] | undefined;
    const personal = events?.some((e) => rules.personalKinds!.includes(e));
    const identity = config?.[rules.identity.key];
    if ((personal || !events) && (typeof identity !== "string" || !identity.trim())) {
      return `${type} triggers need config.${rules.identity.key} (${rules.identity.hint}) for ${rules.personalKinds.join(" / ")} events`;
    }
  }
  for (const key of rules.lists ?? []) {
    if (config?.[key] !== undefined && !isStringArray(config[key])) {
      return `${type}.${key} must be an array of strings`;
    }
  }
  return null;
}

/**
 * What a trigger's config must carry for its type — the rules every create
 * and update route enforces, in one place. Returns the problem, or null.
 */
export function validateTriggerConfig(
  type: string,
  config: Record<string, unknown> | undefined,
): string | null {
  // A trigger (or ticket source) the deployment leaves out (OPTIO_TRIGGERS, OPTIO_TICKET_SOURCES).
  const unavailable =
    triggerRefusal(type) ??
    (type === "ticket" && typeof config?.source === "string"
      ? ticketSourceRefusal(config.source)
      : null);
  if (unavailable) return unavailable;
  if (config?.oncePerTicket !== undefined && typeof config.oncePerTicket !== "boolean") {
    return "oncePerTicket must be true or false";
  }
  if (type === "schedule" && typeof config?.cronExpression !== "string") {
    return "Schedule triggers require config.cronExpression";
  }
  if (type === "schedule") {
    if (config?.timezone !== undefined && typeof config.timezone !== "string")
      return "Schedule timezone must be an IANA timezone";
    try {
      computeNextFire(config!.cronExpression as string, config?.timezone);
    } catch {
      return "Invalid schedule cron expression or timezone";
    }
  }
  if (type === "webhook" && (typeof config?.path !== "string" || !config.path)) {
    return "Webhook triggers require config.path";
  }
  if (type === "ticket" && typeof config?.source !== "string") {
    return "Ticket triggers require config.source";
  }
  if (type === "github") {
    if (config?.events !== undefined) {
      if (!Array.isArray(config.events)) return "github.events must be an array";
      const bad = config.events.find((e) => !GITHUB_EVENT_KINDS.includes(e));
      if (bad) return `Unknown GitHub event kind: ${String(bad)}`;
    }
    const personal = (config?.events as string[] | undefined)?.some((e) =>
      (GITHUB_PERSONAL_EVENT_KINDS as readonly string[]).includes(e),
    );
    if (
      (personal || !config?.events) &&
      (typeof config?.login !== "string" || !config.login.trim())
    ) {
      return "GitHub triggers need config.login (a GitHub username) for review / mention / assign events";
    }
    if (
      config?.repos !== undefined &&
      (!Array.isArray(config.repos) || config.repos.some((r) => typeof r !== "string"))
    ) {
      return "github.repos must be an array of owner/name";
    }
    for (const key of ["branches", "workflows", "labels", "ignoreLogins", "severities"]) {
      if (config?.[key] !== undefined && !isStringArray(config[key])) {
        return `github.${key} must be an array of strings`;
      }
    }
    if (
      config?.postedBy !== undefined &&
      !(GITHUB_POSTED_BY as readonly unknown[]).includes(config.postedBy)
    ) {
      return `github.postedBy must be one of ${GITHUB_POSTED_BY.join(", ")}`;
    }
    if (config?.authorOnly !== undefined && typeof config.authorOnly !== "boolean") {
      return "github.authorOnly must be true or false";
    }
    if (config?.reviewStates !== undefined) {
      if (!isStringArray(config.reviewStates)) return "github.reviewStates must be an array";
      const bad = config.reviewStates.find(
        (s) => !(GITHUB_REVIEW_STATES as readonly string[]).includes(s),
      );
      if (bad !== undefined) return `Unknown GitHub review state: ${bad}`;
    }
    if (config?.bodyMatches !== undefined) {
      if (typeof config.bodyMatches !== "string") return "github.bodyMatches must be a string";
      if (config.bodyMatches.length > BODY_PATTERN_MAX) {
        return `github.bodyMatches must be at most ${BODY_PATTERN_MAX} characters`;
      }
      const parsed = parseBodyPattern(config.bodyMatches);
      if ("error" in parsed) return `github.bodyMatches is not a valid regex: ${parsed.error}`;
    }
  }
  if (type === "gitlab") {
    const problem = validateEventConfig(type, config, {
      kinds: GITLAB_EVENT_KINDS,
      personalKinds: GITLAB_PERSONAL_EVENT_KINDS,
      identity: { key: "username", hint: "a GitLab username" },
      lists: ["projects", "branches", "labels"],
    });
    if (problem) return problem;
  }
  if (type === "jira") {
    const problem = validateEventConfig(type, config, {
      kinds: JIRA_EVENT_KINDS,
      personalKinds: JIRA_PERSONAL_EVENT_KINDS,
      identity: { key: "user", hint: "a Jira account id, display name, or email" },
      lists: ["projects", "labels", "issueTypes", "statuses"],
    });
    if (problem) return problem;
  }
  if (type === "sentry") {
    const problem = validateEventConfig(type, config, {
      kinds: SENTRY_EVENT_KINDS,
      lists: ["projects", "environments", "levels"],
    });
    if (problem) return problem;
    const badLevel = (config?.levels as string[] | undefined)?.find(
      (l) => !(SENTRY_LEVELS as readonly string[]).includes(l),
    );
    if (badLevel !== undefined) return `Unknown Sentry level: ${badLevel}`;
  }
  if (type === "alertmanager") {
    const problem = validateEventConfig(type, config, {
      kinds: ALERTMANAGER_EVENT_KINDS,
      lists: ["alertnames", "severities", "receivers"],
    });
    if (problem) return problem;
  }
  if (type === "datadog") {
    const problem = validateEventConfig(type, config, {
      kinds: DATADOG_EVENT_KINDS,
      lists: ["priorities", "tags", "monitors"],
    });
    if (problem) return problem;
    const badPriority = (config?.priorities as string[] | undefined)?.find(
      (p) => !(DATADOG_PRIORITIES as readonly string[]).includes(p.toUpperCase()),
    );
    if (badPriority !== undefined) return `datadog.priorities: ${badPriority} isn't P1–P5`;
  }
  if (type === "jenkins") {
    const problem = validateEventConfig(type, config, {
      kinds: JENKINS_EVENT_KINDS,
      lists: ["jobs", "branches"],
    });
    if (problem) return problem;
  }
  if (SECRET_BEARING_TYPES.has(type) && config?.secret !== undefined) {
    if (typeof config.secret !== "string") return `${type}.secret must be a string`;
  }
  if (type === "slack") {
    if (typeof config?.channelId !== "string" || !SLACK_CHANNEL_ID.test(config.channelId)) {
      return "Slack triggers require config.channelId (e.g. C0123ABCD)";
    }
    if (
      config.postedBy !== undefined &&
      !(SLACK_POSTED_BY as readonly unknown[]).includes(config.postedBy)
    ) {
      return "slack.postedBy must be people, bots or anyone";
    }
    if (config.bot !== undefined && (typeof config.bot !== "string" || config.bot.length > 100)) {
      return "slack.bot must be a bot's name or id";
    }
  }
  if (type === "linear") {
    if (config?.events !== undefined) {
      if (!Array.isArray(config.events)) return "linear.events must be an array";
      const bad = config.events.find((e) => !LINEAR_EVENT_KINDS.includes(e));
      if (bad) return `Unknown Linear event kind: ${String(bad)}`;
    }
    const personal = (config?.events as string[] | undefined)?.some((e) =>
      (LINEAR_PERSONAL_EVENT_KINDS as readonly string[]).includes(e),
    );
    if (
      (personal || !config?.events) &&
      (typeof config?.user !== "string" || !config.user.trim())
    ) {
      return "Linear triggers need config.user (a Linear name, handle, or user id) for assign / mention events";
    }
    if (config?.othersOnly !== undefined && typeof config.othersOnly !== "boolean") {
      return "linear.othersOnly must be true or false";
    }
    if (config?.othersOnly === true && (typeof config.user !== "string" || !config.user.trim())) {
      return "Linear triggers need config.user (whose tickets to skip) with othersOnly";
    }
  }
  if (type === "pylon") {
    if (config?.events !== undefined) {
      if (!isStringArray(config.events)) return "pylon.events must be an array of event kinds";
      if (config.events.length > PYLON_EVENTS_MAX) {
        return `pylon.events takes at most ${PYLON_EVENTS_MAX} kinds`;
      }
      const bad = config.events.find((e) => !e.trim() || e.length > PYLON_EVENT_MAX_LEN);
      if (bad !== undefined) {
        return `pylon.events: each kind is 1–${PYLON_EVENT_MAX_LEN} characters`;
      }
    }
  }
  if (type === "pagerduty") {
    if (config?.events !== undefined) {
      if (!Array.isArray(config.events)) return "pagerduty.events must be an array";
      const bad = config.events.find(
        (e) => !(PAGERDUTY_EVENT_KINDS as readonly unknown[]).includes(e),
      );
      if (bad !== undefined) return `Unknown PagerDuty event type: ${String(bad)}`;
    }
    if (config?.services !== undefined && !isStringArray(config.services)) {
      return "pagerduty.services must be an array of service ids or names";
    }
    if (
      config?.urgency !== undefined &&
      !(PAGERDUTY_URGENCIES as readonly unknown[]).includes(config.urgency)
    ) {
      return "pagerduty.urgency must be high or low";
    }
  }
  return null;
}

/**
 * A trigger as the API shows it: the shared secret a `webhook` / `pylon` /
 * `alertmanager` / `datadog` / `jenkins` config holds is replaced by `hasSecret: true`.
 * The one exception is a create's 201, which returns the generated secret
 * once — the routes send the raw row there and this everywhere else.
 */
export function publicTrigger<T extends { type: string; config: unknown }>(row: T): T {
  if (!SECRET_BEARING_TYPES.has(row.type)) return row;
  const config = (row.config ?? {}) as Record<string, unknown>;
  if (!Object.hasOwn(config, "secret")) return row;
  const { secret: _secret, ...rest } = config;
  return { ...row, config: config.secret ? { ...rest, hasSecret: true } : rest };
}

/** `publicTrigger` over a list. */
export function publicTriggers<T extends { type: string; config: unknown }>(rows: T[]): T[] {
  return rows.map(publicTrigger);
}

/** The secret a new self-secret trigger (Pylon, Alertmanager, Datadog, Jenkins) gets when the caller sets none. */
function generateTriggerSecret(): string {
  return randomBytes(24).toString("base64url");
}

export async function listTriggers(
  targetType: TriggerTargetType,
  targetId: string,
  tx: Db = db,
): Promise<TriggerRow[]> {
  return tx
    .select()
    .from(workflowTriggers)
    .where(
      and(eq(workflowTriggers.targetType, targetType), eq(workflowTriggers.targetId, targetId)),
    )
    .orderBy(desc(workflowTriggers.createdAt));
}

export async function getTrigger(id: string): Promise<TriggerRow | null> {
  const [row] = await db.select().from(workflowTriggers).where(eq(workflowTriggers.id, id));
  return row ?? null;
}

/** The trigger, only if it belongs to this target (a route's `:id/triggers/:triggerId`). */
export async function getTriggerFor(
  targetType: TriggerTargetType,
  targetId: string,
  id: string,
): Promise<TriggerRow | null> {
  const row = await getTrigger(id);
  return row && row.targetType === targetType && row.targetId === targetId ? row : null;
}

/** Read one trigger and its signing key together. Keep plaintext out of
 * the trigger passed on to delivery and dispatch. */
export async function getWebhookTriggerByPath(
  path: string,
): Promise<{ trigger: TriggerRow; signingKey: string | null } | null> {
  const [match] = await db
    .select({ trigger: workflowTriggers, key: triggerSigningKeys })
    .from(workflowTriggers)
    .leftJoin(triggerSigningKeys, eq(triggerSigningKeys.triggerId, workflowTriggers.id))
    .where(
      and(eq(workflowTriggers.type, "webhook"), sql`${workflowTriggers.config}->>'path' = ${path}`),
    )
    .limit(1);
  if (!match) return null;
  const { trigger, key } = match;
  if (!key) {
    if (trigger.config?.secret) throw new Error("Missing trigger signing key");
    return { trigger, signingKey: null };
  }
  return { trigger, signingKey: openTriggerSigningKey(trigger.id, key) };
}

async function assertWebhookPathFree(path: string, exceptId?: string, tx: Db = db): Promise<void> {
  const rows = await tx.select().from(workflowTriggers).where(eq(workflowTriggers.type, "webhook"));
  const clash = rows.find((t) => t.id !== exceptId && t.config?.path === path);
  if (clash) throw new Error("duplicate_webhook_path");
}

export interface CreateTriggerInput {
  targetType: TriggerTargetType;
  targetId: string;
  type: TriggerType | string;
  config?: Record<string, unknown> | null;
  paramMapping?: Record<string, unknown> | null;
  enabled?: boolean;
}

/**
 * Attach a trigger. Throws `unsupported_type` when the target can't take the
 * type and `duplicate_webhook_path` when the path is in use — the routes map
 * both to a 4xx. A schedule gets its first `next_fire_at` here so the poller
 * picks it up.
 */
export async function createTrigger(input: CreateTriggerInput, tx: Db = db): Promise<TriggerRow> {
  const allowed = TRIGGER_TYPES_FOR_TARGET[input.targetType] as readonly string[];
  if (!allowed.includes(input.type)) throw new Error("unsupported_type");
  const signingKey = input.type === "webhook" ? nonEmpty(input.config?.secret) : null;
  if (signingKey && tx === db) return db.transaction((t) => createTrigger(input, t));
  const config = { ...(input.config ?? {}) };
  if (signingKey) config.secret = { sealed: true };
  if (input.type === "webhook" && typeof config.path === "string") {
    await assertWebhookPathFree(config.path, undefined, tx);
  }
  // Pylon, Alertmanager, Datadog and Jenkins can't sign their deliveries, so every
  // such trigger has a secret: the caller's, or one minted here (returned
  // once by the create route).
  const token = isSelfSecretTriggerType(input.type)
    ? (nonEmpty(config.secret) ?? generateTriggerSecret())
    : null;
  if (token) config.secret = await triggerSecretDigest(token);
  // `hasSecret` is a read-side marker, never stored.
  delete config.hasSecret;
  const enabled = input.enabled ?? true;
  const nextFireAt =
    input.type === "schedule" && enabled && typeof config.cronExpression === "string"
      ? computeNextFire(config.cronExpression, config.timezone as string | undefined)
      : null;
  const [row] = await tx
    .insert(workflowTriggers)
    .values({
      // Legacy FK for workflow_runs.trigger_id joins: mirrors target_id for Jobs.
      workflowId: input.targetType === "job" ? input.targetId : null,
      targetType: input.targetType,
      targetId: input.targetId,
      type: input.type,
      config,
      paramMapping: input.paramMapping ?? null,
      enabled,
      nextFireAt,
    })
    .returning();
  if (signingKey) await storeTriggerSigningKey(tx, row.id, signingKey);
  // Only the create response carries the usable secret.
  const secret = token ?? signingKey;
  return secret ? { ...row, config: { ...config, secret } } : row;
}

export interface UpdateTriggerInput {
  config?: Record<string, unknown> | null;
  paramMapping?: Record<string, unknown> | null;
  enabled?: boolean;
}

/**
 * Patch a trigger. A schedule's `next_fire_at` follows the change: a new
 * cron reschedules, re-enabling reschedules, disabling clears it. A
 * `webhook` / `pylon` trigger keeps its stored secret unless the new config
 * carries a non-empty one — reads never show the secret, so a client saving
 * what it read must not wipe it.
 */
export async function updateTrigger(
  id: string,
  input: UpdateTriggerInput,
  tx: Db = db,
): Promise<TriggerRow | null> {
  // Lock through the config write so an edit cannot undo a concurrent rotation.
  if (tx === db) return db.transaction((t) => updateTrigger(id, input, t));
  const [existing] = await tx
    .select()
    .from(workflowTriggers)
    .where(eq(workflowTriggers.id, id))
    .for("update");
  if (!existing) return null;
  if (existing.type === "webhook" && input.config && typeof input.config.path === "string") {
    await assertWebhookPathFree(input.config.path, id, tx);
  }
  const updates: Partial<typeof workflowTriggers.$inferInsert> = { updatedAt: new Date() };
  if (input.config !== undefined) {
    const config = input.config ? { ...input.config } : {};
    delete config.hasSecret;
    if (SECRET_BEARING_TYPES.has(existing.type)) {
      const replacement = nonEmpty(config.secret);
      if (replacement) {
        if (existing.type === "webhook") {
          await storeTriggerSigningKey(tx, id, replacement);
          config.secret = { sealed: true };
        } else {
          config.secret = await triggerSecretDigest(replacement);
        }
      } else {
        delete config.secret;
        if (existing.config?.secret) config.secret = existing.config.secret;
      }
    }
    updates.config = config;
  }
  if (input.paramMapping !== undefined) updates.paramMapping = input.paramMapping;
  if (input.enabled !== undefined) updates.enabled = input.enabled;
  if (existing.type === "schedule") {
    const config =
      updates.config !== undefined
        ? (updates.config as Record<string, unknown>)
        : (existing.config as Record<string, unknown>);
    const enabled = input.enabled ?? existing.enabled;
    const cron = config?.cronExpression;
    updates.nextFireAt =
      enabled && typeof cron === "string"
        ? computeNextFire(cron, config?.timezone as string | undefined)
        : null;
  }
  const [row] = await tx
    .update(workflowTriggers)
    .set(updates)
    .where(eq(workflowTriggers.id, id))
    .returning();
  return row ?? null;
}

export async function deleteTrigger(id: string, tx: Db = db): Promise<boolean> {
  const deleted = await tx.delete(workflowTriggers).where(eq(workflowTriggers.id, id)).returning();
  return deleted.length > 0;
}

/** Every enabled trigger of one type, across targets — what a firing fans out over. */
export async function listEnabledTriggersOfType(type: TriggerType): Promise<TriggerRow[]> {
  return db
    .select()
    .from(workflowTriggers)
    .where(and(eq(workflowTriggers.type, type), eq(workflowTriggers.enabled, true)));
}

/** Enabled schedule triggers whose `next_fire_at` has passed, whatever they target. */
export async function listDueScheduleTriggers(): Promise<TriggerRow[]> {
  return db
    .select()
    .from(workflowTriggers)
    .where(
      and(
        eq(workflowTriggers.type, "schedule"),
        eq(workflowTriggers.enabled, true),
        lte(workflowTriggers.nextFireAt, new Date()),
      ),
    );
}

/** Move a schedule past this tick so the next poll doesn't fire it again. */
export async function advanceSchedule(id: string, cronExpression: string): Promise<void> {
  const now = new Date();
  await db
    .update(workflowTriggers)
    .set({ lastFiredAt: now, nextFireAt: computeNextFire(cronExpression), updatedAt: now })
    .where(eq(workflowTriggers.id, id));
}

/**
 * Moves a schedule past the tick a sweep saw — only if nobody moved it
 * first. The sweep fires the trigger iff this returns true, so overlapping
 * sweeps (two API instances) fire each tick once. A trigger whose
 * `next_fire_at` is null is never due, so `seen` is always a date here.
 */
export async function advanceScheduleCas(
  id: string,
  cronExpression: string,
  seen: Date | null,
  tx: Db = db,
  timezone?: string,
): Promise<boolean> {
  if (!seen) return false;
  const now = new Date();
  const rows = await tx
    .update(workflowTriggers)
    .set({ nextFireAt: computeNextFire(cronExpression, timezone), updatedAt: now })
    .where(
      and(
        eq(workflowTriggers.id, id),
        eq(workflowTriggers.enabled, true),
        updatedAtMatches(workflowTriggers.nextFireAt, seen),
      ),
    )
    .returning({ id: workflowTriggers.id });
  return rows.length > 0;
}

export async function markTriggerFired(id: string): Promise<void> {
  await db
    .update(workflowTriggers)
    .set({ lastFiredAt: new Date() })
    .where(eq(workflowTriggers.id, id));
}

// ── Ticket triggers ─────────────────────────────────────────────────────────

export interface TicketFiring {
  source: string;
  externalId: string;
  title: string;
  body?: string;
  labels?: string[];
  url?: string;
}

/** The params a ticket trigger hands its target, whatever the target. */
export function ticketTriggerParams(ticket: TicketFiring): Record<string, string> {
  return {
    ticketSource: ticket.source,
    ticketExternalId: ticket.externalId,
    ticketTitle: ticket.title,
    ticketBody: ticket.body ?? "",
    ticketUrl: ticket.url ?? "",
    ticketLabels: (ticket.labels ?? []).join(","),
  };
}

/** True when a ticket trigger's config (`source`, any-match `labels`) matches the ticket. */
export function ticketTriggerMatches(
  config: Record<string, unknown>,
  ticket: { source: string; labels?: string[] },
): boolean {
  if (config.source && config.source !== ticket.source) return false;
  const required = Array.isArray(config.labels) ? (config.labels as string[]) : null;
  if (required && required.length > 0 && !required.some((l) => ticket.labels?.includes(l))) {
    return false;
  }
  return true;
}
