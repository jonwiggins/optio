import { describe, it, expect } from "vitest";
import { agentOptionsEnv } from "./agent-options-env.js";
import { buildPooledAgentCommand, codexModelFlags } from "./pooled-agent-command.js";

describe("agentOptionsEnv", () => {
  it("maps Claude Code options onto model, context window, and settings JSON", () => {
    const env = agentOptionsEnv("claude-code", {
      claudeModel: "claude-opus-4-8",
      claudeContextWindow: "1m",
      claudeEffort: "medium",
    });
    expect(env.OPTIO_CLAUDE_MODEL).toBe("claude-opus-4-8");
    expect(env.OPTIO_CLAUDE_CONTEXT_WINDOW).toBe("1m");
    expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe("medium");
    expect(JSON.parse(env.OPTIO_CLAUDE_SETTINGS_JSON)).toEqual({ effortLevel: "medium" });
  });

  it("falls back to the legacy model column when options carry no model", () => {
    expect(agentOptionsEnv("claude-code", null, "sonnet").OPTIO_CLAUDE_MODEL).toBe("sonnet");
    expect(agentOptionsEnv("claude-code", { claudeEffort: "low" }, "haiku")).toMatchObject({
      OPTIO_CLAUDE_MODEL: "haiku",
    });
  });

  it("prefers the options' model over the legacy column and ignores blanks", () => {
    const env = agentOptionsEnv("claude-code", { claudeModel: "opus", claudeEffort: "" }, "sonnet");
    expect(env.OPTIO_CLAUDE_MODEL).toBe("opus");
    expect(env.OPTIO_CLAUDE_SETTINGS_JSON).toBeUndefined();
  });

  it("emits nothing for empty options", () => {
    expect(agentOptionsEnv("claude-code", {})).toEqual({});
    expect(agentOptionsEnv("gemini", null)).toEqual({});
  });

  it("maps the other runtimes onto their own env names", () => {
    expect(agentOptionsEnv("copilot", { copilotModel: "gpt-5", copilotEffort: "high" })).toEqual({
      COPILOT_MODEL: "gpt-5",
      COPILOT_EFFORT: "high",
    });
    // Codex shares Copilot's columns but has its own env names.
    expect(agentOptionsEnv("codex", { copilotModel: "gpt-5-codex" })).toEqual({
      OPTIO_CODEX_MODEL: "gpt-5-codex",
    });
    expect(
      agentOptionsEnv("codex", { copilotModel: "gpt-5.6-sol", copilotEffort: "xhigh" }),
    ).toEqual({ OPTIO_CODEX_MODEL: "gpt-5.6-sol", OPTIO_CODEX_EFFORT: "xhigh" });
    expect(
      agentOptionsEnv("opencode", {
        opencodeModel: "anthropic/claude-sonnet-4",
        opencodeAgent: "plan",
      }),
    ).toEqual({ OPTIO_OPENCODE_MODEL: "anthropic/claude-sonnet-4", OPTIO_OPENCODE_AGENT: "plan" });
    expect(
      agentOptionsEnv("gemini", { geminiModel: "gemini-2.5-pro", geminiApprovalMode: "auto_edit" }),
    ).toEqual({ OPTIO_GEMINI_MODEL: "gemini-2.5-pro", OPTIO_GEMINI_APPROVAL_MODE: "auto_edit" });
    expect(agentOptionsEnv("cursor", { cursorModel: "auto" })).toEqual({
      OPTIO_CURSOR_MODEL: "auto",
    });
  });
});

describe("buildPooledAgentCommand", () => {
  const opts = { maxTurns: 10, label: "test run" };

  it("passes Claude settings as a --settings JSON flag next to --model", () => {
    const cmds = buildPooledAgentCommand(
      "claude-code",
      agentOptionsEnv("claude-code", {
        claudeModel: "opus",
        claudeContextWindow: "1m",
        claudeEffort: "high",
      }),
      opts,
    );
    const last = cmds[cmds.length - 1];
    expect(last).toContain("--model 'opus[1m]'");
    expect(last).toContain(`--settings '{"effortLevel":"high"}'`);
    expect(cmds.join("\n")).toContain("--max-turns 10");
  });

  it("leaves the flag line empty when nothing is set", () => {
    const cmds = buildPooledAgentCommand("claude-code", {}, opts);
    expect(cmds[cmds.length - 1]).toBe("");
  });

  it("adds --effort, --agent, and --approval-mode for the other runtimes", () => {
    expect(
      buildPooledAgentCommand(
        "copilot",
        { COPILOT_MODEL: "gpt-5", COPILOT_EFFORT: "low" },
        opts,
      ).join("\n"),
    ).toContain(`--model 'gpt-5' --effort 'low'`);
    expect(
      buildPooledAgentCommand("opencode", { OPTIO_OPENCODE_AGENT: "plan" }, opts).join("\n"),
    ).toContain(`--agent 'plan'`);
    expect(
      buildPooledAgentCommand("gemini", { OPTIO_GEMINI_APPROVAL_MODE: "yolo" }, opts).join("\n"),
    ).toContain(`gemini --approval-mode 'yolo' -p`);
  });

  it("labels the echo line with the caller's label", () => {
    expect(buildPooledAgentCommand("codex", {}, opts)[0]).toContain("Running test run (Codex)");
  });

  it("passes Persistent through the pod's Codex reasoning effort option", () => {
    const env = agentOptionsEnv("codex", {
      copilotModel: "gpt-6.3-astra",
      copilotEffort: "persistent",
    });
    expect(buildPooledAgentCommand("codex", env, opts).at(-1)).toContain(
      `-m 'gpt-6.3-astra' -c 'model_reasoning_effort="persistent"'`,
    );
  });

  it("passes Codex its model and reasoning effort", () => {
    const env = agentOptionsEnv("codex", { copilotModel: "gpt-5.6-sol", copilotEffort: "high" });
    const lines = buildPooledAgentCommand("codex", env, opts);
    expect(lines.at(-1)).toBe(
      `codex exec --dangerously-bypass-approvals-and-sandbox -m 'gpt-5.6-sol' -c 'model_reasoning_effort="high"' "$OPTIO_PROMPT" --json </dev/null`,
    );
    // The run's own CODEX_HOME (its MCP servers) is exported just before Codex starts.
    expect(lines.at(-2)).toContain('export CODEX_HOME="$OPTIO_CODEX_HOME"');
    // Nothing set: Codex's own defaults, as before.
    expect(buildPooledAgentCommand("codex", {}, opts).at(-1)).toBe(
      `codex exec --dangerously-bypass-approvals-and-sandbox "$OPTIO_PROMPT" --json </dev/null`,
    );
  });

  it("shell-quotes the Codex model and drops an effort that isn't a word", () => {
    expect(
      codexModelFlags({ OPTIO_CODEX_MODEL: "x'; rm -rf / #", OPTIO_CODEX_EFFORT: 'hi" y="z' }),
    ).toBe(` -m 'x'\\''; rm -rf / #'`);
  });
});

describe("codexModelFlags with a model provider", () => {
  it("adds the provider's -c overrides, quoted, and drops malformed ones", () => {
    expect(
      codexModelFlags({
        OPTIO_CODEX_MODEL: "openai.gpt-5.4",
        OPTIO_CODEX_PROVIDER_CONFIG: JSON.stringify([
          'model_provider="amazon-bedrock"',
          "; rm -rf /",
        ]),
      }),
    ).toBe(` -c 'model_provider="amazon-bedrock"' -m 'openai.gpt-5.4'`);
    expect(codexModelFlags({ OPTIO_CODEX_PROVIDER_CONFIG: "not json" })).toBe("");
  });
});

describe("agentOptionsEnv — Claude effort and thinking", () => {
  it("sends max through CLAUDE_CODE_EFFORT_LEVEL and ignores a saved thinking switch", () => {
    const max = agentOptionsEnv("claude-code", { claudeEffort: "max" });
    expect(max.CLAUDE_CODE_EFFORT_LEVEL).toBe("max");
    expect(max.OPTIO_CLAUDE_SETTINGS_JSON).toBeUndefined();
    const old = agentOptionsEnv("claude-code", { claudeEffort: "high", claudeThinking: false });
    expect(old.CLAUDE_CODE_EFFORT_LEVEL).toBe("high");
    expect(JSON.parse(old.OPTIO_CLAUDE_SETTINGS_JSON)).toEqual({ effortLevel: "high" });
  });
});

it("maps Pi's model and thinking independently from other agents", () => {
  expect(
    agentOptionsEnv("pi", { piModel: "openai/model", piThinking: "high", claudeModel: "wrong" }),
  ).toEqual({ OPTIO_PI_MODEL: "openai/model", OPTIO_PI_THINKING: "high" });
  expect(agentOptionsEnv("pi", null, "google/model")).toEqual({ OPTIO_PI_MODEL: "google/model" });
});
