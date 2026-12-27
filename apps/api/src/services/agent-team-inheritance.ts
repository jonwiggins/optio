/**
 * An agent can't start something that may do more than it can itself: the
 * same workspace and owner, no wider controller access, only connections,
 * MCP servers, skills and pod secrets it has, only its own sign-in or the
 * default, and permission checks at least as strict. What was asked for by
 * name and isn't allowed is refused; what new work would only get by default
 * is left out. An edit is only ever refused: what it doesn't mention stays as
 * the saved work has it.
 *
 * The Optio Agent has none of these itself. It acts for its person, so what
 * it may hand out is what that person may use, which createWork checks.
 */
import { eq } from "drizzle-orm";
import {
  AGENT_CREDENTIAL_OPTION_KEY,
  MODEL_PROVIDER_OPTION_KEY,
  PROVIDER_CATALOGS,
  providerForAgentType,
  kindOfSpec,
  type IdOverrides,
  type WorkSettings,
  type WorkSpec,
} from "@optio/shared";
import { db } from "../db/client.js";
import {
  interactiveSessions,
  persistentAgents,
  repos,
  workDefinitions,
  workRuns,
} from "../db/schema.js";
import { memberFor } from "./agent-teams.js";
import { actsAlone } from "./agent-team-reach.js";
import { ControllerError } from "./controller-access.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import { environmentIds } from "./agent-environment-service.js";

interface Ceiling {
  runtime: string | null;
  repoUrl: string | null;
  settings: WorkSettings | null;
  /** Null = none it picked itself, so none to pass on. */
  podSecrets: string[] | null;
  agentOptions: Record<string, unknown> | null;
}

/** A caller whose own record is gone has nothing to pass on. */
const NOTHING: Ceiling = {
  runtime: null,
  repoUrl: null,
  settings: null,
  podSecrets: null,
  agentOptions: null,
};

/** What an agent runs with; null for the built-in assistant. */
async function ceilingOf(
  run: Pick<NonNullable<ControllerPrincipal["run"]>, "id" | "agentId" | "sessionId">,
): Promise<Ceiling | null> {
  if (run.sessionId) {
    const [s] = await db
      .select()
      .from(interactiveSessions)
      .where(eq(interactiveSessions.id, run.sessionId));
    if (!s) return NOTHING;
    if (s.assistant) return null;
    return {
      runtime: s.agentRuntime,
      repoUrl: s.repoUrl || null,
      settings: s.settings,
      podSecrets: null,
      agentOptions: s.agentOptions,
    };
  }
  if (run.agentId) {
    const [a] = await db
      .select({ agent: persistentAgents, repoUrl: repos.repoUrl })
      .from(persistentAgents)
      .leftJoin(repos, eq(repos.id, persistentAgents.repoId))
      .where(eq(persistentAgents.id, run.agentId));
    if (!a) return NOTHING;
    return {
      runtime: a.agent.agentRuntime,
      repoUrl: a.repoUrl,
      settings: a.agent.settings,
      podSecrets: a.agent.podSecrets,
      agentOptions: a.agent.agentOptions,
    };
  }
  const [r] = await db
    .select({ run: workRuns, definition: workDefinitions })
    .from(workRuns)
    .leftJoin(workDefinitions, eq(workDefinitions.id, workRuns.workId))
    .where(eq(workRuns.id, run.id));
  if (!r) return NOTHING;
  // A Job's run reads its Job; a task carries its own.
  if (r.run.kind === "standalone")
    return {
      runtime: r.definition?.agentType ?? null,
      repoUrl: null,
      settings: r.definition?.settings ?? null,
      podSecrets: r.definition?.podSecrets ?? null,
      agentOptions: r.definition?.agentOptions ?? null,
    };
  return {
    runtime: r.run.agentType,
    repoUrl: r.run.repoUrl,
    settings: r.run.settings,
    podSecrets: r.run.podSecrets,
    agentOptions: (r.run.metadata?.agentOptions as Record<string, unknown> | undefined) ?? null,
  };
}

const NO_IDS = {
  connections: new Set<string>(),
  mcpServers: new Set<string>(),
  skills: new Set<string>(),
};
const ACCESS_RANK = { off: 0, read: 1, manage: 2 } as const;

/** How freely each permission setting lets an agent act, strictest first. */
const PERMISSION_RANK: Record<string, number> = {
  default: 0,
  auto: 1,
  auto_edit: 1,
  bypassPermissions: 2,
  yolo: 2,
};
const PERMISSION_KEYS = ["claudePermissionMode", "codexPermissionMode", "geminiApprovalMode"];

function permissionOption(runtime: string | null) {
  if (!runtime) return undefined;
  const catalog = PROVIDER_CATALOGS[providerForAgentType(runtime)];
  return catalog?.options.find((o) => PERMISSION_KEYS.includes(o.key));
}
/** Unset is the loosest: agents skip their permission checks by default. */
function permissionRank(
  runtime: string | null,
  options: Record<string, unknown> | null | undefined,
) {
  const key = permissionOption(runtime)?.key;
  const value = key ? options?.[key] : undefined;
  return typeof value === "string" && value ? (PERMISSION_RANK[value] ?? 0) : 2;
}

function limitPermissions(parent: Ceiling, spec: WorkSpec, saved: SavedWork | undefined): WorkSpec {
  const most = permissionRank(parent.runtime, parent.agentOptions);
  if (most >= 2) return spec;
  // Commands run without anyone's checks, wherever they are written.
  const setup = spec.settings?.setupCommands?.trim();
  if (setup && setup !== saved?.settings?.setupCommands?.trim())
    throw new ControllerError(
      403,
      "You run with permission checks, so work you start can't have setup commands.",
    );
  if (!spec.who.runtime) {
    if (saved && !saved.runtime && spec.what.prompt.trim() === saved.prompt.trim()) return spec;
    throw new ControllerError(
      403,
      "You run with permission checks, so you can't start a shell command as work. Run it yourself, or give it to an agent.",
    );
  }
  const option = permissionOption(spec.who.runtime);
  if (!option)
    throw new ControllerError(
      403,
      `You run with permission checks, and ${spec.who.runtime} has none to turn on. Pick another agent.`,
    );
  const asked = spec.who.agentOptions?.[option.key];
  if (saved && spec.who.runtime === saved.runtime && asked === saved.agentOptions?.[option.key])
    return spec;
  if (asked) {
    if (permissionRank(spec.who.runtime, spec.who.agentOptions) <= most) return spec;
    throw new ControllerError(
      403,
      "Work you start can't have looser permission checks than you have.",
    );
  }
  const value = ("choices" in option ? (option.choices ?? []) : [])
    .map((c) => c.value)
    .filter((v) => (PERMISSION_RANK[v] ?? 0) <= most)
    .sort((a, b) => (PERMISSION_RANK[b] ?? 0) - (PERMISSION_RANK[a] ?? 0))[0];
  return {
    ...spec,
    who: {
      ...spec.who,
      agentOptions: { ...spec.who.agentOptions, [option.key]: value ?? "default" },
    },
  };
}

/** The sign-in or model provider a piece of work picked, over the deployment's default. */
const SIGN_IN_KEYS = [AGENT_CREDENTIAL_OPTION_KEY, MODEL_PROVIDER_OPTION_KEY];
function limitSignIn(parent: Ceiling, spec: WorkSpec, saved: SavedWork | undefined) {
  for (const key of SIGN_IN_KEYS) {
    const asked = spec.who.agentOptions?.[key];
    if (!asked || asked === parent.agentOptions?.[key] || asked === saved?.agentOptions?.[key])
      continue;
    throw new ControllerError(
      403,
      "Work you start can only be signed in the way you are, or with the default. Leave its sign-in and model provider out.",
    );
  }
}

function limitIds(
  label: string,
  has: Set<string>,
  wouldGet: Set<string>,
  asked: IdOverrides | undefined,
): IdOverrides | undefined {
  const refused = (asked?.add ?? []).filter((id) => !has.has(id));
  if (refused.length)
    throw new ControllerError(
      403,
      `You don't have ${label} ${refused.join(", ")} yourself, so work you start can't either.`,
    );
  const extra = [...wouldGet].filter((id) => !has.has(id));
  return extra.length
    ? { ...asked, remove: [...new Set([...(asked?.remove ?? []), ...extra])] }
    : asked;
}

/** Work being edited: what it already has isn't something the caller hands it. */
export interface SavedWork {
  runtime: string | null;
  prompt: string;
  repoUrl: string | null;
  settings: WorkSettings | null;
  podSecrets: string[] | null;
  agentOptions: Record<string, unknown> | null;
}

/**
 * New instructions for work, or for a run, that has what the caller lacks would
 * hand it that. Compared as they are now, whoever gave it what it has.
 */
export async function requireWithinReach(
  p: ControllerPrincipal,
  saved: Omit<SavedWork, "prompt">,
): Promise<void> {
  const lacks = await beyondReach(p, saved);
  if (lacks)
    throw new ControllerError(
      403,
      `This work has ${lacks} you don't have, so only a person can give it new instructions. Start work of your own instead.`,
    );
}

/**
 * Why the caller may not message this agent or run, if so. A message is an
 * instruction, so one to something a team made is held to the same as a new
 * prompt. A person's own agents take messages as they always have.
 */
export async function messageRefusal(
  p: ControllerPrincipal,
  to: { agentId: string } | { runId: string; workId: string | null },
): Promise<string | null> {
  if (!(await actsAlone(p))) return null;
  const ids = "agentId" in to ? [to.agentId] : [to.runId, to.workId];
  if (!(await memberFor(ids, { past: true }))) return null;
  const its = await ceilingOf("agentId" in to ? { id: "", agentId: to.agentId } : { id: to.runId });
  const lacks = its && (await beyondReach(p, its));
  return lacks
    ? `It has ${lacks} you don't have, so you can't send it instructions. A person can. To reach whoever started you, use optio_report.`
    : null;
}

/** What this work has that the caller lacks, in words. */
async function beyondReach(
  p: ControllerPrincipal,
  saved: Omit<SavedWork, "prompt">,
): Promise<string | null> {
  const parent = await ceilingOf(p.run!);
  if (!parent) return null;
  const owner = { workspaceId: p.actor.workspaceId, ownerUserId: p.actor.userId };
  const ids = (from: Pick<Ceiling, "runtime" | "repoUrl" | "settings">) =>
    from.runtime
      ? environmentIds({
          ...owner,
          repoUrl: from.repoUrl,
          agentType: from.runtime,
          settings: from.settings,
        })
      : NO_IDS;
  const [has, its] = await Promise.all([ids(parent), ids(saved)]);
  const lacks = [
    // Unset means the workspace's.
    (saved.podSecrets
      ? saved.podSecrets.some((n) => !parent.podSecrets?.includes(n))
      : !!parent.podSecrets) && "secrets",
    ([...its.connections].some((id) => !has.connections.has(id)) ||
      [...its.mcpServers].some((id) => !has.mcpServers.has(id))) &&
      "connections",
    SIGN_IN_KEYS.some(
      (key) => saved.agentOptions?.[key] && saved.agentOptions[key] !== parent.agentOptions?.[key],
    ) && "a sign-in",
  ].filter(Boolean);
  return lacks.join(" and ") || null;
}

/** The spec as the caller may start (or save) it, or a 403 saying what it may not pass on. */
export async function inheritLimits(
  p: ControllerPrincipal,
  spec: WorkSpec,
  saved?: SavedWork,
): Promise<WorkSpec> {
  if (!p.run) return spec;
  const access = spec.settings?.controllerAccess ?? "off";
  if (ACCESS_RANK[access] > ACCESS_RANK[p.access])
    throw new ControllerError(
      403,
      "Work you start can't have more controller access than you have.",
    );
  const parent = await ceilingOf(p.run);
  if (!parent) return spec;
  limitSignIn(parent, spec, saved);
  spec = limitPermissions(parent, spec, saved);
  // A machine runs with its own configuration and takes none of these.
  if (spec.where.runTarget === "local") return spec;

  const own = new Set([...(parent.podSecrets ?? []), ...(saved?.podSecrets ?? [])]);
  const refused = (spec.podSecrets ?? []).filter((n) => !own.has(n));
  if (refused.length)
    throw new ControllerError(
      403,
      `You don't have the secret${refused.length === 1 ? "" : "s"} ${refused.join(", ")} yourself, so work you start can't either.`,
    );
  // Unset would mean the workspace's, which can be more than the caller has.
  if (!saved) spec = { ...spec, podSecrets: spec.podSecrets ?? [] };

  if (!spec.who.runtime) return spec;
  const kind = kindOfSpec(spec);
  const owner = { workspaceId: p.actor.workspaceId, ownerUserId: p.actor.userId };
  const [has, had, wouldGet] = await Promise.all([
    parent.runtime
      ? environmentIds({
          ...owner,
          repoUrl: parent.repoUrl,
          agentType: parent.runtime,
          settings: parent.settings,
        })
      : NO_IDS,
    saved?.runtime
      ? environmentIds({
          ...owner,
          repoUrl: kind === "standalone" ? null : saved.repoUrl,
          agentType: saved.runtime,
          settings: saved.settings,
        })
      : NO_IDS,
    environmentIds({
      ...owner,
      repoUrl: kind === "standalone" ? null : (spec.where.repoUrl ?? null),
      agentType: spec.who.runtime,
      settings: spec.settings,
    }),
  ]);
  const limited = {
    connections: limitIds(
      "connection",
      new Set([...has.connections, ...had.connections]),
      wouldGet.connections,
      spec.settings?.connections,
    ),
    mcpServers: limitIds(
      "MCP server",
      new Set([...has.mcpServers, ...had.mcpServers]),
      wouldGet.mcpServers,
      spec.settings?.mcpServers,
    ),
    skills: limitIds(
      "skill",
      new Set([...has.skills, ...had.skills]),
      wouldGet.skills,
      spec.settings?.skills,
    ),
  };
  return { ...spec, settings: { ...spec.settings, ...limited } };
}
