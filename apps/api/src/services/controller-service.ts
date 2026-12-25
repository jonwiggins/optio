/** The controller's deliberately small work surface. Every lookup has an
 * exact tenant predicate (including the null/local tenant) and an owner
 * check before it reaches an existing mutation or run service. No arbitrary
 * HTTP, SQL, secrets, shell access, or workspace switching is exposed.
 */
import { and, desc, eq, ilike, or, type Column } from "drizzle-orm";
import {
  kindOfSpec,
  normalizeRepoUrl,
  type TeamMemberLifetime,
  type TriggerTargetType,
  type WorkSpec,
} from "@optio/shared";
import { db } from "../db/client.js";
import {
  workRuns,
  workDefinitions,
  persistentAgents,
  persistentAgentTurns,
  prReviews,
  prReviewRuns,
  repos,
  interactiveSessions,
  localTerminals,
  localTerminalTranscripts,
} from "../db/schema.js";
import { visibleOwner } from "./ownership.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import * as workWrite from "./work-write-service.js";
import * as definitions from "./work-definition-service.js";
import * as pa from "./persistent-agent-service.js";
import * as triggers from "./trigger-service.js";
import { createWorkflowRun } from "./workflow-service.js";
import { instantiateTask } from "./task-config-service.js";
import { listLogs, type LogOwner } from "./run-log-service.js";
import { transcriptRowToEntry } from "./local-terminal-service.js";
import { actOn, callerOf, memberFor, startMembers, type ExistingWork } from "./agent-teams.js";
import { editAsPerson, runAsPerson } from "./agent-team-person.js";
import { mayChange } from "./agent-team-reach.js";
import { inheritLimits, requireNoBorrowedReach, type SavedWork } from "./agent-team-inheritance.js";

import {
  ControllerError,
  tenant,
  requireManage,
  requireVisible,
  requireReviewWorkspace,
} from "./controller-access.js";
export { ControllerError, requireManage } from "./controller-access.js";
export {
  controllerInbox,
  sendControllerMessage,
  listControllerAgents,
} from "./controller-collaboration.js";

export async function getControllerWork(p: ControllerPrincipal, id: string) {
  const [run] = await db.select().from(workRuns).where(eq(workRuns.id, id));
  if (run) {
    requireVisible(p, run);
    return { kind: "run" as const, data: run };
  }
  const definition = await definitions.getDefinition(id);
  if (definition) {
    requireVisible(p, definition);
    if (
      definition.kind === "local-blueprint" &&
      (!p.run?.sessionId || definition.ownerUserId !== p.actor.userId)
    )
      throw new ControllerError(404, "Work not found");
    return { kind: "definition" as const, data: definition };
  }
  const agent = await pa.getPersistentAgentUnscoped(id);
  if (agent) {
    requireVisible(p, agent);
    return { kind: "agent" as const, data: agent };
  }
  const [review] = await db.select().from(prReviews).where(eq(prReviews.id, id));
  if (review) {
    requireVisible(p, review);
    return { kind: "review" as const, data: review };
  }
  throw new ControllerError(404, "Work not found");
}

/** Explicit output fields keep pod internals and incidental metadata out of prompts. */
export function describeWork(work: Awaited<ReturnType<typeof getControllerWork>>, detail = true) {
  const r = work.data;
  const common = { id: r.id, kind: work.kind, createdAt: r.createdAt, updatedAt: r.updatedAt };
  switch (work.kind) {
    case "run": {
      const r = work.data;
      return {
        ...common,
        name: r.title,
        source: r.kind,
        state: r.state,
        workId: r.workId,
        runTarget: r.runTarget,
        localTerminalId: r.localTerminalId,
        href: r.kind === "repo" ? `/tasks/${r.id}` : `/jobs/${r.workId}/runs/${r.id}`,
        ownerUserId: r.ownerUserId,
        prUrl: r.prUrl,
        prState: r.prState,
        ...(detail
          ? {
              prompt: r.prompt,
              resultSummary: r.resultSummary,
              errorMessage: r.errorMessage,
              prChecksStatus: r.prChecksStatus,
              prReviewStatus: r.prReviewStatus,
              ...usage(r),
            }
          : {}),
      };
    }
    case "definition": {
      const r = work.data;
      return {
        ...common,
        name: r.name,
        source: r.kind,
        enabled: r.enabled,
        ownerUserId: r.ownerUserId,
        href:
          r.kind === "local-blueprint"
            ? `/local/automations/${r.id}`
            : r.kind === "standalone"
              ? `/jobs/${r.id}`
              : `/tasks/scheduled/${r.id}`,
        ...(detail
          ? {
              description: r.description,
              prompt: r.prompt,
              promptTemplateId: r.promptTemplateId,
              paramsSchema: r.paramsSchema,
              spawnMode: r.spawnMode,
              repoUrl: r.repoUrl,
              repoBranch: r.repoBranch,
              agentType: r.agentType,
              model: r.model,
              agentOptions: r.agentOptions,
              runTitle: r.runTitle,
              runTarget: r.runTarget,
              hostId: r.localHostId,
              dir: r.localDir,
              sessionMode: r.localSessionMode,
              maxRetries: r.maxRetries,
              priority: r.priority,
              autoResume: r.autoResume,
              autoMerge: r.autoMerge,
              podSecrets: r.podSecrets,
              settings: r.settings,
              controllerAccess: r.settings?.controllerAccess ?? "off",
            }
          : {}),
      };
    }
    case "agent": {
      const r = work.data;
      return {
        ...common,
        name: r.name,
        slug: r.slug,
        state: r.state,
        enabled: r.enabled,
        ownerUserId: r.ownerUserId,
        href: `/agents/${r.id}`,
        ...(detail
          ? {
              description: r.description,
              agentRuntime: r.agentRuntime,
              model: r.model,
              agentOptions: r.agentOptions,
              systemPrompt: r.systemPrompt,
              initialPrompt: r.initialPrompt,
              promptTemplateId: r.promptTemplateId,
              repoId: r.repoId,
              branch: r.branch,
              podLifecycle: r.podLifecycle,
              settings: r.settings,
              lastTurnAt: r.lastTurnAt,
              controllerAccess: r.settings?.controllerAccess ?? "off",
            }
          : {}),
      };
    }
    case "review": {
      const r = work.data;
      return {
        ...common,
        name: r.prUrl,
        state: r.state,
        prUrl: r.prUrl,
        href: `/reviews/${r.id}`,
        ...(detail
          ? {
              verdict: r.verdict,
              summary: r.summary,
              fileComments: r.fileComments,
              errorMessage: r.errorMessage,
            }
          : {}),
      };
    }
  }
}

function usage(r: {
  costUsd: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costBasis: string | null;
  modelUsed: string | null;
}) {
  return {
    costUsd: r.costUsd,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cacheReadTokens: r.cacheReadTokens,
    cacheWriteTokens: r.cacheWriteTokens,
    costBasis: r.costBasis,
    modelUsed: r.modelUsed,
  };
}

export async function listControllerWork(
  p: ControllerPrincipal,
  input: {
    kind?: "run" | "definition" | "agent" | "review";
    search?: string;
    limit: number;
    offset: number;
  },
) {
  const { kind, search, limit, offset } = input;
  const cap = offset + limit + 1;
  const ws = p.actor.workspaceId;
  const matches = (column: Column) => (search ? ilike(column, `%${search}%`) : undefined);
  const [runs, defs, agents, reviews] = await Promise.all([
    !kind || kind === "run"
      ? db
          .select()
          .from(workRuns)
          .where(
            and(
              tenant(workRuns.workspaceId, ws),
              visibleOwner(workRuns.ownerUserId, p.actor),
              matches(workRuns.title),
            ),
          )
          .orderBy(desc(workRuns.createdAt), desc(workRuns.id))
          .limit(cap)
      : [],
    !kind || kind === "definition"
      ? db
          .select()
          .from(workDefinitions)
          .where(
            and(
              tenant(workDefinitions.workspaceId, ws),
              visibleOwner(workDefinitions.ownerUserId, p.actor),
              or(
                eq(workDefinitions.kind, "standalone"),
                eq(workDefinitions.kind, "repo-blueprint"),
                p.run?.sessionId
                  ? and(
                      eq(workDefinitions.kind, "local-blueprint"),
                      tenant(workDefinitions.ownerUserId, p.actor.userId),
                    )
                  : undefined,
              ),
              matches(workDefinitions.name),
            ),
          )
          .orderBy(desc(workDefinitions.createdAt), desc(workDefinitions.id))
          .limit(cap)
      : [],
    !kind || kind === "agent"
      ? db
          .select()
          .from(persistentAgents)
          .where(
            and(
              tenant(persistentAgents.workspaceId, ws),
              visibleOwner(persistentAgents.ownerUserId, p.actor),
              matches(persistentAgents.name),
            ),
          )
          .orderBy(desc(persistentAgents.createdAt), desc(persistentAgents.id))
          .limit(cap)
      : [],
    !kind || kind === "review"
      ? db
          .select()
          .from(prReviews)
          .where(and(tenant(prReviews.workspaceId, ws), matches(prReviews.prUrl)))
          .orderBy(desc(prReviews.createdAt), desc(prReviews.id))
          .limit(cap)
      : [],
  ]);
  const rows = [
    ...runs.map((data) => describeWork({ kind: "run", data }, false)),
    ...defs.map((data) => describeWork({ kind: "definition", data }, false)),
    ...agents.map((data) => describeWork({ kind: "agent", data }, false)),
    ...reviews.map((data) => describeWork({ kind: "review", data }, false)),
  ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
  return {
    rows: rows.slice(offset, offset + limit),
    nextOffset: rows.length > offset + limit ? offset + limit : null,
  };
}

export async function listControllerRepos(p: ControllerPrincipal, limit: number, offset: number) {
  // A principal with no workspace (auth disabled: the Ask Optio session and
  // PAT clients carry none) sees every repo, the way `GET /api/repos` and
  // `getRepoByUrl` treat a missing workspace — a repo row always has one,
  // so the tenant filter would otherwise list nothing to create work in.
  const rows = await db
    .select({
      id: repos.id,
      name: repos.fullName,
      repoUrl: repos.repoUrl,
      defaultBranch: repos.defaultBranch,
    })
    .from(repos)
    .where(p.actor.workspaceId ? eq(repos.workspaceId, p.actor.workspaceId) : undefined)
    .orderBy(repos.fullName, repos.id)
    .limit(limit + 1)
    .offset(offset);
  return { repos: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

export async function checkControllerSpec(
  p: ControllerPrincipal,
  spec: WorkSpec,
  /** The work an edit saves over. */
  saved?: SavedWork,
) {
  requireManage(p);
  if (spec.settings?.motePost?.length)
    throw new ControllerError(403, "Choose MotePost access in the session form.");
  // Only a person, in the web form's dialog, confirms automatic merging: a
  // tool call never does (work-write-service then refuses mergeWhenReady
  // while the deployment's merge confirmation is on, unless the saved work
  // was confirmed before).
  const { autoMergeConfirmed: _confirmed, ...unconfirmed } = spec;
  spec = unconfirmed;
  if (!p.run?.sessionId && (spec.where.runTarget !== "cluster" || spec.then === "waits-for-me"))
    throw new ControllerError(
      400,
      "Controller tools create headless pod work and persistent agents; use the UI for interactive sessions and machines",
    );
  if (p.run) {
    // A private agent cannot hand its instructions/settings to org work,
    // and org work cannot acquire a person's identity. Controller access
    // defaults to off; a managing agent may explicitly delegate its access
    // to work within this same boundary.
    spec = {
      ...spec,
      owner: p.actor.userId ? "me" : "workspace",
    };
    spec = await inheritLimits(p, spec, saved);
  }
  return spec;
}

/** What an agent says about work it starts on its own (`optio_create_work`). */
export interface CreateOptions {
  keep?: boolean;
  expiresInHours?: number;
  /** The person approved this very spec on a card. */
  approved?: boolean;
}

/** How long the work an agent creates belongs to its team (agent-teams.ts). */
function lifetimeOf(p: ControllerPrincipal, spec: WorkSpec, keep?: boolean): TeamMemberLifetime {
  const triggered = spec.when.type !== "manual";
  if (p.run?.sessionId) {
    // In a conversation, the person asked for these to last.
    if (spec.then === "waits-for-messages") return keep ? "kept" : "persistent";
    return triggered || spec.then !== "exits" ? "kept" : "finite";
  }
  if (keep) throw new ControllerError(403, "Only the person's own conversation can keep work");
  if (spec.then === "waits-for-messages") return "persistent";
  return triggered ? "scheduled" : "finite";
}

/**
 * The person's own words started this turn, and they have switched approval
 * cards off: asking for it is their approval. Work that could start agents of
 * its own is always asked about instead (`always` in controller-mcp.ts).
 */
async function askedByPerson(p: ControllerPrincipal, spec?: WorkSpec): Promise<boolean> {
  return (
    spec?.settings?.controllerAccess !== "manage" &&
    !p.sessionPolicy?.confirmWrites &&
    !!(await callerOf(p))?.byPerson
  );
}

export async function createControllerWork(
  p: ControllerPrincipal,
  input: WorkSpec,
  opts: CreateOptions = {},
) {
  const spec = await checkControllerSpec(p, input);
  // A person's token: nobody's agent started this.
  if (!p.run) return workWrite.createWork(spec, p.actor);
  const lifetime = lifetimeOf(p, spec, opts.keep);
  const [started] = await startMembers(p, [
    {
      kind: kindOfSpec(spec),
      name: spec.name,
      goal: spec.what.prompt || spec.name,
      runtime: spec.who.runtime,
      lifetime,
      approved: lifetime === "kept" && (opts.approved || (await askedByPerson(p, spec))),
      expiresInHours: opts.expiresInHours,
      create: async (ids) => ({ result: await workWrite.createWork(spec, p.actor, ids) }),
    },
  ]);
  if (!started.ok) throw started.error;
  return started.result as Awaited<ReturnType<typeof workWrite.createWork>>;
}
export async function updateControllerWork(
  p: ControllerPrincipal,
  id: string,
  spec: WorkSpec,
  recordOwner?: (ownerId: string | null) => void,
  approved = false,
) {
  const work = await getControllerWork(p, id);
  await mayChange(p, work.data);
  if (work.kind !== "definition")
    throw new ControllerError(400, "Only recurring definitions can be edited with this tool");
  if (p.run && work.data.ownerUserId !== p.actor.userId)
    throw new ControllerError(403, "An agent may only edit definitions with its own owner");
  if (work.data.ownerUserId) recordOwner?.(work.data.ownerUserId);
  if (!p.run) {
    const checked = await checkControllerSpec(p, spec);
    return actOn(p, existing(work.data), { lasting: true }, () =>
      workWrite.updateWork(id, checked, p.actor),
    );
  }
  const { data } = work;
  // Saving over it: what the edit leaves out stays as it was saved.
  const agentOptions =
    spec.who.agentOptions ??
    (spec.who.runtime === data.agentType ? (data.agentOptions ?? undefined) : undefined);
  const saving: WorkSpec = {
    ...spec,
    // Merging is confirmed by a person in the web form's dialog alone.
    autoMergeConfirmed: undefined,
    who: { ...spec.who, agentOptions },
    // An edit can't ask for controller access: the saved grant is put back below.
    settings: { ...data.settings, ...spec.settings, controllerAccess: "off" },
  };
  await workWrite.checkSavedAutoMerge(saving, data, retargets(saving, data));
  const saved: SavedWork = {
    runtime: data.agentType,
    prompt: data.prompt,
    repoUrl: data.repoUrl,
    repoBranch: data.repoBranch,
    settings: data.settings,
    podSecrets: data.podSecrets,
    agentOptions: data.agentOptions,
  };
  const checked = await checkControllerSpec(p, saving, saved);
  checked.settings = {
    ...checked.settings,
    controllerAccess: data.settings?.controllerAccess ?? "off",
  };
  // What an agent made is within its reach already; what a person saved may not be.
  if (!approved && !(await callerOf(p))?.byPerson && !(await agentsOwn(id)))
    await requireNoBorrowedReach(p, checked, saved);
  return actOn(p, existing(data), { lasting: true, approved }, () =>
    workWrite.updateWork(id, checked, p.actor),
  );
}
/** Made by an agent, and no person has taken it over or approved it since. */
const agentsOwn = async (id: string) => {
  const m = await memberFor([id]);
  return !!m && !m.approvedAt && !m.prior;
};
const retargets = (spec: WorkSpec, saved: definitions.WorkDefinition) =>
  normalizeRepoUrl(spec.where.repoUrl ?? "") !== normalizeRepoUrl(saved.repoUrl ?? "") ||
  (!!spec.where.repoBranch && spec.where.repoBranch !== saved.repoBranch);

/** A definition as its team records it. */
const existing = (d: definitions.WorkDefinition): ExistingWork => ({
  id: d.id,
  kind: d.kind,
  name: d.name,
  goal: d.prompt || d.name,
  runtime: d.agentType,
});

export async function setControllerWorkEnabled(
  p: ControllerPrincipal,
  id: string,
  enabled: boolean,
  approved = false,
) {
  const work = await getControllerWork(p, id);
  await mayChange(p, work.data);
  if (work.kind !== "definition")
    throw new ControllerError(400, "Use this tool for recurring definitions");
  const { kind } = work.data;
  const save = () => definitions.updateDefinition(id, kind, { enabled });
  await (enabled
    ? actOn(p, existing(work.data), { lasting: true, approved }, save)
    : pausing(p, id, save));
  return { id, enabled };
}

/** Switching off or removing starts nothing. A conversation does it for its person, for good. */
export const pausing = <T>(p: ControllerPrincipal, id: string, make: () => Promise<T>) =>
  p.run && !p.run.sessionId ? make() : editAsPerson(id, false, make);

export async function runControllerWork(
  p: ControllerPrincipal,
  id: string,
  params?: Record<string, unknown>,
) {
  const work = await getControllerWork(p, id);
  await mayChange(p, work.data);
  if (work.kind !== "definition")
    throw new ControllerError(
      400,
      "Run a recurring definition; use send_message to wake a persistent agent",
    );
  if (!work.data.enabled)
    throw new ControllerError(409, "Work is disabled; enable it before running");
  if (!p.run) return runAsPerson([id], () => startRun(work.data, params));
  const [started] = await startMembers(p, [
    {
      kind: "run",
      name: work.data.name,
      goal: work.data.prompt,
      runtime: work.data.agentType,
      lifetime: "finite",
      // A run of the person's own work stays theirs when it leaves the team.
      approved: !!p.run.sessionId && !(await agentsOwn(id)),
      create: async ({ id: runId }) => ({ result: await startRun(work.data, params, runId) }),
    },
  ]);
  if (!started.ok) throw started.error;
  return started.result as Awaited<ReturnType<typeof startRun>>;
}

async function startRun(
  definition: definitions.WorkDefinition,
  params?: Record<string, unknown>,
  runId?: string,
) {
  const { id } = definition;
  if (definition.kind === "local-blueprint") {
    const { toLocalBlueprint, spawnFromBlueprint } = await import("./local-blueprint-service.js");
    const terminal = await spawnFromBlueprint(toLocalBlueprint(definition), { params, id: runId });
    return {
      workId: id,
      sessionId: terminal.id,
      state: terminal.state,
      href: `/work/${terminal.id}`,
    };
  }
  const run =
    definition.kind === "standalone"
      ? await createWorkflowRun(id, { params, id: runId })
      : await instantiateTask(id, { params, id: runId });
  return { workId: id, runId: run.id, state: run.state };
}

export async function triggerTarget(
  p: ControllerPrincipal,
  id: string,
  write: boolean,
): Promise<{ targetType: TriggerTargetType; targetId: string }> {
  const work = await getControllerWork(p, id);
  if (write) await mayChange(p, work.data);
  if (work.kind === "definition")
    return { targetType: definitions.TRIGGER_TARGET[work.data.kind], targetId: id };
  if (work.kind === "agent") return { targetType: "persistent_agent", targetId: id };
  if (work.kind === "review") {
    if (write) requireReviewWorkspace(p);
    return { targetType: "pr_review", targetId: id };
  }
  throw new ControllerError(400, "Schedules attach to recurring definitions or persistent agents");
}

/** Makes a change to a trigger that has the work run by itself, or run differently. */
export async function startingBy<T>(
  p: ControllerPrincipal,
  id: string,
  approved: boolean,
  make: () => Promise<T>,
): Promise<T> {
  const work = await getControllerWork(p, id);
  if (work.kind === "run") return make();
  if (work.kind !== "agent") {
    const it: ExistingWork =
      work.kind === "definition"
        ? existing(work.data)
        : {
            id,
            kind: "pr-review",
            name: `Reviews of ${work.data.repoOwner}/${work.data.repoName}#${work.data.prNumber}`,
            goal: `Review ${work.data.prUrl}`,
          };
    return actOn(p, it, { lasting: true, approved }, make);
  }
  if (!p.run) return editAsPerson(id, true, make);
  // Its turns are its own; another agent can write to it instead.
  if (!p.run.sessionId && p.run.agentId !== id && !(await memberFor([id])))
    throw new ControllerError(
      403,
      "Only a person changes when someone else's agent wakes. Send it a message instead.",
    );
  return make();
}
export async function listControllerTriggers(p: ControllerPrincipal, id: string) {
  const target = await triggerTarget(p, id, false);
  return { triggers: triggers.publicTriggers(await triggers.listTriggers(target.targetType, id)) };
}
export async function setControllerSchedule(
  p: ControllerPrincipal,
  input: { id: string; triggerId?: string; cron: string; timezone: string; enabled: boolean },
  approved = false,
) {
  const { id, triggerId, enabled } = input;
  const target = await triggerTarget(p, id, true);
  const config = { cronExpression: input.cron, timezone: input.timezone };
  const problem = triggers.validateTriggerConfig("schedule", config);
  if (problem) throw new ControllerError(400, problem);
  const found = triggerId ? await triggers.getTriggerFor(target.targetType, id, triggerId) : null;
  if (triggerId && found?.type !== "schedule") throw new ControllerError(404, "Schedule not found");
  const save = () =>
    found
      ? triggers.updateTrigger(found.id, { config, enabled })
      : triggers.createTrigger({ ...target, type: "schedule", config, enabled });
  const trigger = await (enabled ? startingBy(p, id, approved, save) : pausing(p, id, save));
  return { trigger: trigger && triggers.publicTrigger(trigger) };
}
export async function deleteControllerSchedule(
  p: ControllerPrincipal,
  id: string,
  triggerId: string,
) {
  const target = await triggerTarget(p, id, true);
  const existing = await triggers.getTriggerFor(target.targetType, id, triggerId);
  if (!existing || existing.type !== "schedule")
    throw new ControllerError(404, "Schedule not found");
  await removeTrigger(p, id, existing.id);
  return { deleted: true, triggerId };
}
/** A trigger that has to come back when this agent's part ends can only be switched off. */
export async function removeTrigger(p: ControllerPrincipal, id: string, triggerId: string) {
  if (
    p.run &&
    !p.run.sessionId &&
    (await memberFor([id]))?.prior?.triggers.some((t) => t.id === triggerId)
  )
    throw new ControllerError(
      409,
      "A person set this up, and it comes back when your part here ends. Switch it off instead of deleting it.",
    );
  await pausing(p, id, () => triggers.deleteTrigger(triggerId));
}

export async function listControllerRuns(
  p: ControllerPrincipal,
  id: string,
  limit: number,
  offset: number,
) {
  const work = await getControllerWork(p, id);
  let rows: unknown[];
  if (work.kind === "definition" && work.data.kind === "local-blueprint") {
    const terminals = await db
      .select()
      .from(localTerminals)
      .where(
        and(
          eq(localTerminals.blueprintId, id),
          tenant(localTerminals.workspaceId, p.actor.workspaceId),
          tenant(localTerminals.userId, p.actor.userId),
        ),
      )
      .orderBy(desc(localTerminals.createdAt), desc(localTerminals.id))
      .limit(limit + 1)
      .offset(offset);
    rows = terminals.map((t) => ({
      id: t.id,
      kind: "session",
      state: t.state,
      title: t.title,
      createdAt: t.createdAt,
      endedAt: t.endedAt,
      errorMessage: t.errorMessage,
      href: `/work/${t.id}`,
      historyTool: "optio_get_session_history",
    }));
  } else if (work.kind === "definition") {
    rows = await db
      .select()
      .from(workRuns)
      .where(
        and(
          eq(workRuns.workId, id),
          tenant(workRuns.workspaceId, p.actor.workspaceId),
          visibleOwner(workRuns.ownerUserId, p.actor),
        ),
      )
      .orderBy(desc(workRuns.createdAt), desc(workRuns.id))
      .limit(limit + 1)
      .offset(offset);
    rows = (rows as Array<typeof workRuns.$inferSelect>).map((data) =>
      describeWork({ kind: "run", data }),
    );
  } else if (work.kind === "agent") {
    rows = (
      await db
        .select()
        .from(persistentAgentTurns)
        .where(eq(persistentAgentTurns.agentId, id))
        .orderBy(desc(persistentAgentTurns.turnNumber))
        .limit(limit + 1)
        .offset(offset)
    ).map((r) => ({
      id: r.id,
      agentId: id,
      turnNumber: r.turnNumber,
      state: r.haltReason ?? "running",
      summary: r.summary,
      errorMessage: r.errorMessage,
      createdAt: r.createdAt,
      finishedAt: r.finishedAt,
      ...usage(r),
    }));
  } else if (work.kind === "review") {
    rows = (
      await db
        .select()
        .from(prReviewRuns)
        .where(eq(prReviewRuns.prReviewId, id))
        .orderBy(desc(prReviewRuns.createdAt), desc(prReviewRuns.id))
        .limit(limit + 1)
        .offset(offset)
    ).map((r) => ({
      id: r.id,
      reviewId: id,
      state: r.state,
      resultSummary: r.resultSummary,
      errorMessage: r.errorMessage,
      createdAt: r.createdAt,
      completedAt: r.completedAt,
      ...usage(r),
    }));
  } else rows = offset === 0 ? [describeWork(work)] : [];
  return { runs: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

export async function controllerLogs(
  p: ControllerPrincipal,
  id: string,
  opts: {
    limit: number;
    offset: number;
    search?: string;
    logType?: string;
    source?: "auto" | "execution" | "conversation";
  },
) {
  let owner: LogOwner;
  const turn = await pa.getPersistentAgentTurn(id);
  if (turn) {
    await getControllerWork(p, turn.agentId);
    owner = { persistentAgentTurnId: id };
  } else {
    const [reviewRun] = await db.select().from(prReviewRuns).where(eq(prReviewRuns.id, id));
    if (reviewRun) {
      await getControllerWork(p, reviewRun.prReviewId);
      owner = { prReviewRunId: id };
    } else {
      const work = await getControllerWork(p, id);
      if (work.kind !== "run") throw new ControllerError(400, "Use a run id from list_runs");
      if (work.data.runTarget === "local" && opts.source !== "execution") {
        const terminalId = work.data.localTerminalId;
        if (terminalId) {
          // A run's soft pointer must never expose a different owner's conversation.
          const [terminal] = await db
            .select({ id: localTerminals.id })
            .from(localTerminals)
            .where(
              and(
                eq(localTerminals.id, terminalId),
                tenant(localTerminals.workspaceId, work.data.workspaceId),
                tenant(localTerminals.userId, work.data.ownerUserId),
              ),
            );
          if (!terminal) throw new ControllerError(404, "Run conversation not found");
          const rows = await db
            .select()
            .from(localTerminalTranscripts)
            .where(
              and(
                eq(localTerminalTranscripts.terminalId, terminalId),
                opts.logType ? eq(localTerminalTranscripts.kind, opts.logType) : undefined,
                opts.search
                  ? or(
                      ilike(localTerminalTranscripts.text, `%${opts.search}%`),
                      ilike(localTerminalTranscripts.detail, `%${opts.search}%`),
                    )
                  : undefined,
              ),
            )
            .orderBy(localTerminalTranscripts.seq)
            .limit(opts.limit + 1)
            .offset(opts.offset);
          return {
            source: "conversation",
            localTerminalId: terminalId,
            href: `/work/${terminalId}`,
            note: "Saved Local conversation. Use source=execution for lifecycle and error logs.",
            logs: rows.slice(0, opts.limit).map((r) => {
              const entry = transcriptRowToEntry(r);
              const content = entry.detail ? `${entry.text}\n${entry.detail}` : entry.text;
              return {
                id: `${terminalId}:${r.seq}`,
                seq: r.seq,
                timestamp: r.at ?? r.createdAt,
                stream: entry.role,
                source: entry.source,
                logType: r.kind,
                toolName: r.toolName,
                isError: r.isError,
                content: content.slice(0, 8000),
                truncated: content.length > 8000,
              };
            }),
            nextOffset: rows.length > opts.limit ? opts.offset + opts.limit : null,
          };
        }
        if (opts.source === "conversation")
          throw new ControllerError(409, "This run has no linked Local conversation yet");
      } else if (opts.source === "conversation") {
        throw new ControllerError(400, "Conversation logs require a Local run");
      }
      owner = { taskId: id };
    }
  }
  if (opts.source === "conversation")
    throw new ControllerError(400, "Conversation logs require a Local run");
  const rows = await listLogs(owner, { ...opts, limit: opts.limit + 1 });
  return {
    source: "execution",
    logs: rows.slice(0, opts.limit).map((r) => ({
      id: r.id,
      timestamp: r.timestamp,
      stream: r.stream,
      logType: r.logType,
      content: r.content.slice(0, 8000),
      truncated: r.content.length > 8000,
    })),
    nextOffset: rows.length > opts.limit ? opts.offset + opts.limit : null,
  };
}

/** Interactive operators can discover the sessions they create, inside the same tenant/owner. */
export async function listControllerSessions(
  p: ControllerPrincipal,
  opts: { id?: string; search?: string; limit?: number } = {},
) {
  if (!p.run?.sessionId) return [];
  const [sessions, terminals] = await Promise.all([
    db
      .select()
      .from(interactiveSessions)
      .where(
        and(
          tenant(interactiveSessions.workspaceId, p.actor.workspaceId),
          tenant(interactiveSessions.userId, p.actor.userId),
          opts.id ? eq(interactiveSessions.id, opts.id) : undefined,
          opts.search ? ilike(interactiveSessions.title, `%${opts.search}%`) : undefined,
        ),
      )
      .orderBy(desc(interactiveSessions.createdAt), desc(interactiveSessions.id))
      .limit(opts.limit ?? 500),
    db
      .select()
      .from(localTerminals)
      .where(
        and(
          tenant(localTerminals.workspaceId, p.actor.workspaceId),
          tenant(localTerminals.userId, p.actor.userId),
          opts.id ? eq(localTerminals.id, opts.id) : undefined,
          opts.search ? ilike(localTerminals.title, `%${opts.search}%`) : undefined,
        ),
      )
      .orderBy(desc(localTerminals.createdAt), desc(localTerminals.id))
      .limit(opts.limit ?? 500),
  ]);
  return [
    ...sessions.map((s) => ({
      id: s.id,
      kind: "session",
      name: s.title,
      state: s.state,
      runtime: s.agentRuntime ?? "claude-code",
      runTarget: "cluster",
      canMessage:
        p.access === "manage" &&
        s.state === "active" &&
        s.id !== p.run?.sessionId &&
        !!(s.agentRuntime || s.podId),
      messageTool: "optio_send_session_message",
      href: `/work/${s.id}`,
      createdAt: s.createdAt,
      updatedAt: s.createdAt,
    })),
    ...terminals.map((s) => ({
      id: s.id,
      kind: "session",
      name: s.title,
      state: s.state,
      runtime: (s.spec as { agent?: string }).agent,
      runTarget: "local",
      canMessage: p.access === "manage" && s.state === "running" && s.spec.kind === "agent",
      // The UI's "Resume chat" (control_session action=resume).
      canResume:
        p.access === "manage" &&
        s.state === "exited" &&
        s.spec.kind === "agent" &&
        ["claude-code", "codex"].includes(String((s.spec as { agent?: string }).agent)) &&
        !!s.agentSessionId,
      messageTool: "optio_send_session_message",
      href: `/work/${s.id}`,
      createdAt: s.createdAt,
      updatedAt: s.createdAt,
    })),
  ];
}
