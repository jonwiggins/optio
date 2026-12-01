import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPooledAgentCommand } from "./pooled-agent-command.js";

const opts = { maxTurns: 10, label: "job" };
const runLine = (env: Record<string, string>) =>
  buildPooledAgentCommand("opencode", env, opts).find((l) => l.includes("opencode run"));

describe("buildPooledAgentCommand — opencode", () => {
  it("closes stdin so `opencode run` does not wait for EOF on the exec pipe", () => {
    expect(runLine({ OPTIO_PROMPT: "hi" })).toBe(
      'opencode run --format json "$OPTIO_PROMPT" </dev/null',
    );
  });

  it("passes the model and agent as flags", () => {
    expect(
      runLine({
        OPTIO_PROMPT: "hi",
        OPTIO_OPENCODE_MODEL: "openai/gpt-4.1",
        OPTIO_OPENCODE_AGENT: "build",
      }),
    ).toBe(
      `opencode run --format json --model 'openai/gpt-4.1' --agent 'build' "$OPTIO_PROMPT" </dev/null`,
    );
  });
});

describe("buildPooledAgentCommand — codex", () => {
  it("signs in through a picked app-server instead of a key", () => {
    const lines = buildPooledAgentCommand(
      "codex",
      {
        OPTIO_PROMPT: "hi",
        OPTIO_CODEX_AUTH_MODE: "app-server",
        OPTIO_CODEX_APP_SERVER_URL: "http://as:1455",
      },
      opts,
    );
    expect(lines.find((l) => l.startsWith("codex exec"))).toContain(
      "--app-server 'http://as:1455'",
    );
  });

  it("passes no app-server flag otherwise", () => {
    const lines = buildPooledAgentCommand("codex", { OPTIO_PROMPT: "hi" }, opts);
    expect(lines.find((l) => l.startsWith("codex exec"))).not.toContain("--app-server");
  });

  // `codex exec` signs in with CODEX_API_KEY and ignores OPENAI_API_KEY, the
  // name the key is stored and injected under (#862). Runs the generated
  // lines in a shell with a stand-in `codex` that records what it was given.
  const keyCodexSees = (env: Record<string, string>): string => {
    const tmp = mkdtempSync(join(tmpdir(), "optio-codex-key-"));
    try {
      const out = join(tmp, "key");
      writeFileSync(
        join(tmp, "codex"),
        '#!/usr/bin/env bash\nprintf \'%s\' "${CODEX_API_KEY-unset}" > "$OPTIO_TEST_KEY_FILE"\n',
        { mode: 0o755 },
      );
      const lines = buildPooledAgentCommand("codex", { OPTIO_PROMPT: "hi", ...env }, opts);
      const result = spawnSync("bash", ["-c", ["set -e", ...lines].join("\n")], {
        env: {
          PATH: `${tmp}:${process.env.PATH}`,
          OPTIO_TEST_KEY_FILE: out,
          OPTIO_PROMPT: "hi",
          ...env,
        },
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      return readFileSync(out, "utf8");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  it("hands Codex the stored OpenAI key as CODEX_API_KEY", () => {
    // What pooledAgentEnv produces for a Job, an agent turn or a session:
    // the key and no auth mode.
    expect(keyCodexSees({ OPENAI_API_KEY: "sk-stored" })).toBe("sk-stored");
    expect(keyCodexSees({ OPENAI_API_KEY: "sk-stored", OPTIO_CODEX_AUTH_MODE: "api-key" })).toBe(
      "sk-stored",
    );
  });

  it("keeps a CODEX_API_KEY the work set itself, and sets none without a key", () => {
    expect(keyCodexSees({ OPENAI_API_KEY: "sk-stored", CODEX_API_KEY: "sk-own" })).toBe("sk-own");
    expect(keyCodexSees({})).toBe("unset");
  });

  it("does not sign a Bedrock or app-server run in with a stray OpenAI key", () => {
    expect(keyCodexSees({ OPENAI_API_KEY: "sk-stored", OPTIO_CODEX_AUTH_MODE: "bedrock" })).toBe(
      "unset",
    );
    expect(
      keyCodexSees({
        OPENAI_API_KEY: "sk-stored",
        OPTIO_CODEX_AUTH_MODE: "app-server",
        OPTIO_CODEX_APP_SERVER_URL: "http://as:1455",
      }),
    ).toBe("unset");
  });
});

describe("buildPooledAgentCommand — each runtime's MCP config", () => {
  const home = "/home/agent/optio/runs/r1";

  it("Gemini runs in the run's own home", () => {
    const script = buildPooledAgentCommand("gemini", { OPTIO_PROMPT: "hi" }, opts).join("\n");
    expect(script).toContain('export GEMINI_CLI_HOME="$OPTIO_GEMINI_HOME"');
    expect(script).toContain("--output-format stream-json");
    expect(script.indexOf("GEMINI_CLI_HOME")).toBeLessThan(script.indexOf("gemini -p"));
  });

  it("OpenCode reads the run's own config", () => {
    const script = buildPooledAgentCommand("opencode", { OPTIO_PROMPT: "hi" }, opts).join("\n");
    expect(script).toContain('export OPENCODE_CONFIG="$OPTIO_OPENCODE_CONFIG"');
    expect(script.indexOf("OPENCODE_CONFIG")).toBeLessThan(script.indexOf("opencode run"));
  });

  it("Copilot is handed the run's MCP config file, only when it has one", () => {
    const flags = (env: Record<string, string>) =>
      buildPooledAgentCommand("copilot", env, opts).find((l) => l.includes("--output-format json"));
    expect(flags({ OPTIO_PROMPT: "hi" })).not.toContain("--additional-mcp-config");
    expect(
      flags({ OPTIO_PROMPT: "hi", OPTIO_COPILOT_MCP_CONFIG: `${home}/copilot/mcp-config.json` }),
    ).toContain(`--additional-mcp-config '@${home}/copilot/mcp-config.json'`);
  });

  it("Cursor approves the run's MCP servers up front", () => {
    const line = buildPooledAgentCommand("cursor", { OPTIO_PROMPT: "hi" }, opts).find((l) =>
      l.startsWith("cursor-agent"),
    );
    expect(line).toContain("--approve-mcps");
  });
});
