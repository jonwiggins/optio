/**
 * What an agent finds in its pod besides the code: MCP servers, connections
 * (served to it as MCP servers), custom and marketplace skills, and the
 * work's own setup commands. Built the same way for every kind of pod work —
 * a Repo Task, a code review, a Job run, a persistent agent's turn — so each
 * gets the same environment, not just the kinds that once had a repo.
 *
 * The repo's and the workspace's settings are the defaults: global MCP
 * servers and skills plus the repo's own, and the connections whose
 * assignments cover the repo and the agent. The work's `WorkSettings` add to
 * them or take from them (`packages/shared/src/work/settings.ts`).
 */
import {
  connectionSkillNames,
  customSkillNames,
  loadWithOverrides,
  type AgentContainerConfig,
  type ConnectionProviderMcpConfig,
  type CustomSkillConfig,
  type InstalledSkillConfig,
  type McpServerConfig,
  type ResolvedConnection,
  type WorkEnvironmentItem,
  type WorkEnvironmentOptions,
  type WorkSettings,
} from "@optio/shared";
import type { logger } from "../logger.js";
import {
  connectionTools,
  getConnectionsForTask,
  isSecretRef,
  listConnections,
  type TaskConnection,
} from "./connection-service.js";
import {
  parseArgLines,
  parseEnvLines,
  renderEnvTemplates,
  type TemplateLookup,
} from "../utils/connection-template.js";
import { isReservedPodEnvName, VALID_ENV_NAME } from "../utils/pod-env.js";
import { buildMcpJsonContent, getMcpServersForTask, listMcpServers } from "./mcp-server-service.js";
import { buildSkillSetupFiles, getSkillsForTask, listSkills } from "./skill-service.js";
import { getInstalledSkillsForTask, listInstalledSkills } from "./installed-skill-service.js";
import { getRepoByUrl } from "./repo-service.js";
import { retrieveSecretWithFallback } from "./secret-service.js";
import { issueControllerToken } from "./controller-auth.js";
import { canUse, type Actor } from "./ownership.js";
import { connectionCatalog } from "./connection-catalog-service.js";
import { codexMcpConfigToml, OPTIO_CODEX_HOME } from "../utils/codex-config.js";
import { withOpencodeRules, writesOpencodeRunConfig } from "./opencode-run-setup.js";
import { applyAgentPolicy } from "./agent-policy.js";
import {
  carriesEnv,
  copilotMcpConfigJson,
  cursorMcpJson,
  piMcpJson,
  geminiSettingsJson,
  OPTIO_COPILOT_MCP_CONFIG,
  OPTIO_GEMINI_HOME,
  OPTIO_OPENCODE_CONFIG,
  OPTIO_RUN_HOME,
  opencodeConfigJson,
  runHome,
} from "../utils/harness-config.js";

/** A file written into the agent's working directory before it starts. */
type SetupFile = NonNullable<AgentContainerConfig["setupFiles"]>[number];

export interface AgentEnvironmentInput {
  /** The repo the work runs in; null for work with no checkout (a Job, an agent). */
  repoUrl: string | null;
  /** The agent runtime; null for a command (it gets only its setup commands). */
  agentType: string | null;
  workspaceId: string | null;
  /** Personal work's owner: personal connections and secrets reach only their owner's work. */
  ownerUserId: string | null;
  settings?: WorkSettings | null;
  /**
   * False for a pod that reads untrusted input (an external PR's diff): its
   * connections come without their credentials.
   */
  connectionSecrets?: boolean;
  /**
   * The run this environment is for (a task, a Job run, an agent's turn):
   * names its home under the agent's home (`utils/harness-config.ts`), so a
   * retry lands in the same place. A random name without one.
   */
  runId?: string | null;
  /** Only trusted task / Job / persistent-agent workers opt into controller grants. */
  controllerOnly?: boolean;
  /** The Optio Agent is on the message board: give it the board's own credential too. */
  optioBoard?: boolean;
  controllerRunKind?: "work-run" | "turn" | "session-turn";
}

type McpEntry =
  | { command: string; args: string[]; env?: Record<string, string> }
  | { type: "http"; url: string; headers?: Record<string, string> };
type Log = Pick<typeof logger, "info" | "warn">;

/** The scope MCP servers and skills match: no repo matches only the global ones. */
const scopeOf = (repoUrl: string | null) => repoUrl ?? "";

/** What an agent runtime gets for this work: the defaults with its overrides applied. */
type AgentInput = AgentEnvironmentInput & { agentType: string };

/** Whether the work (by its owner) may use a private row — see ownership.ts. */
const usable = (input: AgentInput) => (row: { ownerUserId?: string | null }) =>
  canUse(row.ownerUserId, input.ownerUserId);

function mcpServersFor(input: AgentInput): Promise<McpServerConfig[]> {
  return loadWithOverrides(
    getMcpServersForTask(scopeOf(input.repoUrl), input.workspaceId, input.ownerUserId),
    async () =>
      (await listMcpServers(undefined, input.workspaceId)).filter(
        (s) => s.enabled && usable(input)(s),
      ),
    (s) => s.id,
    input.settings?.mcpServers,
  );
}

function skillsFor(input: AgentInput): Promise<CustomSkillConfig[]> {
  return loadWithOverrides(
    getSkillsForTask(scopeOf(input.repoUrl), input.workspaceId, input.agentType, input.ownerUserId),
    async () =>
      (await listSkills(undefined, input.workspaceId)).filter((s) => s.enabled && usable(input)(s)),
    (s) => s.id,
    input.settings?.skills,
  );
}

/** Marketplace skills: Claude Code only, and only once synced. */
async function installedSkillsFor(input: AgentInput): Promise<InstalledSkillConfig[]> {
  if (input.agentType !== "claude-code") return [];
  return loadWithOverrides(
    getInstalledSkillsForTask(
      scopeOf(input.repoUrl),
      input.workspaceId,
      input.agentType,
      input.ownerUserId,
    ),
    async () =>
      (await listInstalledSkills(undefined, input.workspaceId)).filter(
        (s) => s.enabled && s.resolvedSha && usable(input)(s),
      ),
    (s) => s.id,
    input.settings?.skills,
  );
}

function connectionsFor(input: AgentInput): Promise<TaskConnection[]> {
  return getConnectionsForTask(
    scopeOf(input.repoUrl),
    input.agentType,
    input.workspaceId,
    input.ownerUserId,
    input.settings?.connections,
  );
}

/**
 * The ids of everything an agent with these settings gets, for comparing an
 * agent with one that starts it (agent-team-inheritance.ts).
 */
export async function environmentIds(input: AgentInput) {
  const [connections, servers, skills, installed] = await Promise.all([
    connectionsFor(input),
    mcpServersFor(input),
    skillsFor(input),
    installedSkillsFor(input),
  ]);
  return {
    connections: new Set(connections.map((c) => c.connectionId)),
    mcpServers: new Set(servers.map((s) => s.id)),
    skills: new Set([...skills, ...installed].map((s) => s.id)),
  };
}

/**
 * A secret for a connection's MCP server: the work's repo scope first, then
 * global — each through the owner / workspace / global fallback. The name is
 * the connection's choice, so the deployment's own secrets answer only where
 * `mayUseDeploymentSecrets` allows.
 */
async function connectionSecret(
  name: string,
  input: AgentEnvironmentInput,
): Promise<string | undefined> {
  const scopes = input.repoUrl ? [input.repoUrl, "global"] : ["global"];
  for (const scope of scopes) {
    try {
      return await retrieveSecretWithFallback(name, scope, input.workspaceId, input.ownerUserId, {
        pickedByWork: true,
      });
    } catch {
      // Try the next scope.
    }
  }
  return undefined;
}

/**
 * The connection's value for a config key, for the provider's templates:
 * `name` is the connection's name; a secret field comes from the encrypted
 * store; a `${{NAME}}` reference resolves to that stored secret (repo scope,
 * then global, through the owner / workspace fallback); otherwise the plain
 * config value, else the form's default, else a secret named like the key.
 * With `connectionSecrets: false` (a pod reading untrusted input) nothing
 * secret is ever resolved.
 */
async function connectionValue(
  conn: ResolvedConnection,
  key: string,
  input: AgentEnvironmentInput,
): Promise<string | undefined> {
  if (key === "name") return conn.connectionName;
  const secretsAllowed = input.connectionSecrets !== false;
  if (secretsAllowed && conn.secrets[key] !== undefined) return conn.secrets[key];
  const value = conn.config[key];
  if (isSecretRef(value)) {
    if (!secretsAllowed) return undefined;
    return (
      (await connectionSecret(value.slice(3, -2).trim(), input)) ??
      (await connectionSecret(key, input))
    );
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return conn.configDefaults[key];
}

/**
 * A connection as an MCP server entry: its provider's command, its env
 * mapped from the connection's config (`envMapping`) plus the provider's
 * static `{{key}}` env templates, and `{{key}}` args filled from config. A
 * provider whose tools have an `enabledBy` switch gives none while it is
 * off. A custom MCP server is built from the connection's own fields.
 */
async function connectionMcpEntry(
  conn: ResolvedConnection,
  cfg: ConnectionProviderMcpConfig | string,
  input: AgentEnvironmentInput,
): Promise<McpEntry & { installCommand?: string }> {
  if (typeof cfg === "string") return customMcpEntry(conn, cfg, input);
  const env: Record<string, string> = {};
  const mapping = input.connectionSecrets === false ? {} : cfg.envMapping;
  for (const [envKey, configKey] of Object.entries(mapping)) {
    const resolved =
      (await connectionValue(conn, configKey, input)) ??
      (input.connectionSecrets === false ? undefined : await connectionSecret(configKey, input));
    if (resolved !== undefined) env[envKey] = resolved;
  }
  if (cfg.env) {
    const lookup = await templateLookup(conn, Object.values(cfg.env), input);
    Object.assign(env, renderEnvTemplates(cfg.env, lookup));
  }
  const args = cfg.args.map((arg) =>
    arg.replace(/\{\{(\w+)\}\}/g, (_match, key) => {
      const val = conn.config[key];
      return typeof val === "string" ? val : arg;
    }),
  );
  return {
    command: cfg.command,
    args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(cfg.installCommand ? { installCommand: cfg.installCommand } : {}),
  };
}

/** A hand-written MCP server (the `custom-mcp` provider): command, args by line, `KEY=VALUE` env lines. */
async function customMcpEntry(
  conn: ResolvedConnection,
  command: string,
  input: AgentEnvironmentInput,
): Promise<McpEntry & { installCommand?: string }> {
  const raw = parseEnvLines(typeof conn.config.env === "string" ? conn.config.env : undefined);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isSecretRef(v)) {
      if (input.connectionSecrets === false) continue;
      const resolved = await connectionSecret(v.slice(3, -2).trim(), input);
      if (resolved !== undefined) env[k] = resolved;
    } else {
      env[k] = v;
    }
  }
  const installCommand =
    typeof conn.config.installCommand === "string" ? conn.config.installCommand.trim() : "";
  return {
    command,
    args: parseArgLines(typeof conn.config.args === "string" ? conn.config.args : undefined),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(installCommand ? { installCommand } : {}),
  };
}

/** A lookup over every key the given templates mention, resolved once. */
async function templateLookup(
  conn: ResolvedConnection,
  templates: string[],
  input: AgentEnvironmentInput,
): Promise<TemplateLookup> {
  const keys = new Set<string>();
  for (const t of templates) for (const m of t.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) keys.add(m[1]);
  const values = new Map<string, string | undefined>();
  for (const key of keys) values.set(key, await connectionValue(conn, key, input));
  return (key) => values.get(key);
}

/**
 * The vars a work's connections export into the agent's own shell (the
 * provider's `shellEnv`, for connections that export it): rendered from the
 * connection's values, a var left out when nothing fills it. None for a pod
 * reading untrusted input. Workers spread this last, so a connection's
 * `AWS_*` beats the deployment's.
 */
export async function connectionShellEnv(
  input: AgentEnvironmentInput,
): Promise<Record<string, string>> {
  if (!input.agentType || input.connectionSecrets === false) return {};
  const conns = await connectionsFor({ ...input, agentType: input.agentType });
  const env: Record<string, string> = {};
  for (const conn of conns) {
    if (!conn.shellEnv || !conn.exportShellEnv) continue;
    const lookup = await templateLookup(conn, Object.values(conn.shellEnv), input);
    for (const [name, value] of Object.entries(renderEnvTemplates(conn.shellEnv, lookup))) {
      if (!VALID_ENV_NAME.test(name) || isReservedPodEnvName(name)) continue;
      env[name] = value;
    }
  }
  return env;
}

/**
 * A connection's note as a skill the agent discovers:
 * `.claude/skills/connection-<slug>/SKILL.md` with the frontmatter Claude
 * Code reads (name, description).
 */
function connectionNoteFile(
  conn: ResolvedConnection,
  name: string,
  skillsDir = ".claude/skills",
): SetupFile | null {
  const note = conn.note?.trim();
  if (!note) return null;
  const description = `How to use ${conn.connectionName} (${conn.providerName})`;
  const content = [
    "---",
    `name: ${name}`,
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    `# ${conn.connectionName}`,
    "",
    note,
    "",
  ].join("\n");
  return { path: `${skillsDir}/${name}/SKILL.md`, content };
}

const CONTROLLER_NAME = "optio-controller";

type McpSource = {
  kind: string;
  id?: string;
  ownerUserId?: string | null;
  workspaceId?: string | null;
};

/** Check the exact keys we will render, before opening credentials or granting controller access. */
function checkMcpNames(
  workspaceId: string | null,
  servers: McpServerConfig[],
  connections: TaskConnection[],
  controller: boolean,
  motePost: boolean,
): void {
  const seen = new Map<string, McpSource>();
  const visible = (s: McpSource) =>
    canUse(s.ownerUserId, null) && (!s.workspaceId || s.workspaceId === workspaceId);
  function claim(name: string, source: McpSource) {
    const prior = seen.get(name);
    if (!prior) {
      seen.set(name, source);
      return;
    }
    // Worker errors may reach shared logs. Never include private row details,
    // config, commands, paths or arbitrary text in the diagnostic.
    const shared = visible(prior) && visible(source);
    const label =
      shared && /^[A-Za-z][A-Za-z0-9._ -]{0,23}$/.test(name) ? ` ${JSON.stringify(name)}` : "";
    const describe = (s: McpSource) =>
      shared && s.id ? `${s.kind} (${s.id.slice(0, 8)})` : s.kind;
    throw new Error(
      `Duplicate MCP name${label} from ${describe(prior)} and ${describe(source)}. ` +
        "Rename one in Connections or turn one off for this work.",
    );
  }
  for (const s of servers) {
    claim(s.name, {
      kind: s.scope === "global" ? "global MCP server" : "repo MCP server",
      id: s.id,
      ownerUserId: s.ownerUserId,
      workspaceId: s.workspaceId,
    });
  }
  for (const c of connections) {
    claim(c.connectionName, {
      kind: "connection",
      id: c.connectionId,
      ownerUserId: c.ownerUserId,
      workspaceId: c.workspaceId,
    });
  }
  if (motePost) claim("optio-motepost", { kind: "MotePost" });
  if (controller) claim(CONTROLLER_NAME, { kind: "Optio controller" });
}

/**
 * The env every pod run of this work gets: `OPTIO_SETUP_FILES` (`.mcp.json`,
 * the skills' files, and any `extraFiles` the runtime's adapter wants written),
 * the MCP install commands, and the work's own setup commands. A command
 * (no agent runtime) gets only its setup commands and `extraFiles`.
 */
export async function buildAgentEnvironment(
  input: AgentEnvironmentInput,
  log: Log,
  extraFiles: SetupFile[] = [],
): Promise<Record<string, string>> {
  const agentType = input.agentType;
  const agent = agentType ? { ...input, agentType } : null;
  const [servers, connections, skills, installed] =
    agent && !input.controllerOnly
      ? await Promise.all([
          mcpServersFor(agent),
          connectionsFor(agent),
          skillsFor(agent),
          installedSkillsFor(agent),
        ])
      : [[], [], [], []];

  const tools = connections.flatMap((conn) => {
    if (conn.providerSlug === "linear" && input.connectionSecrets === false) return [];
    const cfg = connectionTools(conn.providerSlug, conn.mcpConfig, conn.config);
    return cfg ? [{ conn, cfg }] : [];
  });
  const { controllerRunKind, runId } = input;
  let access: "off" | "read" | "manage" | "team" | undefined = input.settings?.controllerAccess;
  if (
    (!access || access === "off") &&
    agentType &&
    input.connectionSecrets !== false &&
    controllerRunKind &&
    runId
  ) {
    // Work an agent started can always report back, and nothing else.
    const { openMemberForRun } = await import("./agent-teams.js");
    if (await openMemberForRun(controllerRunKind, runId)) access = "team";
  }
  const controller =
    agentType &&
    input.connectionSecrets !== false &&
    controllerRunKind &&
    runId &&
    (access === "read" || access === "manage" || access === "team");
  const motePost =
    agentType &&
    input.connectionSecrets !== false &&
    (input.optioBoard || !input.controllerOnly) &&
    (controllerRunKind === "session-turn" || controllerRunKind === "turn") &&
    runId &&
    (input.optioBoard || input.settings?.motePost?.length);
  checkMcpNames(
    input.workspaceId,
    servers,
    tools.map(({ conn }) => conn),
    !!controller,
    !!motePost,
  );

  const setupFiles: SetupFile[] = [...extraFiles];
  const home = runHome(input.runId);
  // Codex discovers skills in its own home, even for a Job without a checkout.
  const codexSkills = agentType === "codex" ? `${home.setupDir}/codex/skills` : undefined;
  const env: Record<string, string> = {};
  const install: string[] = [];

  const mcp: Record<string, McpEntry> = {};
  if (servers.length > 0) {
    const content = await buildMcpJsonContent(servers, input.repoUrl ?? "global", {
      workspaceId: input.workspaceId,
    });
    Object.assign(
      mcp,
      (JSON.parse(content) as { mcpServers: Record<string, McpEntry> }).mcpServers,
    );
    install.push(...servers.flatMap((s) => (s.installCommand ? [s.installCommand] : [])));
  }
  for (const { conn, cfg } of tools) {
    const { installCommand, ...server } = await connectionMcpEntry(conn, cfg, input);
    mcp[conn.connectionName] = server;
    if (installCommand) install.push(installCommand);
  }
  const notes = connectionSkillNames(
    connections
      .filter((c) => c.note?.trim())
      .map((c) => ({ id: c.connectionId, name: c.connectionName })),
    agentType,
  );
  for (const conn of connections) {
    const name = notes.names.get(conn.connectionId);
    const note = name && connectionNoteFile(conn, name, codexSkills);
    if (note) setupFiles.push(note);
  }
  if ((controller || motePost) && controllerRunKind && runId) {
    const baseUrl =
      process.env.OPTIO_API_INTERNAL_URL ??
      process.env.OPTIO_API_URL ??
      `http://localhost:${process.env.API_PORT ?? "4000"}`;
    const bridge = async (scope: "read" | "manage" | "motepost" | "team") => ({
      command: "node",
      args: ["/opt/optio/controller-mcp.js"],
      env: {
        OPTIO_MCP_URL: `${baseUrl.replace(/\/$/, "")}/api/mcp`,
        OPTIO_MCP_TOKEN: await issueControllerToken({
          kind: controllerRunKind,
          id: runId,
          workspaceId: input.workspaceId,
          ownerUserId: input.ownerUserId,
          access: scope,
        }),
      },
    });
    if (controller && access && access !== "off") mcp[CONTROLLER_NAME] = await bridge(access);
    if (motePost) mcp["optio-motepost"] = await bridge("motepost");
  }
  if (Object.keys(mcp).length > 0) {
    const sensitive = carriesEnv(mcp);
    setupFiles.push({
      path: ".mcp.json",
      content: JSON.stringify({ mcpServers: mcp }, null, 2),
      ...(sensitive ? { sensitive: true } : {}),
    });
    if (agentType) Object.assign(env, harnessMcpFiles(agentType, mcp, setupFiles, home));
    log.info(
      { servers: servers.length, connections: connections.length },
      "Injecting MCP servers and connections",
    );
  } else if (codexSkills && (skills.length || notes.names.size)) {
    // A skill-only run needs CODEX_HOME just as one with MCP servers does.
    Object.assign(env, harnessMcpFiles("codex", {}, setupFiles, home));
  } else if (writesOpencodeRunConfig(agentType)) {
    // OpenCode's own config carries its headless permissions, servers
    // or not (opencode-run-setup.ts).
    Object.assign(env, harnessMcpFiles(agentType, mcp, setupFiles, home));
  }
  // And its headless rules, in pods no adapter pre-seeded (opencode-run-setup.ts).
  withOpencodeRules(agentType, setupFiles);
  if (install.length > 0) env.OPTIO_MCP_INSTALL_COMMANDS = install.join(" && ");

  if (skills.length > 0) {
    // Reserve the entire directory, including files alongside SKILL.md.
    const custom = customSkillNames(skills, agentType, notes.reserved);
    const effective = skills.filter((skill) => custom.nameFor(skill.name));
    setupFiles.push(...buildSkillSetupFiles(effective, codexSkills));
    log.info({ count: effective.length, agentType }, "Injecting custom skills");
  }
  if (installed.length > 0) {
    const { readInstalledSkillFiles } = await import("../workers/skill-sync-worker.js");
    let injected = 0;
    for (const skill of installed) {
      if (notes.reserved.has(skill.name)) continue;
      try {
        // From the database: synced on any instance, read on this one.
        const files = await readInstalledSkillFiles(skill.id, skill.resolvedSha);
        for (const f of files) {
          setupFiles.push({
            path: `.claude/skills/${skill.name}/${f.relativePath}`,
            content: "",
            contentBase64: f.content.toString("base64"),
            executable: f.executable,
          });
        }
        injected++;
      } catch (err) {
        log.warn(
          { err, skillId: skill.id, name: skill.name },
          "Skipping installed skill — its files are not synced or could not be read",
        );
      }
    }
    log.info({ injected, total: installed.length }, "Injecting marketplace skills");
  }

  if (agentType === "pi") {
    if (!env.OPTIO_PI_HOME) Object.assign(env, harnessMcpFiles("pi", {}, setupFiles, home));
    const piSetupDir = setupFiles
      .find((f) => f.path.endsWith("/pi/mcp.json"))!
      .path.slice(0, -"mcp.json".length);
    for (const file of setupFiles) {
      // User-level paths load without granting trust to repository config.
      if (file.path.startsWith(".claude/skills/"))
        file.path = `${piSetupDir}skills/${file.path.slice(".claude/skills/".length)}`;
      if (file.path.startsWith(".claude/commands/"))
        file.path = `${piSetupDir}prompts/${file.path.slice(".claude/commands/".length)}`;
    }
  }
  if (input.settings?.setupCommands) env.OPTIO_WORK_SETUP_COMMANDS = input.settings.setupCommands;
  // The agent policy's deny rules, when one is set (docs/agent-policy.md).
  const policy = await applyAgentPolicy(input, setupFiles, env);
  if (policy) log.info({ agentType, ...policy }, "Applying the agent policy");
  // The exec scripts decode this (`WRITE_SETUP_FILES` in utils/pod-env.ts).
  if (setupFiles.length > 0) {
    env.OPTIO_SETUP_FILES = Buffer.from(JSON.stringify(setupFiles)).toString("base64");
  }
  return env;
}

/**
 * The servers in the file and shape the run's agent runtime reads
 * (`utils/harness-config.ts`), pushed onto `setupFiles`; the env the launch
 * lines turn into the runtime's own setting. Only Claude Code reads
 * `.mcp.json`; every other runtime gets a file of its own under the run's
 * home (`OPTIO_RUN_HOME`, removed when the run ends), except Cursor, whose
 * project file lives in the working directory and is merged into the repo's
 * own when it has one.
 */
function harnessMcpFiles(
  agentType: string,
  entries: Record<string, McpEntry>,
  setupFiles: SetupFile[],
  home: ReturnType<typeof runHome>,
): Record<string, string> {
  const env: Record<string, string> = {};
  // Claude reads the native HTTP entry from .mcp.json. Use our bundled
  // Streamable HTTP adapter for the other runtimes' stdio renderers.
  const mcp = Object.fromEntries(
    Object.entries(entries).map(([name, entry]): [string, McpEntry] => {
      if ("command" in entry) return [name, entry];
      return [
        name,
        {
          command: "node",
          args: ["/opt/optio/controller-mcp.js", "--remote"],
          env: {
            OPTIO_REMOTE_MCP_URL: entry.url,
            OPTIO_REMOTE_MCP_HEADERS: JSON.stringify(entry.headers ?? {}),
          },
        },
      ];
    }),
  );
  const sensitive = carriesEnv(mcp);
  const own = (path: string, content: string): SetupFile => ({
    path,
    content,
    ...(sensitive ? { sensitive: true } : {}),
  });
  switch (agentType) {
    case "codex": {
      // Codex also writes its sessions into CODEX_HOME: always the run's own.
      setupFiles.push({
        path: `${home.setupDir}/codex/config.toml`,
        content: codexMcpConfigToml(mcp),
        sensitive: true,
      });
      env[OPTIO_CODEX_HOME] = `${home.podDir}/codex`;
      env[OPTIO_RUN_HOME] = home.podDir;
      break;
    }
    case "gemini": {
      // GEMINI_CLI_HOME moves the whole `.gemini` directory, so the adapter's
      // settings (auth, approval mode, turn limit) move into the run's home
      // with the servers, as the one user settings file Gemini reads.
      const at = setupFiles.findIndex((f) => f.path === GEMINI_USER_SETTINGS);
      let base: Record<string, unknown> = {};
      if (at >= 0) {
        try {
          base = JSON.parse(setupFiles[at].content) as Record<string, unknown>;
        } catch {
          base = {};
        }
        setupFiles.splice(at, 1);
      }
      setupFiles.push(
        own(`${home.setupDir}/gemini/.gemini/settings.json`, geminiSettingsJson(base, mcp)),
      );
      env[OPTIO_GEMINI_HOME] = `${home.podDir}/gemini`;
      env[OPTIO_RUN_HOME] = home.podDir;
      break;
    }
    case "opencode": {
      setupFiles.push(own(`${home.setupDir}/opencode/opencode.json`, opencodeConfigJson(mcp)));
      env[OPTIO_OPENCODE_CONFIG] = `${home.podDir}/opencode/opencode.json`;
      env[OPTIO_RUN_HOME] = home.podDir;
      break;
    }
    case "copilot": {
      setupFiles.push(own(`${home.setupDir}/copilot/mcp-config.json`, copilotMcpConfigJson(mcp)));
      env[OPTIO_COPILOT_MCP_CONFIG] = `${home.podDir}/copilot/mcp-config.json`;
      env[OPTIO_RUN_HOME] = home.podDir;
      break;
    }
    case "pi": {
      setupFiles.push({
        path: `${home.setupDir}/pi/mcp.json`,
        content: piMcpJson(mcp),
        sensitive: true,
      });
      env.OPTIO_PI_HOME = `${home.podDir}/pi`;
      env[OPTIO_RUN_HOME] = home.podDir;
      break;
    }
    case "cursor": {
      // Cursor reads the project's file (and ~/.cursor/mcp.json, which no
      // setting moves): merged into the repo's own, and never committed.
      setupFiles.push({ ...own(".cursor/mcp.json", cursorMcpJson(mcp)), merge: "json" });
      break;
    }
    default:
      break;
  }
  return env;
}

/** Where the Gemini adapter writes the run's user settings (gemini.ts). */
const GEMINI_USER_SETTINGS = "/home/agent/.gemini/settings.json";

/**
 * What the Where section offers for a piece of pod work: every connection,
 * MCP server, and skill its agent could get, each marked on when the repo and
 * the workspace give it by default. Personal connections show only to their
 * owner's work.
 */
export async function environmentOptions(
  input: Omit<AgentInput, "settings">,
  actor?: Actor,
): Promise<WorkEnvironmentOptions> {
  const scope = scopeOf(input.repoUrl);
  const mayUse = usable({ ...input, settings: null });
  const viewer: Actor = actor ?? {
    userId: input.ownerUserId,
    workspaceId: input.workspaceId,
    isAdmin: false,
  };
  const catalog = connectionCatalog(viewer, {
    repoUrl: input.repoUrl,
    agentType: input.agentType,
    ownerUserId: input.ownerUserId,
  });
  const [defaultServers, allServers, defaultConns, allConns, defaultSkills, allSkills] =
    await Promise.all([
      getMcpServersForTask(scope, input.workspaceId, input.ownerUserId),
      listMcpServers(undefined, input.workspaceId),
      connectionsFor(input),
      listConnections(input.workspaceId),
      Promise.all([
        getSkillsForTask(scope, input.workspaceId, input.agentType, input.ownerUserId),
        installedSkillsFor({ ...input, settings: null }),
      ]),
      Promise.all([
        listSkills(undefined, input.workspaceId),
        input.agentType === "claude-code"
          ? listInstalledSkills(undefined, input.workspaceId)
          : Promise.resolve([] as InstalledSkillConfig[]),
      ]),
    ]);
  const scopeLabel = (s: string) =>
    s === "global" ? "global" : s === input.repoUrl ? "repo" : "other repo";

  const on = new Set(defaultServers.map((s) => s.id));
  const mcpServers: WorkEnvironmentItem[] = allServers
    .filter((s) => s.enabled && mayUse(s))
    .map((s) => ({
      id: s.id,
      name: s.name,
      detail:
        s.transport === "http" || (s.url && !s.command)
          ? (s.url ?? "")
          : [s.command ?? "", ...s.args].join(" "),
      scope: scopeLabel(s.scope),
      default: on.has(s.id),
      ...(s.ownerUserId ? { private: true } : {}),
    }));

  const assigned = new Set(defaultConns.map((c) => c.connectionId));
  const connections: WorkEnvironmentItem[] = allConns
    .filter((c) => c.enabled && mayUse(c))
    .map((c) => ({
      id: c.id,
      name: c.name,
      detail: c.provider?.name ?? null,
      scope: assigned.has(c.id) ? "assigned" : "workspace",
      default: assigned.has(c.id),
      ...(c.ownerUserId ? { private: true } : {}),
    }));

  const [custom, installed] = defaultSkills;
  const skillOn = new Set([...custom, ...installed].map((s) => s.id));
  const [allCustom, allInstalled] = allSkills;
  const skills: WorkEnvironmentItem[] = [
    ...allCustom.filter((s) => s.enabled && mayUse(s)),
    ...allInstalled.filter((s) => s.enabled && s.resolvedSha && mayUse(s)),
  ].map((s) => ({
    id: s.id,
    name: s.name,
    detail: s.description ?? null,
    scope: scopeLabel(s.scope),
    default: skillOn.has(s.id),
    ...(s.ownerUserId ? { private: true } : {}),
  }));

  const byDefaultThenName = (a: WorkEnvironmentItem, b: WorkEnvironmentItem) =>
    Number(b.default) - Number(a.default) || a.name.localeCompare(b.name);
  const repo = input.repoUrl ? await getRepoByUrl(input.repoUrl, input.workspaceId) : null;
  return {
    connections: connections.sort(byDefaultThenName),
    mcpServers: mcpServers.sort(byDefaultThenName),
    skills: skills.sort(byDefaultThenName),
    catalog: await catalog,
    repo: repo
      ? {
          setupCommands: repo.setupCommands ?? null,
          reviewEnabled: repo.reviewEnabled,
          reviewTrigger: repo.reviewTrigger ?? null,
          cautiousMode: repo.cautiousMode,
          maxAutoResumes: repo.maxAutoResumes ?? null,
        }
      : null,
  };
}
