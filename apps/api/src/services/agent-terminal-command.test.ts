import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { agentTerminalCommand, terminalReader } from "./agent-terminal-command.js";
import { agentTerminalEnabled } from "./agent-terminal.js";

describe("native pod terminals", () => {
  it("is opt-in and only available to active repository conversations on supported CLIs", () => {
    const repo = {
      state: "active" as const,
      agentRuntime: "codex",
      repoUrl: "https://github.com/example/app",
      assistant: false,
    };
    try {
      vi.stubEnv("OPTIO_AGENT_TERMINAL", "false");
      expect(agentTerminalEnabled(repo)).toBe(false);
      vi.stubEnv("OPTIO_AGENT_TERMINAL", "true");
      expect(agentTerminalEnabled(repo)).toBe(true);
      expect(agentTerminalEnabled({ ...repo, agentRuntime: "claude-code" })).toBe(true);
      expect(agentTerminalEnabled({ ...repo, agentRuntime: "gemini" })).toBe(false);
      expect(agentTerminalEnabled({ ...repo, state: "ended" })).toBe(false);
      expect(agentTerminalEnabled({ ...repo, repoUrl: "" })).toBe(false);
      expect(agentTerminalEnabled({ ...repo, assistant: true })).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each(["codex", "claude-code"])(
    "runs %s interactively with a private stdin login and literal prompt",
    (runtime) => {
      const id = randomUUID();
      const command = agentTerminalCommand(
        runtime,
        {
          OPTIO_PROMPT: "$(echo private-prompt)",
          OPENAI_API_KEY: "private-secret",
          OPTIO_CODEX_MODEL: "gpt-6.3-astra",
          OPTIO_CLAUDE_MODEL: "sonnet",
        },
        id,
        12,
      ).join("\n");
      expect(command).not.toMatch(/private-secret|private-prompt/);
      expect(command).toContain("OPTIO_PTY_MAX_TURNS=12");
      const script = Buffer.from(
        command.match(/printf '%s' '([a-zA-Z0-9+/=]+)' \| base64/)![1],
        "base64",
      ).toString();
      expect(script).toContain('-- "$OPTIO_PROMPT"');
      expect(script).not.toMatch(/--print|codex exec/);
      expect(script).toContain(
        runtime === "codex"
          ? "--dangerously-bypass-approvals-and-sandbox"
          : "--dangerously-skip-permissions",
      );
      if (runtime === "codex") {
        expect(command).toContain("codex login --with-api-key");
        expect(script).toContain("gpt-6.3-astra");
      } else {
        expect(script).toContain("--session-id " + id);
        expect(script).toContain("OPTIO_PTY_STOP");
        expect(script).toContain("OPTIO_PTY_BLOCKED");
      }
    },
  );
  it.each(["codex", "claude-code"])(
    "answers the first-run questions of %s before it starts, so a turn never waits on them",
    (runtime) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-home-")));
      try {
        const bin = join(dir, "bin");
        const checkout = join(dir, 'repo "quoted"');
        for (const d of [bin, checkout, join(dir, "codex")]) mkdirSync(d);
        for (const name of ["tmux", "codex"])
          writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
        const servers = '[mcp_servers.docs]\ncommand = "docs"';
        writeFileSync(join(dir, "codex/config.toml"), servers);
        // Everything but the supervisor, which would launch the real CLI.
        const script = agentTerminalCommand(runtime, {}, randomUUID(), 12).slice(0, -1).join("\n");
        const key = "sk-ant-private-0123456789abcdefghij";
        const result = spawnSync("bash", ["-c", script], {
          cwd: checkout,
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            OPTIO_RUN_DIR: dir,
            ...(runtime === "codex" ? {} : { ANTHROPIC_API_KEY: key }),
          },
          encoding: "utf8",
        });
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        if (runtime === "codex") {
          expect(readFileSync(join(dir, "codex/config.toml"), "utf8")).toBe(
            `${servers}\n[projects.${JSON.stringify(checkout)}]\ntrust_level = "trusted"\n`,
          );
        } else {
          const saved = readFileSync(join(dir, "claude/.claude.json"), "utf8");
          expect(saved).not.toContain(key);
          expect(JSON.parse(saved)).toEqual({
            hasCompletedOnboarding: true,
            bypassPermissionsModeAccepted: true,
            projects: { [checkout]: { hasTrustDialogAccepted: true } },
            customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
          });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it("accepts a successful receipt only after terminal readiness and clean exit", async () => {
    const frame = vi.fn();
    const state = vi.fn();
    const reader = terminalReader(state, frame);
    for (const type of [
      "working",
      "needs_input",
      "stalled",
      "working",
      "tool_use",
      "tool_result",
      "text",
    ]) {
      await reader.line(
        JSON.stringify({ type, text: type === "text" ? "Hello" : "sensitive", secret: "never" }),
      );
    }
    expect(state.mock.calls.flat()).toEqual(["working", "needs_input", "stalled", "working"]);
    expect(frame.mock.calls.flat()).toEqual([
      { type: "tool_use", content: "Running a tool" },
      { type: "tool_result", content: "Tool returned a result" },
      { type: "text", content: "Hello\n" },
    ]);
    expect(reader.finish(0).success).toBe(false);
    await reader.line(
      JSON.stringify({
        type: "done",
        model: "gpt-6.3-astra",
        inputTokens: 300,
        outputTokens: 20,
        costUsd: 900,
      }),
    );
    expect(reader.finish(1).success).toBe(false);
    expect(reader.finish(0)).toMatchObject({
      success: true,
      costBasis: "estimated",
      inputTokens: 300,
      outputTokens: 20,
    });
    expect(reader.finish(0).costUsd).toBeLessThan(1);
    await expect(reader.line('{"type":"done"}')).rejects.toThrow();
  });
  it("never treats unstructured terminal output, forged cost or silence as success", async () => {
    const reader = terminalReader(vi.fn(), vi.fn());
    await expect(reader.line("Sensitive prompt")).rejects.toThrow("Invalid agent terminal event.");
    await reader.line('{"type":"done","costUsd":900}');
    expect(reader.finish(0).success).toBe(false);
    expect(reader.finish(0).costUsd).toBeUndefined();
  });
});
