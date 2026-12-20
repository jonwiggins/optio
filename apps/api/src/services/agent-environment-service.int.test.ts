/**
 * The agent environment against real Postgres: the repo's and the
 * workspace's MCP servers, connections, and skills are the defaults, and a
 * piece of work's settings add to them or take from them — for work with a
 * repo and work without one (a Job, a persistent agent) alike.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { checkPromptKeywords, promptSkills } from "@optio/shared";
import { db } from "../db/client.js";
import { connectionProviders, users } from "../db/schema.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import {
  buildAgentEnvironment,
  connectionShellEnv,
  environmentOptions,
} from "./agent-environment-service.js";
import { logger } from "../logger.js";
import {
  createConnection,
  createProvider,
  seedBuiltInProviders,
  updateConnection,
} from "./connection-service.js";
import { createMcpServer } from "./mcp-server-service.js";
import * as secretService from "./secret-service.js";
import { controllerGrantKey } from "./controller-auth.js";
import { getRedisClient } from "./event-bus.js";
import { createSkill } from "./skill-service.js";

const uniq = () => randomBytes(4).toString("hex");

beforeAll(async () => {
  await seedBuiltInProviders();
});

async function world() {
  const ws = await insertWorkspace();
  const [owner] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: `it-${uniq()}`,
      email: `${uniq()}@env.it`,
      displayName: "Owner",
    })
    .returning();
  const repoUrl = `https://github.com/acme/env-${uniq()}`;
  const otherRepo = `https://github.com/acme/other-${uniq()}`;
  const global = await createMcpServer({ name: "docs", command: "docs-mcp" }, ws.id);
  const ofRepo = await createMcpServer({ name: "db", command: "db-mcp", repoUrl }, ws.id);
  const ofOther = await createMcpServer(
    { name: "metrics", command: "metrics-mcp", repoUrl: otherRepo, installCommand: "npm i -g m" },
    ws.id,
  );
  const skill = await createSkill({ name: "release", prompt: "How we release" }, ws.id);
  const otherSkill = await createSkill(
    { name: "triage", prompt: "How we triage", repoUrl: otherRepo },
    ws.id,
  );
  // A connection every repo gets, one nothing assigns, and someone's own.
  const assigned = await createConnection(
    {
      name: "files",
      providerSlug: "filesystem",
      config: { ROOT_PATH: "/data" },
      assignments: [{ repoId: null }],
    },
    ws.id,
  );
  const unassigned = await createConnection(
    { name: "sentry", providerSlug: "sentry", config: { SENTRY_ORG: "acme" } },
    ws.id,
  );
  const personal = await createConnection(
    {
      name: "mine",
      providerSlug: "filesystem",
      config: { ROOT_PATH: "/home/me" },
      ownerUserId: owner.id,
    },
    ws.id,
  );
  return {
    ws,
    owner,
    repoUrl,
    global,
    ofRepo,
    ofOther,
    skill,
    otherSkill,
    assigned,
    unassigned,
    personal,
  };
}

type Env = Record<string, string>;
/** The setup files a pod would write, decoded from `OPTIO_SETUP_FILES`. */
const filesOf = (env: Env): { path: string; content: string }[] =>
  env.OPTIO_SETUP_FILES
    ? JSON.parse(Buffer.from(env.OPTIO_SETUP_FILES, "base64").toString("utf8"))
    : [];
const mcpOf = (env: Env) => {
  const file = filesOf(env).find((f) => f.path === ".mcp.json");
  return file ? (JSON.parse(file.content).mcpServers as Record<string, { command: string }>) : {};
};
const skillPaths = (env: Env) =>
  filesOf(env)
    .filter((f) => f.path.startsWith(".claude/"))
    .map((f) => f.path);
const build = (input: Parameters<typeof buildAgentEnvironment>[0]) =>
  buildAgentEnvironment(input, logger);

describe("active MCP names", () => {
  it("rejects a custom connection replacing a server before resolving credentials, unless one is off", async () => {
    const ws = await insertWorkspace();
    const base = { repoUrl: null, workspaceId: ws.id, agentType: "claude-code", ownerUserId: null };
    const server = await createMcpServer(
      { name: "demo", command: "/private/server", args: ["${{TEST_KEY}}"] },
      ws.id,
    );
    const conn = await createConnection(
      {
        name: "demo",
        providerSlug: "custom-mcp",
        config: { command: "/private/connection", env: "KEY=hidden-value" },
        assignments: [{ repoId: null }],
      },
      ws.id,
    );

    const read = vi.spyOn(secretService, "retrieveSecret");
    try {
      await expect(build(base)).rejects.toThrow(
        new Error(
          `Duplicate MCP name "demo" from global MCP server (${server.id.slice(0, 8)}) and connection (${conn.id.slice(0, 8)}). Rename one in Connections or turn one off for this work.`,
        ),
      );
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }

    const onlyServer = await build({ ...base, settings: { connections: { remove: [conn.id] } } });
    expect(mcpOf(onlyServer).demo.command).toBe("/private/server");
    const onlyConn = await build({ ...base, settings: { mcpServers: { remove: [server.id] } } });
    expect(mcpOf(onlyConn).demo.command).toBe("/private/connection");
  });

  it("keeps the repo override, reports same-scope duplicates and lets work deselect one", async () => {
    const w = await world();
    const base = {
      repoUrl: w.repoUrl,
      workspaceId: w.ws.id,
      agentType: "codex",
      ownerUserId: null,
    };
    const repo = { name: "docs", repoUrl: w.repoUrl };
    await createMcpServer({ ...repo, command: "repo-docs" }, w.ws.id);
    expect(mcpOf(await build(base)).docs.command).toBe("repo-docs");
    const second = await createMcpServer({ ...repo, command: "other" }, w.ws.id);
    await expect(build(base)).rejects.toThrow(/repo MCP server .* and repo MCP server/);
    const settings = { mcpServers: { remove: [second.id] } };
    expect(mcpOf(await build({ ...base, settings })).docs.command).toBe("repo-docs");
    await expect(
      build({ ...base, settings: { mcpServers: { ...settings.mcpServers, add: [w.global.id] } } }),
    ).rejects.toThrow(/repo MCP server .* and global MCP server/);
  });

  it("counts only connections whose tools are on for this work", async () => {
    const w = await world();
    const base = { repoUrl: null, workspaceId: w.ws.id, agentType: "codex", ownerUserId: null };
    const name = w.assigned.name;
    const assignments = [{ repoId: null }];
    await createConnection(
      { name, providerSlug: "aws", config: { AWS_TOOLS: false }, assignments },
      w.ws.id,
    );
    await createConnection(
      { name, providerSlug: "custom-mcp", config: { command: " " }, assignments },
      w.ws.id,
    );
    const other = await createConnection(
      {
        name,
        providerSlug: "filesystem",
        config: { ROOT_PATH: "/other" },
        assignments: [{ repoId: null, agentTypes: ["claude-code"] }],
      },
      w.ws.id,
    );
    expect(mcpOf(await build(base)).files.command).toBe("npx");
    await expect(
      build({ ...base, settings: { connections: { add: [other.id] } } }),
    ).rejects.toThrow(/connection .* and connection/);
  });

  it("filters other owners and workspaces and omits private labels from failures", async () => {
    const w = await world();
    const base = {
      repoUrl: null,
      workspaceId: w.ws.id,
      agentType: "claude-code",
      ownerUserId: null,
    };
    const name = w.personal.name;
    await createMcpServer({ name, command: "local" }, w.ws.id);
    await createMcpServer({ name, command: "elsewhere" }, (await insertWorkspace()).id);
    const settings = { connections: { add: [w.personal.id] } };
    expect(mcpOf(await build({ ...base, settings })).mine.command).toBe("local");
    await expect(build({ ...base, ownerUserId: w.owner.id, settings })).rejects.toThrow(
      new Error(
        "Duplicate MCP name from global MCP server and connection. Rename one in Connections or turn one off for this work.",
      ),
    );
  });

  it("keeps arbitrary labels and sealed credentials out of the diagnostic", async () => {
    const ws = await insertWorkspace();
    const base = { repoUrl: null, workspaceId: ws.id, agentType: "codex", ownerUserId: null };
    const name = "/path/to/account\nsecond line";
    const server = await createMcpServer({ name, command: "demo" }, ws.id);
    const conn = await createConnection(
      {
        name,
        providerSlug: "pylon",
        config: { PYLON_API_TOKEN: "hidden" },
        assignments: [{ repoId: null }],
      },
      ws.id,
    );
    const decrypt = vi.spyOn(secretService, "decrypt");
    try {
      await expect(build(base)).rejects.toThrow(
        new Error(
          `Duplicate MCP name from global MCP server (${server.id.slice(0, 8)}) and connection (${conn.id.slice(0, 8)}). Rename one in Connections or turn one off for this work.`,
        ),
      );
      expect(decrypt).not.toHaveBeenCalled();
    } finally {
      decrypt.mockRestore();
    }
  });

  it("reserves optio-controller only when issuing a grant and refuses before minting it", async () => {
    const ws = await insertWorkspace();
    const base = {
      repoUrl: null,
      workspaceId: ws.id,
      agentType: "codex",
      ownerUserId: null,
      runId: randomUUID(),
      controllerRunKind: "work-run" as const,
    };
    await createMcpServer({ name: "optio-controller", command: "manual" }, ws.id);
    expect(mcpOf(await build(base))["optio-controller"].command).toBe("manual");
    await expect(build({ ...base, settings: { controllerAccess: "read" } })).rejects.toThrow(
      /and Optio controller/,
    );
    expect(
      await getRedisClient().get(
        controllerGrantKey({ id: base.runId, kind: base.controllerRunKind, access: "read" }),
      ),
    ).toBeNull();
  });
});

describe("buildAgentEnvironment", () => {
  it("gives repo work the global and repo defaults, and work with no repo the global ones", async () => {
    const w = await world();
    const base = { agentType: "claude-code", workspaceId: w.ws.id, ownerUserId: null };

    const repoEnv = await build({ ...base, repoUrl: w.repoUrl });
    const mcp = mcpOf(repoEnv);
    expect(Object.keys(mcp).sort()).toEqual(["db", "docs", "files"]);
    // A connection is served as its provider's MCP server, args filled from its config.
    expect(mcp.files).toMatchObject({ command: "npx" });
    expect(JSON.stringify(mcp.files)).toContain("/data");
    expect(skillPaths(repoEnv)).toEqual([".claude/commands/release.md"]);
    expect(repoEnv.OPTIO_WORK_SETUP_COMMANDS).toBeUndefined();

    const jobEnv = await build({ ...base, repoUrl: null });
    expect(Object.keys(mcpOf(jobEnv)).sort()).toEqual(["docs", "files"]);
  });

  it("keeps private connection notes out of organization suggestions and immune to custom skills", async () => {
    const w = await world();
    const base = {
      repoUrl: null,
      workspaceId: w.ws.id,
      agentType: "codex",
      ownerUserId: w.owner.id,
    };
    const note = await createConnection(
      {
        name: "Acme AWS",
        providerSlug: "aws",
        ownerUserId: w.owner.id,
        config: { AWS_REGION: "us-east-1" },
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const admin = { workspaceId: w.ws.id, userId: null, isAdmin: true };
    const org = await environmentOptions({ ...base, ownerUserId: null }, admin);
    expect(org.catalog.some((e) => e.id === note.id)).toBe(true);
    expect(promptSkills(org, base.agentType).map((s) => s.name)).not.toContain(
      "connection-acme-aws",
    );
    const mine = await environmentOptions(base);
    const token = "$connection-acme-aws";
    const checked = (skills: ReturnType<typeof promptSkills>) =>
      checkPromptKeywords(token, { harness: "codex", delivery: "start", skills })[0];
    expect(checked(promptSkills(mine, base.agentType)).severity).toBe("active");
    const settings = { connections: { remove: [note.id] } };
    expect(checked(promptSkills(mine, base.agentType, settings)).message).toContain(
      "off for this work",
    );
    expect(
      filesOf(await build({ ...base, settings })).some((f) =>
        f.path.includes("connection-acme-aws"),
      ),
    ).toBe(false);

    await createSkill({ name: "connection-acme-aws", prompt: "shadow" }, w.ws.id);
    const files = filesOf(await build(base)).filter((f) =>
      f.path.includes("/connection-acme-aws/"),
    );
    expect(files).toHaveLength(1);
    expect(files[0].content).toContain("aws sts get-caller-identity");
    expect(checked(promptSkills(await environmentOptions(base), base.agentType)).message).toContain(
      "takes precedence",
    );
    expect(
      filesOf(await build({ ...base, settings })).some((f) => f.content.includes("shadow")),
    ).toBe(true);
  });

  it("reserves a connection note even when the custom skill has trailing whitespace", async () => {
    const ws = await insertWorkspace();
    const base = { repoUrl: null, workspaceId: ws.id, agentType: "codex", ownerUserId: null };
    const note = await createConnection(
      { name: "Foo", providerSlug: "aws", config: { AWS_REGION: "us-east-1" } },
      ws.id,
    );
    await createSkill(
      {
        name: "connection-foo ",
        prompt: "Custom instructions",
        layout: "skill-dir",
        files: [{ relativePath: "example.md", content: "Extra instructions" }],
      },
      ws.id,
    );
    const opts = await environmentOptions(base);
    const settings = { connections: { add: [note.id] } };
    const context = {
      harness: base.agentType,
      delivery: "start" as const,
      skills: promptSkills(opts, base.agentType, settings),
    };
    const files = filesOf(await build({ ...base, settings })).filter((f) =>
      f.path.includes("/skills/"),
    );
    expect(files).toHaveLength(1);
    expect(files[0].content).toContain("aws sts get-caller-identity");
    expect(checkPromptKeywords("$connection-foo", context)[0].message).toContain(
      "takes precedence",
    );

    // Without the note, the same mention can load the custom skill.
    const custom = filesOf(await build(base)).find((f) => f.path.endsWith("/SKILL.md"));
    expect(custom?.content).toContain("Custom instructions");
    expect(custom?.content).toContain('name: "connection-foo"');
    expect(
      checkPromptKeywords("$connection-foo", {
        ...context,
        skills: promptSkills(opts, base.agentType),
      })[0].severity,
    ).toBe("active");
  });

  it("omits both ambiguous Codex skills until only one is enabled", async () => {
    const ws = await insertWorkspace();
    const base = { repoUrl: null, workspaceId: ws.id, agentType: "codex", ownerUserId: null };
    const original = await createSkill({ name: "deploy", prompt: "First" }, ws.id);
    await createSkill({ name: "\u00a0deploy ", prompt: "Second" }, ws.id);
    const opts = await environmentOptions(base);
    const settings = { skills: { remove: [original.id] } };
    const files = (env: Env) => filesOf(env).filter((f) => f.path.endsWith("/SKILL.md"));
    expect(files(await build(base))).toHaveLength(0);
    expect(promptSkills(opts, base.agentType)).toContainEqual({
      name: "deploy",
      on: false,
      warning: expect.stringContaining("Multiple custom skills"),
    });
    const single = files(await build({ ...base, settings }));
    expect(single).toHaveLength(1);
    expect(single[0].content).toContain("Second");
    expect(promptSkills(opts, base.agentType, settings)).toContainEqual({
      name: "deploy",
      on: true,
    });
    expect(skillPaths(await build({ ...base, agentType: "claude-code" }))).toHaveLength(2);
  });

  it("disambiguates collisions between enabled notes with the same slug in both setup and the editor", async () => {
    const w = await world();
    const base = { repoUrl: null, workspaceId: w.ws.id, agentType: "codex", ownerUserId: null };
    const make = (name: string) =>
      createConnection({ name, providerSlug: "aws", config: { AWS_REGION: "us-east-1" } }, w.ws.id);
    const a = await make("My AWS");
    const b = await make("My-AWS");
    const opts = await environmentOptions(base);
    const settings = { connections: { add: [a.id, b.id] } };
    const skills = promptSkills(opts, base.agentType, settings);
    const context = { harness: "codex", delivery: "start" as const, skills };
    expect(checkPromptKeywords("$connection-my-aws", context)[0].message).toMatch(
      /Multiple connection/,
    );
    const files = filesOf(await build({ ...base, settings }));
    for (const conn of [a, b]) {
      const name = `connection-my-aws--${conn.id}`;
      const file = files.find((f) => f.path.endsWith(`/skills/${name}/SKILL.md`));
      expect(file?.content).toContain(`# ${conn.name}`);
      expect(checkPromptKeywords(`$${name}`, context)[0].severity).toBe("active");
    }
    const one = promptSkills(opts, base.agentType, { connections: { add: [a.id] } });
    expect(checkPromptKeywords("$connection-my-aws", { ...context, skills: one })[0].severity).toBe(
      "active",
    );
  });

  it("uses the same shortened Codex names in setup and the editor, keeping both IDs after a collision", async () => {
    const ws = await insertWorkspace();
    const base = { repoUrl: null, workspaceId: ws.id, agentType: "codex", ownerUserId: null };
    const common = "x".repeat(53);
    const make = (name: string) =>
      createConnection({ name, providerSlug: "aws", config: { AWS_REGION: "us-east-1" } }, ws.id);
    const a = await make(`${common} East`);
    const b = await make(`${common} West`);
    const oversized = "z".repeat(65);
    await createSkill({ name: oversized, prompt: "too long for Codex" }, ws.id);
    const opts = await environmentOptions(base);
    const single = { connections: { add: [a.id] } };
    const short = `connection-${common}`;
    const files = filesOf(await build({ ...base, settings: single }));
    expect(files.some((f) => f.path.includes(oversized))).toBe(false);
    expect(files.find((f) => f.path.endsWith(`/skills/${short}/SKILL.md`))?.content).toContain(
      `name: ${short}\n`,
    );
    const context = {
      harness: base.agentType,
      delivery: "start" as const,
      skills: promptSkills(opts, base.agentType, single),
    };
    expect(checkPromptKeywords(`$${short}`, context)[0].severity).toBe("active");
    expect(checkPromptKeywords(`$${oversized}`, context)[0].message).toContain("64 characters");

    const settings = { connections: { add: [a.id, b.id] } };
    const both = { ...context, skills: promptSkills(opts, base.agentType, settings) };
    expect(checkPromptKeywords(`$${short}`, both)[0].message).toMatch(/Multiple connection/);
    const notes = filesOf(await build({ ...base, settings }));
    for (const conn of [a, b]) {
      const name = `connection-${common.slice(0, 15)}--${conn.id}`;
      const file = notes.find((f) => f.path.endsWith(`/skills/${name}/SKILL.md`));
      expect(file?.content).toContain(`name: ${name}\n`);
      expect(file?.content).toContain(`# ${conn.name}`);
      expect(checkPromptKeywords(`$${name}`, both)[0].severity).toBe("active");
    }

    const claude = skillPaths(await build({ ...base, agentType: "claude-code", settings }));
    expect(claude).toContain(`.claude/skills/${short}-east/SKILL.md`);
    expect(claude).toContain(`.claude/commands/${oversized}.md`);
  });

  it("isolates Codex skills by run even without MCP servers or a repo", async () => {
    const ws = await insertWorkspace();
    const skill = await createSkill({ name: "deploy", prompt: "Ship it" }, ws.id);
    const base = { agentType: "codex", repoUrl: null, workspaceId: ws.id, ownerUserId: null };
    const env = await build({ ...base, runId: "skill-only" });
    expect(env.OPTIO_CODEX_HOME).toBe("/home/agent/optio/runs/skill-only/codex");
    expect(filesOf(env).map((f) => f.path)).toContain(
      "/opt/optio/runs/skill-only/codex/skills/deploy/SKILL.md",
    );
    const off = await build({
      ...base,
      runId: "other",
      settings: { skills: { remove: [skill.id] } },
    });
    expect(filesOf(off)).toEqual([]);
  });

  it("gives a Codex run the same servers as TOML in a CODEX_HOME under the run's home", async () => {
    const w = await world();
    const runId = "4d1b6c0e-6a2a-4b7e-9a7c-1f2e3d4c5b6a";
    const env = await build({
      agentType: "codex",
      repoUrl: w.repoUrl,
      workspaceId: w.ws.id,
      ownerUserId: null,
      runId,
    });
    expect(Object.keys(mcpOf(env)).sort()).toEqual(["db", "docs", "files"]);
    const files = filesOf(env) as { path: string; content: string; sensitive?: boolean }[];
    const toml = files.find((f) => f.path.endsWith("/config.toml"));
    expect(toml).toBeDefined();
    expect(toml!.sensitive).toBe(true);
    // Named after the run, so a retry lands in the same place.
    expect(toml!.path).toBe(`/opt/optio/runs/${runId}/codex/config.toml`);
    expect(env.OPTIO_CODEX_HOME).toBe(`/home/agent/optio/runs/${runId}/codex`);
    expect(env.OPTIO_RUN_HOME).toBe(`/home/agent/optio/runs/${runId}`);
    for (const name of ["db", "docs", "files"])
      expect(toml!.content).toContain(`[mcp_servers.${name}]`);
    expect(toml!.content).toContain("/data");
    // Codex reads skills from CODEX_HOME/skills. A single-file command
    // skill becomes a skill directory with the frontmatter Codex requires.
    expect(skillPaths(env)).toEqual([]);
    const release = files.find(
      (f) => f.path === `/opt/optio/runs/${runId}/codex/skills/release/SKILL.md`,
    );
    expect(release?.content).toBe(
      [
        "---",
        'name: "release"',
        'description: "The release skill"',
        "---",
        "",
        "How we release",
      ].join("\n"),
    );

    // Without a run id, a random home.
    const anon = await build({
      agentType: "codex",
      repoUrl: w.repoUrl,
      workspaceId: w.ws.id,
      ownerUserId: null,
    });
    expect(anon.OPTIO_RUN_HOME).toMatch(/^\/home\/agent\/optio\/runs\/[0-9a-f]{12}$/);

    // Only the runtimes that read their own file get one; nothing else changes for Claude Code.
    const claude = await build({
      agentType: "claude-code",
      repoUrl: w.repoUrl,
      workspaceId: w.ws.id,
      ownerUserId: null,
      runId,
    });
    expect(filesOf(claude).some((f) => f.path.startsWith("/opt/optio/runs/"))).toBe(false);
    expect(claude.OPTIO_CODEX_HOME).toBeUndefined();
    expect(claude.OPTIO_RUN_HOME).toBeUndefined();
  });

  it("gives Gemini, OpenCode, Copilot and Cursor runs the servers in the file each reads", async () => {
    const w = await world();
    const runId = "7a0f3b2c-1d4e-4f5a-8b6c-9d0e1f2a3b4c";
    const base = { repoUrl: w.repoUrl, workspaceId: w.ws.id, ownerUserId: null, runId };
    type File = { path: string; content: string; sensitive?: boolean; merge?: string };
    const fileAt = (env: Env, path: string) =>
      (filesOf(env) as File[]).find((f) => f.path === path);

    // Gemini: the adapter's own settings (handed in as an extra file at the
    // user settings path) move into the run's home with the servers.
    const geminiEnv = await buildAgentEnvironment({ ...base, agentType: "gemini" }, logger, [
      {
        path: "/home/agent/.gemini/settings.json",
        content: JSON.stringify({ model: { maxSessionTurns: 7 }, telemetry: { enabled: false } }),
      },
      { path: "TASK.md", content: "do it" },
    ]);
    expect(fileAt(geminiEnv, "/home/agent/.gemini/settings.json")).toBeUndefined();
    const settings = fileAt(geminiEnv, `/opt/optio/runs/${runId}/gemini/.gemini/settings.json`)!;
    expect(settings).toBeDefined();
    const gemini = JSON.parse(settings.content);
    expect(gemini.model).toEqual({ maxSessionTurns: 7 });
    expect(gemini.telemetry).toEqual({ enabled: false });
    expect(Object.keys(gemini.mcpServers).sort()).toEqual(["db", "docs", "files"]);
    expect(gemini.mcpServers.files).toMatchObject({ command: "npx", trust: true });
    expect(geminiEnv.OPTIO_GEMINI_HOME).toBe(`/home/agent/optio/runs/${runId}/gemini`);
    expect(geminiEnv.OPTIO_RUN_HOME).toBe(`/home/agent/optio/runs/${runId}`);
    expect(fileAt(geminiEnv, "TASK.md")).toBeDefined();

    // OpenCode: a config file of the run's own, merged by OpenCode after the global one.
    const opencodeEnv = await build({ ...base, agentType: "opencode" });
    const opencode = fileAt(opencodeEnv, `/opt/optio/runs/${runId}/opencode/opencode.json`)!;
    expect(opencode).toBeDefined();
    const oc = JSON.parse(opencode.content);
    expect(Object.keys(oc.mcp).sort()).toEqual(["db", "docs", "files"]);
    expect(oc.mcp.db).toEqual({ type: "local", command: ["db-mcp"], enabled: true });
    expect(oc.mcp.files.command[0]).toBe("npx");
    expect(opencodeEnv.OPTIO_OPENCODE_CONFIG).toBe(
      `/home/agent/optio/runs/${runId}/opencode/opencode.json`,
    );

    // Copilot: an additional MCP config file, every tool of every server on.
    const copilotEnv = await build({ ...base, agentType: "copilot" });
    const copilot = fileAt(copilotEnv, `/opt/optio/runs/${runId}/copilot/mcp-config.json`)!;
    expect(copilot).toBeDefined();
    const cp = JSON.parse(copilot.content).mcpServers;
    expect(Object.keys(cp).sort()).toEqual(["db", "docs", "files"]);
    expect(cp.docs).toEqual({ type: "local", command: "docs-mcp", args: [], tools: ["*"] });
    expect(copilotEnv.OPTIO_COPILOT_MCP_CONFIG).toBe(
      `/home/agent/optio/runs/${runId}/copilot/mcp-config.json`,
    );

    // Cursor: the project's file in the working directory, merged into the repo's own.
    const cursorEnv = await build({ ...base, agentType: "cursor" });
    const cursor = fileAt(cursorEnv, ".cursor/mcp.json")!;
    expect(cursor).toBeDefined();
    expect(cursor.merge).toBe("json");
    expect(Object.keys(JSON.parse(cursor.content).mcpServers).sort()).toEqual([
      "db",
      "docs",
      "files",
    ]);
    expect(cursorEnv.OPTIO_RUN_HOME).toBeUndefined();

    // Every one of them still gets .mcp.json too.
    for (const env of [geminiEnv, opencodeEnv, copilotEnv, cursorEnv])
      expect(Object.keys(mcpOf(env)).sort()).toEqual(["db", "docs", "files"]);
  });

  it("marks a runtime's own file sensitive only when a server carries credentials", async () => {
    const w = await world();
    await createConnection(
      {
        name: "Support Pylon",
        providerSlug: "pylon",
        config: { PYLON_API_TOKEN: "pyl_t", PYLON_API_HOST: "api.eu.usepylon.com" },
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const base = { repoUrl: null, workspaceId: w.ws.id, ownerUserId: null, runId: "r-1" };
    type File = { path: string; sensitive?: boolean; content: string };
    for (const agentType of ["gemini", "opencode", "copilot", "cursor"]) {
      const files = filesOf(await build({ ...base, agentType })) as File[];
      const own = files.find(
        (f) => f.path.startsWith("/opt/optio/runs/") || f.path === ".cursor/mcp.json",
      )!;
      expect(own.sensitive).toBe(true);
      expect(own.content).toContain("pyl_t");
      // The untrusted pod's copy carries no credentials and is not sensitive.
      const untrusted = filesOf(
        await build({ ...base, agentType, connectionSecrets: false }),
      ) as File[];
      const ownUntrusted = untrusted.find(
        (f) => f.path.startsWith("/opt/optio/runs/") || f.path === ".cursor/mcp.json",
      )!;
      expect(ownUntrusted.content).not.toContain("pyl_t");
    }
  });

  it("renders a provider's manifest: templated MCP env, shell env, the note, a sensitive .mcp.json", async () => {
    const w = await world();
    const pylon = await createConnection(
      {
        name: "Support Pylon",
        providerSlug: "pylon",
        config: { PYLON_API_TOKEN: "pyl_t", PYLON_API_HOST: "api.eu.usepylon.com" },
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const aws = await createConnection(
      {
        name: "Acme AWS",
        providerSlug: "aws",
        config: {
          AWS_ACCESS_KEY_ID: "AKIA",
          AWS_SECRET_ACCESS_KEY: "sec",
          AWS_REGION: "eu-west-1",
        },
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const gateway = await createProvider({
      slug: `gateway-${uniq()}`,
      name: "LiteLLM gateway",
      type: "http",
      requiredSecrets: [],
      shellEnv: {
        ANTHROPIC_BASE_URL: "http://litellm:4000",
        GATEWAY_TOKEN: "{{GATEWAY_TOKEN}}",
      },
    });
    await createConnection(
      {
        name: "Gateway",
        providerSlug: gateway.slug,
        config: {},
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const input = {
      agentType: "claude-code",
      repoUrl: null,
      workspaceId: w.ws.id,
      ownerUserId: null,
    };
    const env = await build(input);
    const files = filesOf(env) as { path: string; content: string; sensitive?: boolean }[];
    const mcpFile = files.find((f) => f.path === ".mcp.json")!;
    expect(mcpFile.sensitive).toBe(true);
    const mcp = JSON.parse(mcpFile.content).mcpServers as Record<
      string,
      { command: string; args: string[]; env?: Record<string, string> }
    >;
    expect(mcp["Support Pylon"]).toEqual({
      command: "node",
      args: ["/opt/optio/mcp-bridge.js"],
      env: {
        OPTIO_HTTP_NAME: "Support Pylon",
        OPTIO_HTTP_BASE_URL: "https://api.eu.usepylon.com",
        OPTIO_HTTP_AUTH_VALUE: "Bearer pyl_t",
        OPTIO_HTTP_DESCRIPTION: expect.stringContaining("Pylon"),
      },
    });
    // AWS tools are off until switched on.
    expect(mcp["Acme AWS"]).toBeUndefined();
    expect(files.map((f) => f.path)).toEqual(
      expect.arrayContaining([
        ".claude/skills/connection-support-pylon/SKILL.md",
        ".claude/skills/connection-acme-aws/SKILL.md",
      ]),
    );
    const note = files.find((f) => f.path === ".claude/skills/connection-acme-aws/SKILL.md")!;
    expect(note.content).toContain("name: connection-acme-aws");
    expect(note.content).toContain("aws sts get-caller-identity");

    const shell = await connectionShellEnv(input);
    expect(shell).toEqual({
      AWS_ACCESS_KEY_ID: "AKIA",
      AWS_SECRET_ACCESS_KEY: "sec",
      AWS_REGION: "eu-west-1",
      ANTHROPIC_BASE_URL: "http://litellm:4000",
    });
    // A pod reading untrusted input gets only literal shell env (a gateway
    // base URL), never a value rendered from config or a secret.
    expect(await connectionShellEnv({ ...input, connectionSecrets: false })).toEqual({
      ANTHROPIC_BASE_URL: "http://litellm:4000",
    });
    const untrusted = await build({ ...input, connectionSecrets: false });
    expect(JSON.stringify(filesOf(untrusted))).not.toContain("pyl_t");

    // Tools switched on; shell env switched off.
    await updateConnection(aws.id, { config: { AWS_TOOLS: true }, exportShellEnv: false });
    const env2 = await build(input);
    const mcp2 = JSON.parse(filesOf(env2).find((f) => f.path === ".mcp.json")!.content)
      .mcpServers as Record<string, { command: string; env?: Record<string, string> }>;
    expect(mcp2["Acme AWS"]).toMatchObject({
      command: "uvx",
      env: { AWS_ACCESS_KEY_ID: "AKIA", AWS_REGION: "eu-west-1" },
    });
    expect(await connectionShellEnv(input)).toEqual({
      ANTHROPIC_BASE_URL: "http://litellm:4000",
    });
    expect(pylon.id).toBeDefined();
  });

  it("builds a custom MCP server from the connection's own fields", async () => {
    const w = await world();
    await createConnection(
      {
        name: "my-tools",
        providerSlug: "custom-mcp",
        config: {
          command: "npx",
          args: "-y\n@acme/tools",
          env: "ACME_TOKEN=${{ACME_TOKEN}}\nMODE=prod",
          installCommand: "npm i -g @acme/tools",
        },
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const env = await build({
      agentType: "claude-code",
      repoUrl: null,
      workspaceId: w.ws.id,
      ownerUserId: null,
    });
    const mcp = mcpOf(env) as Record<
      string,
      { command: string; args: string[]; env?: Record<string, string> }
    >;
    expect(mcp["my-tools"]).toEqual({
      command: "npx",
      args: ["-y", "@acme/tools"],
      env: { MODE: "prod" },
    });
    expect(env.OPTIO_MCP_INSTALL_COMMANDS).toContain("npm i -g @acme/tools");
  });

  it("applies the work's settings: added, left out, and its own setup commands", async () => {
    const w = await world();
    const env = await build({
      repoUrl: w.repoUrl,
      agentType: "claude-code",
      workspaceId: w.ws.id,
      ownerUserId: null,
      settings: {
        mcpServers: { add: [w.ofOther.id], remove: [w.global.id] },
        connections: { add: [w.unassigned.id, w.personal.id], remove: [w.assigned.id] },
        skills: { add: [w.otherSkill.id] },
        setupCommands: "npm ci",
      },
    });
    const mcp = mcpOf(env);
    // Organization work never gets someone's personal connection, even when asked.
    expect(Object.keys(mcp).sort()).toEqual(["db", "metrics", "sentry"]);
    expect(mcp.sentry).toMatchObject({ env: { SENTRY_ORG: "acme" } });
    expect(env.OPTIO_MCP_INSTALL_COMMANDS).toBe("npm i -g m");
    expect(skillPaths(env).sort()).toEqual([
      ".claude/commands/release.md",
      ".claude/commands/triage.md",
    ]);
    expect(env.OPTIO_WORK_SETUP_COMMANDS).toBe("npm ci");
  });

  it("lets personal work add its owner's own connection", async () => {
    const w = await world();
    const env = await build({
      repoUrl: null,
      agentType: "claude-code",
      workspaceId: w.ws.id,
      ownerUserId: w.owner.id,
      settings: { connections: { add: [w.personal.id] } },
    });
    expect(Object.keys(mcpOf(env)).sort()).toEqual(["docs", "files", "mine"]);
  });

  it("ignores another workspace's ids", async () => {
    const w = await world();
    const elsewhere = await insertWorkspace();
    const foreign = await createMcpServer({ name: "foreign", command: "x" }, elsewhere.id);
    const env = await build({
      repoUrl: null,
      agentType: "claude-code",
      workspaceId: w.ws.id,
      ownerUserId: null,
      settings: { mcpServers: { add: [foreign.id] } },
    });
    expect(Object.keys(mcpOf(env))).not.toContain("foreign");
  });
});

describe("buildAgentEnvironment — commands and untrusted pods", () => {
  it("a command gets only its setup commands and the files it was handed", async () => {
    const w = await world();
    const env = await buildAgentEnvironment(
      {
        repoUrl: null,
        agentType: null,
        workspaceId: w.ws.id,
        ownerUserId: null,
        settings: { mcpServers: { add: [w.ofOther.id] }, setupCommands: "make deps" },
      },
      logger,
      [{ path: "notes.txt", content: "hi" }],
    );
    expect(filesOf(env)).toEqual([{ path: "notes.txt", content: "hi" }]);
    expect(env.OPTIO_WORK_SETUP_COMMANDS).toBe("make deps");
    expect(env.OPTIO_MCP_INSTALL_COMMANDS).toBeUndefined();
  });

  it("a pod reading untrusted input gets its connections without credentials", async () => {
    const w = await world();
    const env = await build({
      repoUrl: w.repoUrl,
      agentType: "claude-code",
      workspaceId: w.ws.id,
      ownerUserId: null,
      settings: { connections: { add: [w.unassigned.id] } },
      connectionSecrets: false,
    });
    const mcp = mcpOf(env);
    expect(mcp.sentry).toBeDefined();
    expect(mcp.sentry).not.toHaveProperty("env");
  });
});

describe("connectionShellEnv", () => {
  const base = (workspaceId: string) => ({
    agentType: "claude-code",
    repoUrl: null,
    workspaceId,
    ownerUserId: null,
  });

  it("gives an untrusted pod only literal endpoint base URLs, never other names or credentials", async () => {
    const w = await world();
    const gateway = await createProvider({
      slug: `gateway-${uniq()}`,
      name: "Gateway",
      type: "http",
      requiredSecrets: [],
      shellEnv: {
        ANTHROPIC_BASE_URL: "http://litellm:4000",
        OPENAI_BASE_URL: "http://litellm:4000/v1",
        GOOGLE_GEMINI_BASE_URL: "http://gemini:4000",
        OPENCODE_BASE_URL: "http://litellm:4000/v1",
        OPENCODE_MODEL: "coding-router",
        GEMINI_CLI_TRUST_WORKSPACE: "true",
        GATEWAY_TOKEN: "literal-token",
        AWS_SECRET_ACCESS_KEY: "literal-secret",
        MODEL_NAME: "coding-router",
      },
    });
    const conn = await createConnection(
      {
        name: "Gateway",
        providerSlug: gateway.slug,
        config: {},
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const input = base(w.ws.id);
    expect(await connectionShellEnv(input)).toEqual({
      ANTHROPIC_BASE_URL: "http://litellm:4000",
      OPENAI_BASE_URL: "http://litellm:4000/v1",
      GOOGLE_GEMINI_BASE_URL: "http://gemini:4000",
      OPENCODE_BASE_URL: "http://litellm:4000/v1",
      OPENCODE_MODEL: "coding-router",
      GEMINI_CLI_TRUST_WORKSPACE: "true",
      GATEWAY_TOKEN: "literal-token",
      AWS_SECRET_ACCESS_KEY: "literal-secret",
      MODEL_NAME: "coding-router",
    });
    expect(await connectionShellEnv({ ...input, connectionSecrets: false })).toEqual({
      ANTHROPIC_BASE_URL: "http://litellm:4000",
      OPENAI_BASE_URL: "http://litellm:4000/v1",
      GOOGLE_GEMINI_BASE_URL: "http://gemini:4000",
      OPENCODE_BASE_URL: "http://litellm:4000/v1",
      OPENCODE_MODEL: "coding-router",
      GEMINI_CLI_TRUST_WORKSPACE: "true",
    });
    // Switching the connection's shell env off exports nothing in either mode.
    await updateConnection(conn.id, { exportShellEnv: false });
    expect(await connectionShellEnv(input)).toEqual({});
    expect(await connectionShellEnv({ ...input, connectionSecrets: false })).toEqual({});
  });

  it("keeps templated values out of an untrusted pod, including mixed values, while rendering them trusted", async () => {
    const w = await world();
    const gateway = await createProvider({
      slug: `templated-${uniq()}`,
      name: "Templated gateway",
      type: "http",
      requiredSecrets: [],
      configSchema: {
        type: "object",
        properties: {
          GATEWAY_URL: { type: "string" },
          TOKEN: { type: "string", format: "secret" },
          MODEL: { type: "string" },
          TRUST: { type: "string" },
        },
      },
      shellEnv: {
        ANTHROPIC_BASE_URL: "{{GATEWAY_URL}}",
        OPENAI_BASE_URL: "Bearer {{TOKEN}}",
        OPENCODE_BASE_URL: "http://host/{{",
        OPENCODE_MODEL: "{{MODEL}}",
        GEMINI_CLI_TRUST_WORKSPACE: "{{TRUST}}",
      },
    });
    await createConnection(
      {
        name: "Templated gateway",
        providerSlug: gateway.slug,
        config: {
          GATEWAY_URL: "http://gw:4000",
          TOKEN: "secret-token",
          MODEL: "coding-router",
          TRUST: "true",
        },
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const input = base(w.ws.id);
    expect(await connectionShellEnv(input)).toEqual({
      ANTHROPIC_BASE_URL: "http://gw:4000",
      OPENAI_BASE_URL: "Bearer secret-token",
      OPENCODE_BASE_URL: "http://host/{{",
      OPENCODE_MODEL: "coding-router",
      GEMINI_CLI_TRUST_WORKSPACE: "true",
    });
    expect(await connectionShellEnv({ ...input, connectionSecrets: false })).toEqual({});
  });

  it("withholds untrusted base URLs with credentials, a query string, or a non-http scheme", async () => {
    const w = await world();
    const gateway = await createProvider({
      slug: `base-urls-${uniq()}`,
      name: "Base URL gateway",
      type: "http",
      requiredSecrets: [],
      shellEnv: {
        ANTHROPIC_BASE_URL: "http://user:pass@litellm:4000",
        OPENAI_BASE_URL: "https://litellm:4000/v1?team=a#top",
        GOOGLE_GEMINI_BASE_URL: "ftp://litellm:4000",
        OPENCODE_BASE_URL: "http://litellm:4000/v1",
        OPENCODE_MODEL: "coding-router",
        GEMINI_CLI_TRUST_WORKSPACE: "true",
      },
    });
    await createConnection(
      {
        name: "Base URL gateway",
        providerSlug: gateway.slug,
        config: {},
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const input = base(w.ws.id);
    // Trusted pods keep their previous literal behavior.
    expect(await connectionShellEnv(input)).toEqual({
      ANTHROPIC_BASE_URL: "http://user:pass@litellm:4000",
      OPENAI_BASE_URL: "https://litellm:4000/v1?team=a#top",
      GOOGLE_GEMINI_BASE_URL: "ftp://litellm:4000",
      OPENCODE_BASE_URL: "http://litellm:4000/v1",
      OPENCODE_MODEL: "coding-router",
      GEMINI_CLI_TRUST_WORKSPACE: "true",
    });
    expect(await connectionShellEnv({ ...input, connectionSecrets: false })).toEqual({
      OPENCODE_BASE_URL: "http://litellm:4000/v1",
      OPENCODE_MODEL: "coding-router",
      GEMINI_CLI_TRUST_WORKSPACE: "true",
    });
  });

  it("withholds an untrusted base URL carrying a query secret but keeps a fragment", async () => {
    const w = await insertWorkspace();
    const gateway = await createProvider({
      slug: `query-${uniq()}`,
      name: "Query gateway",
      type: "http",
      requiredSecrets: [],
      shellEnv: {
        ANTHROPIC_BASE_URL: "https://gw:4000/v1?api_key=secret",
        GOOGLE_GEMINI_BASE_URL: "https://gw:4000/v1#frag",
        OPENCODE_MODEL: "coding-router",
      },
    });
    await createConnection(
      {
        name: "Query gateway",
        providerSlug: gateway.slug,
        config: {},
        assignments: [{ repoId: null }],
      },
      w.id,
    );
    const input = base(w.id);
    expect(await connectionShellEnv(input)).toEqual({
      ANTHROPIC_BASE_URL: "https://gw:4000/v1?api_key=secret",
      GOOGLE_GEMINI_BASE_URL: "https://gw:4000/v1#frag",
      OPENCODE_MODEL: "coding-router",
    });
    expect(await connectionShellEnv({ ...input, connectionSecrets: false })).toEqual({
      GOOGLE_GEMINI_BASE_URL: "https://gw:4000/v1#frag",
      OPENCODE_MODEL: "coding-router",
    });
  });

  it("trims untrusted literal values before exporting them", async () => {
    const w = await insertWorkspace();
    const gateway = await createProvider({
      slug: `trim-${uniq()}`,
      name: "Trim gateway",
      type: "http",
      requiredSecrets: [],
      shellEnv: {
        ANTHROPIC_BASE_URL: "  https://gw:4000/v1  ",
        OPENCODE_MODEL: "  coding-router  ",
        GEMINI_CLI_TRUST_WORKSPACE: " true ",
      },
    });
    await createConnection(
      {
        name: "Trim gateway",
        providerSlug: gateway.slug,
        config: {},
        assignments: [{ repoId: null }],
      },
      w.id,
    );
    expect(await connectionShellEnv({ ...base(w.id), connectionSecrets: false })).toEqual({
      ANTHROPIC_BASE_URL: "https://gw:4000/v1",
      OPENCODE_MODEL: "coding-router",
      GEMINI_CLI_TRUST_WORKSPACE: "true",
    });
  });

  it("allows only valid GEMINI_CLI_TRUST_WORKSPACE and OPENCODE_MODEL literals untrusted", async () => {
    for (const [trust, model] of [
      ["true", "coding-router"],
      ["false", "litellm/coding-router_v2:free"],
    ] as const) {
      const ws = await insertWorkspace();
      const gateway = await createProvider({
        slug: `names-ok-${uniq()}`,
        name: "Names gateway",
        type: "http",
        requiredSecrets: [],
        shellEnv: {
          GEMINI_CLI_TRUST_WORKSPACE: trust,
          OPENCODE_MODEL: model,
        },
      });
      await createConnection(
        {
          name: "Names gateway",
          providerSlug: gateway.slug,
          config: {},
          assignments: [{ repoId: null }],
        },
        ws.id,
      );
      expect(await connectionShellEnv({ ...base(ws.id), connectionSecrets: false })).toEqual({
        GEMINI_CLI_TRUST_WORKSPACE: trust,
        OPENCODE_MODEL: model,
      });
    }

    for (const trust of ["TRUE", "yes", "1", '"true"', "tr ue", "$(id)", "ghp_abcdef123456"]) {
      const ws = await insertWorkspace();
      const gateway = await createProvider({
        slug: `trust-bad-${uniq()}`,
        name: "Trust gateway",
        type: "http",
        requiredSecrets: [],
        shellEnv: {
          GEMINI_CLI_TRUST_WORKSPACE: trust,
          OPENCODE_MODEL: "coding-router",
        },
      });
      await createConnection(
        {
          name: "Trust gateway",
          providerSlug: gateway.slug,
          config: {},
          assignments: [{ repoId: null }],
        },
        ws.id,
      );
      expect(await connectionShellEnv({ ...base(ws.id), connectionSecrets: false })).toEqual({
        OPENCODE_MODEL: "coding-router",
      });
    }

    for (const model of [
      "coding router",
      '"coding-router"',
      "'coding-router'",
      "model=evil",
      "$(id)",
      "Bearer sk-live-token",
      "sk-live-token=",
      "model$var",
      "-leading",
      "",
    ]) {
      const ws = await insertWorkspace();
      const gateway = await createProvider({
        slug: `model-bad-${uniq()}`,
        name: "Model gateway",
        type: "http",
        requiredSecrets: [],
        shellEnv: {
          GEMINI_CLI_TRUST_WORKSPACE: "true",
          OPENCODE_MODEL: model,
        },
      });
      await createConnection(
        {
          name: "Model gateway",
          providerSlug: gateway.slug,
          config: {},
          assignments: [{ repoId: null }],
        },
        ws.id,
      );
      expect(await connectionShellEnv({ ...base(ws.id), connectionSecrets: false })).toEqual({
        GEMINI_CLI_TRUST_WORKSPACE: "true",
      });
    }
  });

  it("withholds untrusted base URLs that do not parse as URLs", async () => {
    const w = await world();
    const gateway = await createProvider({
      slug: `bad-urls-${uniq()}`,
      name: "Bad URL gateway",
      type: "http",
      requiredSecrets: [],
      shellEnv: {
        ANTHROPIC_BASE_URL: "not a url",
        OPENAI_BASE_URL: "/relative/v1",
        GOOGLE_GEMINI_BASE_URL: "litellm:4000",
        OPENCODE_BASE_URL: "http://",
      },
    });
    await createConnection(
      {
        name: "Bad URL gateway",
        providerSlug: gateway.slug,
        config: {},
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const input = base(w.ws.id);
    expect(await connectionShellEnv({ ...input, connectionSecrets: false })).toEqual({});
  });

  it("drops empty literals in both modes and whitespace-only literals untrusted", async () => {
    const w = await world();
    const gateway = await createProvider({
      slug: `blank-${uniq()}`,
      name: "Blank gateway",
      type: "http",
      requiredSecrets: [],
      shellEnv: {
        ANTHROPIC_BASE_URL: "",
        OPENAI_BASE_URL: "   ",
        GOOGLE_GEMINI_BASE_URL: "http://litellm:4000",
        OPENCODE_BASE_URL: "http://litellm:4000/v1",
        OPENCODE_MODEL: "",
        GEMINI_CLI_TRUST_WORKSPACE: "  ",
      },
    });
    await createConnection(
      {
        name: "Blank gateway",
        providerSlug: gateway.slug,
        config: {},
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const input = base(w.ws.id);
    // The trusted path's renderEnvTemplates drops empty literals; it keeps
    // whitespace-only values as they are (unchanged here).
    expect(await connectionShellEnv(input)).toEqual({
      OPENAI_BASE_URL: "   ",
      GOOGLE_GEMINI_BASE_URL: "http://litellm:4000",
      OPENCODE_BASE_URL: "http://litellm:4000/v1",
      GEMINI_CLI_TRUST_WORKSPACE: "  ",
    });
    expect(await connectionShellEnv({ ...input, connectionSecrets: false })).toEqual({
      GOOGLE_GEMINI_BASE_URL: "http://litellm:4000",
      OPENCODE_BASE_URL: "http://litellm:4000/v1",
    });
  });

  it("skips reserved and invalid env names in both modes", async () => {
    const w = await world();
    const slug = `raw-${uniq()}`;
    await db.insert(connectionProviders).values({
      slug,
      name: "Raw provider",
      shellEnv: {
        ANTHROPIC_BASE_URL: "http://litellm:4000",
        ANTHROPIC_API_KEY: "sk-ant-literal",
        PATH: "/evil",
        OPTIO_SHELL_ENV_TEST: "evil",
        "BAD-NAME": "x",
      },
      workspaceId: w.ws.id,
    });
    await createConnection(
      {
        name: "Raw gateway",
        providerSlug: slug,
        config: {},
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const input = base(w.ws.id);
    expect(await connectionShellEnv(input)).toEqual({
      ANTHROPIC_BASE_URL: "http://litellm:4000",
    });
    expect(await connectionShellEnv({ ...input, connectionSecrets: false })).toEqual({
      ANTHROPIC_BASE_URL: "http://litellm:4000",
    });
  });

  it("merges multiple connections in the same order (later wins) for trusted and untrusted work", async () => {
    const w = await world();
    const first = await createProvider({
      slug: `first-${uniq()}`,
      name: "First",
      type: "http",
      requiredSecrets: [],
      shellEnv: { ANTHROPIC_BASE_URL: "http://first:4000", GATEWAY_TOKEN: "first-token" },
    });
    const second = await createProvider({
      slug: `second-${uniq()}`,
      name: "Second",
      type: "http",
      requiredSecrets: [],
      shellEnv: { ANTHROPIC_BASE_URL: "http://second:4000", GATEWAY_TOKEN: "second-token" },
    });
    await createConnection(
      {
        name: "First",
        providerSlug: first.slug,
        config: {},
        assignments: [{ repoId: null }],
      },
      w.ws.id,
    );
    const added = await createConnection(
      { name: "Second", providerSlug: second.slug, config: {} },
      w.ws.id,
    );
    const input = {
      ...base(w.ws.id),
      settings: { connections: { add: [added.id] } },
    };
    expect(await connectionShellEnv(input)).toEqual({
      ANTHROPIC_BASE_URL: "http://second:4000",
      GATEWAY_TOKEN: "second-token",
    });
    expect(await connectionShellEnv({ ...input, connectionSecrets: false })).toEqual({
      ANTHROPIC_BASE_URL: "http://second:4000",
    });
  });
});

describe("environmentOptions", () => {
  it("lists what the work could get, the defaults marked and first", async () => {
    const w = await world();
    const options = await environmentOptions({
      repoUrl: w.repoUrl,
      agentType: "claude-code",
      workspaceId: w.ws.id,
      ownerUserId: null,
    });
    const pick = (items: { name: string; default: boolean; scope: string }[]) =>
      items.map((i) => [i.name, i.default, i.scope]);
    expect(pick(options.mcpServers)).toEqual([
      ["db", true, "repo"],
      ["docs", true, "global"],
      ["metrics", false, "other repo"],
    ]);
    // Someone's personal connection isn't offered to organization work.
    expect(pick(options.connections)).toEqual([
      ["files", true, "assigned"],
      ["sentry", false, "workspace"],
    ]);
    expect(pick(options.skills)).toEqual([
      ["release", true, "global"],
      ["triage", false, "other repo"],
    ]);
    // An unregistered repo has no settings of its own to start from.
    expect(options.repo).toBeNull();

    const mine = await environmentOptions({
      repoUrl: null,
      agentType: "claude-code",
      workspaceId: w.ws.id,
      ownerUserId: w.owner.id,
    });
    expect(mine.connections.map((c) => c.name)).toContain("mine");
  });
});
