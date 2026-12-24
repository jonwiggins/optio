/**
 * An agent can't start something that may do more than it can itself: the
 * same workspace and owner, no wider controller access, only connections,
 * MCP servers, skills and pod secrets it has, and permission checks at least
 * as strict. What was asked for by name and isn't allowed is refused; what
 * the child would only get by default is left out.
 *
 * The Optio Agent has none of these itself. It acts for its person, so what
 * it may hand out is what that person may use, which createWork checks.
 */
import { eq } from "drizzle-orm";
import {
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
import { ControllerError } from "./controller-access.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import { environmentIds } from "./agent-environment-service.js";

interface Ceiling {
  runtime: string | null;
  repoUrl: string | null;
  settings: WorkSettings | null;
  /** Null = no list of its own (the workspace's behaviour). */
  podSecrets: string[] | null;
  agentOptions: Record<string, unknown> | null;
}

/** The caller's own configuration; null for the built-in assistant. */
async function ceilingOf(p: ControllerPrincipal): Promise<Ceiling | null> {
  const run = p.run!;
  if (run.sessionId) {
    const [s] = await db
      .select()
      .from(interactiveSessions)
      .where(eq(interactiveSessions.id, run.sessionId));
    if (!s) throw new ControllerError(403, "Your session is over");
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
    if (!a) throw new ControllerError(403, "Your agent is gone");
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
  if (!r) throw new ControllerError(403, "Your run is gone");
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

function limitPermissions(parent: Ceiling, spec: WorkSpec): WorkSpec {
  const most = permissionRank(parent.runtime, parent.agentOptions);
  if (most >= 2 || !spec.who.runtime) return spec;
  const option = permissionOption(spec.who.runtime);
  if (!option)
    throw new ControllerError(
      403,
      `You run with permission checks, and ${spec.who.runtime} has none to turn on. Pick another agent.`,
    );
  if (spec.who.agentOptions?.[option.key]) {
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

/** The spec as the caller may start it, or a 403 saying what it may not pass on. */
export async function inheritLimits(p: ControllerPrincipal, spec: WorkSpec): Promise<WorkSpec> {
  if (!p.run) return spec;
  const access = spec.settings?.controllerAccess ?? "off";
  if (ACCESS_RANK[access] > ACCESS_RANK[p.access])
    throw new ControllerError(
      403,
      "Work you start can't have more controller access than you have.",
    );
  const parent = await ceilingOf(p);
  if (!parent) return spec;
  spec = limitPermissions(parent, spec);
  // A machine runs with its own configuration and takes none of these.
  if (spec.where.runTarget === "local") return spec;

  if (parent.podSecrets) {
    const refused = (spec.podSecrets ?? []).filter((n) => !parent.podSecrets!.includes(n));
    if (refused.length)
      throw new ControllerError(
        403,
        `You don't have the secret${refused.length === 1 ? "" : "s"} ${refused.join(", ")} yourself, so work you start can't either.`,
      );
    // Unset would mean the workspace's, which can be more than the caller has.
    spec = { ...spec, podSecrets: spec.podSecrets ?? [] };
  }

  if (!spec.who.runtime) return spec;
  const kind = kindOfSpec(spec);
  const owner = { workspaceId: p.actor.workspaceId, ownerUserId: p.actor.userId };
  const [has, wouldGet] = await Promise.all([
    parent.runtime
      ? environmentIds({
          ...owner,
          repoUrl: parent.repoUrl,
          agentType: parent.runtime,
          settings: parent.settings,
        })
      : {
          connections: new Set<string>(),
          mcpServers: new Set<string>(),
          skills: new Set<string>(),
        },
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
      has.connections,
      wouldGet.connections,
      spec.settings?.connections,
    ),
    mcpServers: limitIds(
      "MCP server",
      has.mcpServers,
      wouldGet.mcpServers,
      spec.settings?.mcpServers,
    ),
    skills: limitIds("skill", has.skills, wouldGet.skills, spec.settings?.skills),
  };
  return { ...spec, settings: { ...spec.settings, ...limited } };
}
