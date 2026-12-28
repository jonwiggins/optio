/**
 * Trigger dispatch — one path from "a trigger fired" to "its target started
 * something", whatever the trigger type (schedule, webhook, ticket, GitHub /
 * GitLab / Slack / Linear / Jira / Pylon / PagerDuty / Sentry / Alertmanager /
 * Datadog / Jenkins event) and whatever it targets:
 *
 *   job              → a Job run
 *   task_config      → a task (the full Repo Task pipeline)
 *   local_blueprint  → a terminal on the owner's machine
 *   persistent_agent → a message in the agent's inbox (the reconciler starts a turn)
 *   pr_review        → a re-review
 *
 * The schedule poller, the webhook ingress, the ticket sweep, and the event
 * ingress all call `fireTrigger`; they only differ in how they find the
 * trigger and what they hand it. The ticket and event fan-outs live here too.
 */
import type { TriggerType } from "@optio/shared";
import { logger } from "../logger.js";
import * as workflowService from "./workflow-service.js";
import * as taskConfigService from "./task-config-service.js";
import { definitionKindOf, getDefinition, type WorkDefinition } from "./work-definition-service.js";
import { oncePerTicket, triggerTicketKey, UnfinishedTicketRunError } from "./ticket-run-dedup.js";
import {
  listEnabledTriggersOfType,
  markTriggerFired,
  ticketTriggerMatches,
  ticketTriggerParams,
  type TicketFiring,
  type TriggerRow,
} from "./trigger-service.js";

/** What a firing carries into the target. */
export interface TriggerFiring {
  /** The trigger type that fired — a persistent agent's wake source, a terminal's spawn reason. */
  source: Exclude<TriggerType, "manual">;
  /** `{{param}}`s for the prompt / command template. */
  params?: Record<string, unknown>;
  /** The ticket / PR / issue the firing is about, so the run links back to it. */
  ticket?: { source: string; externalId: string; url?: string };
  /** Repo the event was about — a Local automation with no pinned dir resolves its checkout from it. */
  repoUrlHint?: string;
  /** Title for the spawned run / terminal (defaults to the definition's name). */
  title?: string;
  /** Message body for a persistent agent (it reads an inbox, not params). */
  message?: string;
}

export type TriggerFireResult =
  | { kind: "workflow_run"; id: string }
  | { kind: "task"; id: string }
  | { kind: "local_terminal"; id: string }
  | { kind: "persistent_agent"; id: string }
  | { kind: "pr_review_run"; id: string };

/**
 * Start what the trigger's target starts. Returns null when the target is
 * gone or disabled (logged, not an error); throws when the spawn itself
 * fails, so a caller that answers an HTTP request can say why. On success
 * the trigger's `last_fired_at` is stamped.
 */
export async function fireTrigger(
  trigger: Pick<TriggerRow, "id" | "targetType" | "targetId">,
  firing: TriggerFiring,
  runId?: string,
): Promise<TriggerFireResult | null> {
  const result = await dispatch(trigger, firing, runId);
  if (result) {
    await markTriggerFired(trigger.id).catch(() => {});
    logger.info(
      { triggerId: trigger.id, targetType: trigger.targetType, source: firing.source, ...result },
      "Trigger fired",
    );
  }
  return result;
}

async function dispatch(
  trigger: Pick<TriggerRow, "id" | "targetType" | "targetId">,
  firing: TriggerFiring,
  runId?: string,
): Promise<TriggerFireResult | null> {
  const skip = (what: string) => {
    logger.warn(
      { triggerId: trigger.id, targetType: trigger.targetType, targetId: trigger.targetId },
      `Trigger target ${what}, skipping`,
    );
    return null;
  };

  const kind = definitionKindOf(trigger.targetType);
  if (kind) {
    const definition = await getDefinition(trigger.targetId, kind);
    if (!definition) return skip("missing");
    if (!definition.enabled) return skip("disabled");
    return startDefinition(definition, trigger.id, firing, runId);
  }

  switch (trigger.targetType) {
    case "persistent_agent": {
      const { getPersistentAgentUnscoped, wakeAgent, buildSenderId } =
        await import("./persistent-agent-service.js");
      const agent = await getPersistentAgentUnscoped(trigger.targetId);
      if (!agent) return skip("missing");
      if (!agent.enabled) return skip("disabled");
      const label = firing.ticket ? `${firing.source}:${firing.ticket.source}` : firing.source;
      await wakeAgent({
        messageId: runId,
        agentId: agent.id,
        source: firing.source,
        body: firing.message ?? defaultAgentMessage(trigger.id, firing),
        senderType: "system",
        senderId: buildSenderId({ type: "system", label }),
        senderName: firing.title ?? SOURCE_SENDER[firing.source],
        structuredPayload: firing.params,
      });
      return { kind: "persistent_agent", id: agent.id };
    }

    case "pr_review": {
      const { reReview } = await import("./pr-review-service.js");
      const { isAPersons } = await import("./agent-teams.js");
      const theirs = await isAPersons(trigger.targetId);
      const result = await reReview(trigger.targetId, undefined, runId, theirs);
      return { kind: "pr_review_run", id: result.run.id };
    }

    default:
      return skip(`type "${trigger.targetType}" unknown`);
  }
}

/** Start what a work definition starts: a Job run, a repo task, or a terminal on a machine. */
async function startDefinition(
  definition: WorkDefinition,
  triggerId: string,
  firing: TriggerFiring,
  runId?: string,
): Promise<TriggerFireResult> {
  switch (definition.kind) {
    case "standalone": {
      const run = await workflowService.createWorkflowRun(definition.id, {
        ...(runId ? { id: runId } : {}),
        triggerId,
        params: firing.params,
      });
      return { kind: "workflow_run", id: run.id };
    }
    case "repo-blueprint": {
      const triggerTicket =
        firing.ticket && (await oncePerTicket(triggerId)) ? triggerTicketKey(firing.ticket) : null;
      const task = await taskConfigService.instantiateTask(definition.id, {
        ...(runId ? { id: runId } : {}),
        triggerId,
        triggerTicket,
        params: firing.params,
        // A ticket link closes the issue when the task completes — right for
        // a ticket trigger, wrong for a PR / issue *event* the task only
        // reacts to (its fields still reach the prompt as params).
        ticket: firing.source === "ticket" ? firing.ticket : undefined,
      });
      return { kind: "task", id: task.id };
    }
    case "local-blueprint": {
      const { spawnFromBlueprint, toLocalBlueprint } = await import("./local-blueprint-service.js");
      const terminal = await spawnFromBlueprint(toLocalBlueprint(definition), {
        id: runId,
        triggerId,
        spawnedBy: firing.source === "ticket" ? "ticket" : "trigger",
        params: firing.params,
        ticket: firing.ticket,
        repoUrlHint: firing.repoUrlHint,
        title: firing.title,
      });
      return { kind: "local_terminal", id: terminal.id };
    }
  }
}

const SOURCE_SENDER: Record<TriggerFiring["source"], string> = {
  schedule: "Scheduler",
  webhook: "Webhook",
  ticket: "Ticket",
  github: "GitHub",
  gitlab: "GitLab",
  slack: "Slack",
  linear: "Linear",
  jira: "Jira",
  pylon: "Pylon",
  pagerduty: "PagerDuty",
  sentry: "Sentry",
  alertmanager: "Alertmanager",
  datadog: "Datadog",
  jenkins: "Jenkins",
};

function defaultAgentMessage(triggerId: string, firing: TriggerFiring): string {
  const head =
    firing.source === "schedule"
      ? `Scheduled tick (trigger ${triggerId}).`
      : `${SOURCE_SENDER[firing.source]} trigger ${triggerId} fired.`;
  return firing.params && Object.keys(firing.params).length > 0
    ? `${head} Payload:\n${JSON.stringify(firing.params, null, 2)}`
    : head;
}

// ── Ticket fan-out ──────────────────────────────────────────────────────────

export type TicketFireResult = TriggerFireResult & { triggerId: string };

/**
 * Fire every enabled `ticket` trigger whose filters (`source`, any-match
 * `labels`) match the ticket, whatever it targets. Failures are per-trigger:
 * logged, and the sweep goes on.
 *
 * A ticket provider with a workspace passes it as `workspaceId` (the same
 * one the sweep creates the ticket's task in): the ticket never reaches —
 * and never hands its title and body to — work in another workspace,
 * whichever workspaces registered its repo. A deployment-wide provider (no
 * workspace of its own, see `TicketRoute`) passes `repoUrl` instead and the
 * fan-out is scoped as it was before #867, to the workspace of a repo row
 * with that URL. Work with no workspace at all (rows from before workspaces,
 * or a deployment running with sign-in off) belongs to no other tenant and
 * fires either way.
 */
export async function fireTicketTriggers(
  ticket: TicketFiring,
  opts: { workspaceId?: string; repoUrl?: string } = {},
): Promise<TicketFireResult[]> {
  const candidates = await listEnabledTriggersOfType("ticket");
  const results: TicketFireResult[] = [];
  if (candidates.length === 0) return results;
  let providerWorkspace: string | null | undefined = opts.workspaceId;
  if (!providerWorkspace && opts.repoUrl) {
    const { workspaceOfRepo } = await import("./event-trigger-service.js");
    providerWorkspace = await workspaceOfRepo(opts.repoUrl);
  }
  for (const trigger of candidates) {
    if (!ticketTriggerMatches(trigger.config ?? {}, ticket)) continue;
    try {
      const { fireTriggerDurably, deliveryTargetScope } = await import("./trigger-delivery.js");
      if (providerWorkspace) {
        const scope = await deliveryTargetScope(trigger.targetId);
        if (scope?.workspace_id && scope.workspace_id !== providerWorkspace) {
          logger.info(
            { triggerId: trigger.id, targetType: trigger.targetType },
            "Ticket trigger skipped: the ticket belongs to another workspace",
          );
          continue;
        }
      }
      const fired = await fireTriggerDurably(
        trigger,
        {
          source: "ticket",
          params: ticketTriggerParams(ticket),
          ticket: { source: ticket.source, externalId: ticket.externalId, url: ticket.url },
          title: `${ticket.externalId} ${ticket.title}`,
          message: [
            `Ticket ${ticket.externalId} (${ticket.source}): ${ticket.title}`,
            ticket.url ?? null,
            ticket.body ? `\n${ticket.body}` : null,
          ]
            .filter(Boolean)
            .join("\n"),
        },
        `ticket:${trigger.id}:${ticket.source}:${ticket.externalId}`,
      );
      if (fired) results.push({ ...fired, triggerId: trigger.id });
    } catch (err) {
      if (err instanceof UnfinishedTicketRunError) {
        logger.info(
          { triggerId: trigger.id, ticket: err.triggerTicket, taskId: err.taskId },
          "Ticket trigger skipped: an unfinished run already handles the ticket",
        );
        continue;
      }
      logger.error(
        { err, triggerId: trigger.id, targetType: trigger.targetType, ticket: ticket.externalId },
        "Failed to fire ticket trigger",
      );
    }
  }
  return results;
}
