import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildAgentCommand,
  classifyRunOutcome,
  effectiveProvisioningRetryCount,
  inferExitCode,
  ingestPrToolCallLine,
  provisioningBackoffRemaining,
  runResultColumns,
  shouldEscalateNoPr,
} from "./task-worker.js";
import { buildInitialClaudeStreamMessage } from "../services/pooled-agent-command.js";
import { ClaudeCodeAdapter } from "@optio/agent-adapters";
import { PrToolCallTracker, shellQuote } from "@optio/shared";

describe("buildAgentCommand", () => {
  describe("claude-code agent", () => {
    it("produces a basic claude command that runs in --print mode", () => {
      const env = { OPTIO_PROMPT: "Fix the bug" };
      const cmds = buildAgentCommand("claude-code", env);

      expect(cmds.some((c) => c.includes("claude --print"))).toBe(true);
      expect(cmds.some((c) => c.includes("--dangerously-skip-permissions"))).toBe(true);
      expect(cmds.some((c) => c.includes("--output-format stream-json"))).toBe(true);
      expect(cmds.some((c) => c.includes("--verbose"))).toBe(true);
      expect(cmds.some((c) => c.includes("--max-turns 250"))).toBe(true);
    });

    // Regression test for the stream-json stdin bug: with --input-format
    // stream-json, claude ignores the -p positional arg, so the prompt must
    // arrive via stdin. The command itself must not embed the prompt — if it
    // does, it's either useless (ignored) or a hint that someone re-introduced
    // the broken invocation.
    it("does not embed the prompt in the claude command (delivered via stdin)", () => {
      const env = { OPTIO_PROMPT: "DO NOT EMBED THIS TEXT" };
      const cmds = buildAgentCommand("claude-code", env);
      const joined = cmds.join("\n");
      expect(joined).not.toContain("DO NOT EMBED THIS TEXT");
      expect(joined).not.toContain("$OPTIO_PROMPT");
      expect(joined).not.toMatch(/claude\s+-p\b/);
    });

    it("uses default coding max turns (250)", () => {
      const env = { OPTIO_PROMPT: "Do stuff" };
      const cmds = buildAgentCommand("claude-code", env);
      expect(cmds.some((c) => c.includes("--max-turns 250"))).toBe(true);
    });

    it("uses default review max turns (30) when isReview is true", () => {
      const env = { OPTIO_PROMPT: "Review PR" };
      const cmds = buildAgentCommand("claude-code", env, { isReview: true });
      expect(cmds.some((c) => c.includes("--max-turns 30"))).toBe(true);
    });

    it("respects custom maxTurnsCoding override", () => {
      const env = { OPTIO_PROMPT: "Build feature" };
      const cmds = buildAgentCommand("claude-code", env, { maxTurnsCoding: 100 });
      expect(cmds.some((c) => c.includes("--max-turns 100"))).toBe(true);
    });

    it("respects custom maxTurnsReview override for reviews", () => {
      const env = { OPTIO_PROMPT: "Review code" };
      const cmds = buildAgentCommand("claude-code", env, {
        isReview: true,
        maxTurnsReview: 25,
      });
      expect(cmds.some((c) => c.includes("--max-turns 25"))).toBe(true);
    });

    it("adds resume flag when resumeSessionId is provided", () => {
      const env = { OPTIO_PROMPT: "Continue work" };
      const cmds = buildAgentCommand("claude-code", env, {
        resumeSessionId: "sess-abc-123",
      });
      expect(cmds.some((c) => c.includes("--resume"))).toBe(true);
      expect(cmds.some((c) => c.includes("sess-abc-123"))).toBe(true);
    });

    it("uses resumePrompt with original prompt as context when provided", () => {
      const env = { OPTIO_PROMPT: "Original prompt" };
      buildAgentCommand("claude-code", env, {
        resumePrompt: "Fix the tests now",
      });
      // The prompt is mutated in env.OPTIO_PROMPT (passed via $OPTIO_PROMPT in the script)
      expect(env.OPTIO_PROMPT).toContain("Fix the tests now");
      expect(env.OPTIO_PROMPT).toContain("Original prompt");
    });

    it("adds max-subscription auth setup when auth mode is max-subscription", () => {
      const env = {
        OPTIO_PROMPT: "Do work",
        OPTIO_AUTH_MODE: "max-subscription",
        OPTIO_API_URL: "http://localhost:4000",
      };
      const cmds = buildAgentCommand("claude-code", env);
      expect(cmds.some((c) => c.includes("Token proxy OK"))).toBe(true);
      expect(cmds.some((c) => c.includes("unset ANTHROPIC_API_KEY"))).toBe(true);
    });

    it("does not add auth setup for api-key mode", () => {
      const env = { OPTIO_PROMPT: "Do work", OPTIO_AUTH_MODE: "api-key" };
      const cmds = buildAgentCommand("claude-code", env);
      expect(cmds.some((c) => c.includes("Token proxy OK"))).toBe(false);
      expect(cmds.some((c) => c.includes("unset ANTHROPIC_API_KEY"))).toBe(false);
    });

    it("includes review label in echo when isReview is true", () => {
      const env = { OPTIO_PROMPT: "Review" };
      const cmds = buildAgentCommand("claude-code", env, { isReview: true });
      expect(cmds.some((c) => c.includes("(review)"))).toBe(true);
    });

    it("adds --model flag when OPTIO_CLAUDE_MODEL is set", () => {
      const env = { OPTIO_PROMPT: "Do work", OPTIO_CLAUDE_MODEL: "opus" };
      const cmds = buildAgentCommand("claude-code", env);
      expect(cmds.some((c) => c.includes("--model 'opus'"))).toBe(true);
    });

    it("adds context window suffix to --model flag", () => {
      const env = {
        OPTIO_PROMPT: "Do work",
        OPTIO_CLAUDE_MODEL: "opus",
        OPTIO_CLAUDE_CONTEXT_WINDOW: "1m",
      };
      const cmds = buildAgentCommand("claude-code", env);
      // Quoted: [1m] would otherwise be a glob character class in bash
      expect(cmds.some((c) => c.includes("--model 'opus[1m]'"))).toBe(true);
    });

    it("does not add --model flag when OPTIO_CLAUDE_MODEL is not set", () => {
      const env = { OPTIO_PROMPT: "Do work" };
      const cmds = buildAgentCommand("claude-code", env);
      expect(cmds.some((c) => c.includes("--model"))).toBe(false);
    });

    it("includes --input-format stream-json for mid-task messaging support", () => {
      const env = { OPTIO_PROMPT: "Fix the bug" };
      const cmds = buildAgentCommand("claude-code", env);
      expect(cmds.some((c) => c.includes("--input-format stream-json"))).toBe(true);
    });

    it("includes --replay-user-messages for message acknowledgment", () => {
      const env = { OPTIO_PROMPT: "Fix the bug" };
      const cmds = buildAgentCommand("claude-code", env);
      expect(cmds.some((c) => c.includes("--replay-user-messages"))).toBe(true);
    });

    it("does not include stream-json flags for codex agent", () => {
      const env = { OPTIO_PROMPT: "Build feature" };
      const cmds = buildAgentCommand("codex", env);
      expect(cmds.some((c) => c.includes("--input-format stream-json"))).toBe(false);
      expect(cmds.some((c) => c.includes("--replay-user-messages"))).toBe(false);
    });
  });

  describe("codex agent", () => {
    it("produces a codex exec command", () => {
      const env = { OPTIO_PROMPT: "Build feature" };
      const cmds = buildAgentCommand("codex", env);
      expect(cmds.some((c) => c.includes("codex exec"))).toBe(true);
      expect(cmds.some((c) => c.includes("--dangerously-bypass-approvals-and-sandbox"))).toBe(true);
      expect(cmds.some((c) => c.includes("--json"))).toBe(true);
    });

    it("does not include --app-server flag in api-key mode", () => {
      const env = { OPTIO_PROMPT: "Build feature", OPTIO_CODEX_AUTH_MODE: "api-key" };
      const cmds = buildAgentCommand("codex", env);
      expect(cmds.some((c) => c.includes("--app-server"))).toBe(false);
    });

    it("refuses a legacy app-server environment with or without an endpoint", () => {
      const env = { OPTIO_PROMPT: "Build feature", OPTIO_CODEX_AUTH_MODE: "app-server" };
      expect(() => buildAgentCommand("codex", env)).toThrow(/app-server.*OPENAI_API_KEY/);
      expect(() =>
        buildAgentCommand("codex", { ...env, OPTIO_CODEX_APP_SERVER_URL: "ws://example.invalid" }),
      ).toThrow(/app-server.*OPENAI_API_KEY/);
    });
  });

  describe("opencode agent", () => {
    it("produces an opencode run command with --format json", () => {
      const env = { OPTIO_PROMPT: "Fix the bug" };
      const cmds = buildAgentCommand("opencode", env);
      expect(cmds.some((c) => c.includes("opencode run"))).toBe(true);
      expect(cmds.some((c) => c.includes("--format json"))).toBe(true);
    });

    it("includes experimental label in echo", () => {
      const env = { OPTIO_PROMPT: "Fix the bug" };
      const cmds = buildAgentCommand("opencode", env);
      expect(cmds.some((c) => c.includes("(experimental)"))).toBe(true);
    });

    it("adds --model flag when OPTIO_OPENCODE_MODEL is set", () => {
      const env = {
        OPTIO_PROMPT: "Fix the bug",
        OPTIO_OPENCODE_MODEL: "anthropic/claude-sonnet-4",
      };
      const cmds = buildAgentCommand("opencode", env);
      expect(cmds.some((c) => c.includes("--model"))).toBe(true);
      expect(cmds.some((c) => c.includes("anthropic/claude-sonnet-4"))).toBe(true);
    });

    it("adds --agent flag when OPTIO_OPENCODE_AGENT is set", () => {
      const env = { OPTIO_PROMPT: "Fix the bug", OPTIO_OPENCODE_AGENT: "build" };
      const cmds = buildAgentCommand("opencode", env);
      expect(cmds.some((c) => c.includes("--agent"))).toBe(true);
      expect(cmds.some((c) => c.includes("build"))).toBe(true);
    });

    it("does not add --model or --agent flags when not set", () => {
      const env = { OPTIO_PROMPT: "Fix the bug" };
      const cmds = buildAgentCommand("opencode", env);
      expect(cmds.some((c) => c.includes("--model"))).toBe(false);
      expect(cmds.some((c) => c.includes("--agent"))).toBe(false);
    });

    it("adds --session flag for resume", () => {
      const env = { OPTIO_PROMPT: "Continue work" };
      const cmds = buildAgentCommand("opencode", env, {
        resumeSessionId: "oc-sess-abc",
      });
      expect(cmds.some((c) => c.includes("--session"))).toBe(true);
      expect(cmds.some((c) => c.includes("oc-sess-abc"))).toBe(true);
    });
  });

  describe("unknown agent", () => {
    it("produces an error exit command for unknown agent types", () => {
      const env = { OPTIO_PROMPT: "Do something" };
      const cmds = buildAgentCommand("unknown-agent", env);
      expect(cmds.some((c) => c.includes("Unknown agent type"))).toBe(true);
      expect(cmds.some((c) => c.includes("exit 1"))).toBe(true);
    });
  });
});

describe("shellQuote", () => {
  it("wraps a plain value in single quotes", () => {
    expect(shellQuote("abc")).toBe("'abc'");
  });

  it("escapes embedded single quotes with the '\\'' sequence", () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });

  it("leaves backticks, $VAR, globs, and newlines untouched inside the quotes", () => {
    const hostile = "`echo x` $HOME optio/task-*\nnext";
    expect(shellQuote(hostile)).toBe(`'${hostile}'`);
  });
});

// Regression tests for shell-quoting of agent command arguments. These
// execute the generated command lines exactly the way the repo pod does
// (joined with "\n" and run via `bash -c`), with a fake agent binary on
// PATH that records its argv and stdin. Hostile text — backticks, $HOME,
// globs, single quotes, literal newlines — must reach the binary
// byte-for-byte, never be expanded or executed by the shell. The previous
// JSON.stringify quoting failed this: bash expands $VAR and backticks
// inside double quotes.
describe("hostile prompt/argument shell-quoting regression", () => {
  const HOSTILE = [
    "pwn `echo should-not-run`",
    "$HOME",
    "optio/task-*",
    "it's quoted",
    "line1\nline2",
  ].join(" ");

  function makeFakeBin(dir: string, name: string): { argsFile: string; stdinFile: string } {
    const argsFile = path.join(dir, `${name}-args.bin`);
    const stdinFile = path.join(dir, `${name}-stdin.bin`);
    const script = [
      "#!/usr/bin/env bash",
      // NUL-separated argv so newlines inside a single argument survive
      'for arg in "$@"; do printf \'%s\\0\' "$arg"; done > "$OPTIO_TEST_ARGS_FILE"',
      'cat > "$OPTIO_TEST_STDIN_FILE"',
    ].join("\n");
    fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 });
    return { argsFile, stdinFile };
  }

  function runGeneratedCommand(
    cmds: string[],
    extraEnv: Record<string, string>,
    stdin: string,
  ): ReturnType<typeof spawnSync> {
    return spawnSync("bash", ["-c", cmds.join("\n")], {
      env: {
        PATH: extraEnv.PATH,
        // Distinct HOME so accidental $HOME expansion is detectable
        HOME: "/tmp/optio-fake-home",
        ...extraEnv,
      },
      input: stdin,
      encoding: "utf8",
    });
  }

  it("passes a hostile --resume session id to claude literally, not shell-executed", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "optio-shellquote-"));
    try {
      const { argsFile, stdinFile } = makeFakeBin(tmp, "claude");

      const env = { OPTIO_PROMPT: HOSTILE };
      const cmds = buildAgentCommand("claude-code", env, { resumeSessionId: HOSTILE });
      const result = runGeneratedCommand(
        cmds,
        {
          PATH: `${tmp}:${process.env.PATH}`,
          OPTIO_TEST_ARGS_FILE: argsFile,
          OPTIO_TEST_STDIN_FILE: stdinFile,
          OPTIO_PROMPT: env.OPTIO_PROMPT,
        },
        buildInitialClaudeStreamMessage(env.OPTIO_PROMPT),
      );
      expect(result.status).toBe(0);

      const argv = fs.readFileSync(argsFile, "utf8").split("\0").slice(0, -1);
      const resumeIdx = argv.indexOf("--resume");
      expect(resumeIdx).toBeGreaterThan(-1);
      const received = argv[resumeIdx + 1];
      // Byte-for-byte literal: backticks not executed, $HOME not expanded,
      // glob not expanded, single quote and newlines preserved
      expect(received).toBe(HOSTILE);
      expect(received).toContain("`echo should-not-run`");
      expect(received).toContain("$HOME");
      expect(received).toContain("optio/task-*");
      expect(received).toContain("'");
      expect(received).toContain("\n");
      expect(received).not.toContain("/tmp/optio-fake-home");

      // The prompt (delivered via stdin in stream-json mode) is literal too
      const stdinData = fs.readFileSync(stdinFile, "utf8");
      expect(stdinData).toBe(buildInitialClaudeStreamMessage(HOSTILE));
      const parsed = JSON.parse(stdinData.trim());
      expect(parsed.message.content[0].text).toBe(HOSTILE);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes a hostile prompt to codex literally via $OPTIO_PROMPT", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "optio-shellquote-"));
    try {
      const { argsFile } = makeFakeBin(tmp, "codex");

      const env = { OPTIO_PROMPT: HOSTILE };
      const cmds = buildAgentCommand("codex", env);
      const result = runGeneratedCommand(
        cmds,
        {
          PATH: `${tmp}:${process.env.PATH}`,
          OPTIO_TEST_ARGS_FILE: argsFile,
          OPTIO_TEST_STDIN_FILE: path.join(tmp, "codex-stdin.bin"),
          OPTIO_PROMPT: env.OPTIO_PROMPT,
        },
        "",
      );
      expect(result.status).toBe(0);

      const argv = fs.readFileSync(argsFile, "utf8").split("\0").slice(0, -1);
      // codex exec --dangerously-bypass-approvals-and-sandbox "$OPTIO_PROMPT" ... — the prompt is one argv
      // element, delivered byte-for-byte with nothing expanded or executed
      expect(argv).toContain(HOSTILE);
      const received = argv[argv.indexOf(HOSTILE)];
      expect(received).toContain("`echo should-not-run`");
      expect(received).not.toContain("/tmp/optio-fake-home");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("hands Codex the stored OpenAI key as CODEX_API_KEY, which is what `codex exec` reads (#862)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "optio-codex-key-"));
    try {
      const keyFile = path.join(tmp, "key");
      fs.writeFileSync(
        path.join(tmp, "codex"),
        '#!/usr/bin/env bash\nprintf \'%s\' "${CODEX_API_KEY-unset}" > "$OPTIO_TEST_KEY_FILE"\n',
        { mode: 0o755 },
      );
      const seen = (extra: Record<string, string>) => {
        // The adapter's env for an API-key run, plus the resolved secret.
        const env = { OPTIO_PROMPT: "hi", ...extra };
        const result = runGeneratedCommand(
          ["set -e", ...buildAgentCommand("codex", env)],
          { PATH: `${tmp}:${process.env.PATH}`, OPTIO_TEST_KEY_FILE: keyFile, ...env },
          "",
        );
        expect(result.status).toBe(0);
        return fs.readFileSync(keyFile, "utf8");
      };
      expect(seen({ OPTIO_CODEX_AUTH_MODE: "api-key", OPENAI_API_KEY: "sk-stored" })).toBe(
        "sk-stored",
      );
      expect(
        seen({
          OPTIO_CODEX_AUTH_MODE: "api-key",
          OPENAI_API_KEY: "sk-stored",
          CODEX_API_KEY: "sk-own",
        }),
      ).toBe("sk-own");
      expect(seen({ OPTIO_CODEX_AUTH_MODE: "bedrock", OPENAI_API_KEY: "sk-stored" })).toBe("unset");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes Codex its model and reasoning effort as literal argv elements", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "optio-shellquote-"));
    try {
      const { argsFile } = makeFakeBin(tmp, "codex");

      const env = {
        OPTIO_PROMPT: "Fix the build",
        OPTIO_CODEX_MODEL: HOSTILE,
        OPTIO_CODEX_EFFORT: "xhigh",
      };
      const cmds = buildAgentCommand("codex", env);
      const result = runGeneratedCommand(
        cmds,
        {
          PATH: `${tmp}:${process.env.PATH}`,
          OPTIO_TEST_ARGS_FILE: argsFile,
          OPTIO_TEST_STDIN_FILE: path.join(tmp, "codex-stdin.bin"),
          OPTIO_PROMPT: env.OPTIO_PROMPT,
        },
        "",
      );
      expect(result.status).toBe(0);

      const argv = fs.readFileSync(argsFile, "utf8").split("\0").slice(0, -1);
      expect(argv[argv.indexOf("-m") + 1]).toBe(HOSTILE);
      expect(argv[argv.indexOf("-c") + 1]).toBe('model_reasoning_effort="xhigh"');
      expect(argv).toContain("Fix the build");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes a hostile --session id to opencode literally", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "optio-shellquote-"));
    try {
      const { argsFile } = makeFakeBin(tmp, "opencode");

      const env = { OPTIO_PROMPT: "Continue work" };
      const cmds = buildAgentCommand("opencode", env, { resumeSessionId: HOSTILE });
      const result = runGeneratedCommand(
        cmds,
        {
          PATH: `${tmp}:${process.env.PATH}`,
          OPTIO_TEST_ARGS_FILE: argsFile,
          OPTIO_TEST_STDIN_FILE: path.join(tmp, "opencode-stdin.bin"),
          OPTIO_PROMPT: env.OPTIO_PROMPT,
        },
        "",
      );
      expect(result.status).toBe(0);

      const argv = fs.readFileSync(argsFile, "utf8").split("\0").slice(0, -1);
      const sessionIdx = argv.indexOf("--session");
      expect(sessionIdx).toBeGreaterThan(-1);
      expect(argv[sessionIdx + 1]).toBe(HOSTILE);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("buildInitialClaudeStreamMessage", () => {
  it("wraps the prompt as a stream-json user message with a trailing newline", () => {
    const line = buildInitialClaudeStreamMessage("Fix the bug");
    expect(line.endsWith("\n")).toBe(true);

    const parsed = JSON.parse(line);
    expect(parsed).toEqual({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: "Fix the bug" }],
      },
    });
  });

  it("preserves newlines and quotes inside the prompt via JSON encoding", () => {
    const prompt = 'line one\nline "two"\nline\tthree';
    const line = buildInitialClaudeStreamMessage(prompt);
    // Exactly one NDJSON line — no embedded literal newlines in the JSON body
    expect(line.split("\n").filter((s) => s.length > 0)).toHaveLength(1);

    const parsed = JSON.parse(line);
    expect(parsed.message.content[0].text).toBe(prompt);
  });

  it("handles an empty prompt without throwing", () => {
    const line = buildInitialClaudeStreamMessage("");
    const parsed = JSON.parse(line);
    expect(parsed.message.content[0].text).toBe("");
  });
});

describe("inferExitCode", () => {
  describe("claude-code", () => {
    it("returns 0 for clean logs", () => {
      const logs = '{"type":"assistant","content":"All done"}\n';
      expect(inferExitCode("claude-code", logs)).toBe(0);
    });

    it("returns 1 when is_error is true in result", () => {
      const logs = '{"type":"result","is_error":true,"error":"Something failed"}\n';
      expect(inferExitCode("claude-code", logs)).toBe(1);
    });

    it("returns 1 on fatal git error", () => {
      const logs = "fatal: repository not found\n";
      expect(inferExitCode("claude-code", logs)).toBe(1);
    });

    it("returns 1 on authentication_failed error", () => {
      const logs = "Error: authentication_failed - token expired\n";
      expect(inferExitCode("claude-code", logs)).toBe(1);
    });

    it("returns 0 when exit 1 appears in logs (not a real error signal)", () => {
      const logs = "some output\nexit 1\nmore output\n";
      expect(inferExitCode("claude-code", logs)).toBe(0);
    });

    it("returns 0 when logs contain non-fatal content", () => {
      const logs = '{"type":"result","is_error":false}\nCompleted successfully\n';
      expect(inferExitCode("claude-code", logs)).toBe(0);
    });
  });

  describe("codex", () => {
    it("returns 0 for clean codex logs", () => {
      const logs = '{"type":"message","content":"Done"}\n';
      expect(inferExitCode("codex", logs)).toBe(0);
    });

    it("returns 1 when error event is present", () => {
      const logs = '{"type":"error","message":"something broke"}\n';
      expect(inferExitCode("codex", logs)).toBe(1);
    });

    it("returns 1 when error event has spaces in JSON", () => {
      const logs = '{"type": "error", "message": "broke"}\n';
      expect(inferExitCode("codex", logs)).toBe(1);
    });

    it("returns 1 on OPENAI_API_KEY auth error", () => {
      const logs = "Error: OPENAI_API_KEY is not set\n";
      expect(inferExitCode("codex", logs)).toBe(1);
    });

    it("returns 1 on invalid API key", () => {
      const logs = "invalid api key provided\n";
      expect(inferExitCode("codex", logs)).toBe(1);
    });

    it("returns 1 on quota exceeded", () => {
      const logs = "Error: insufficient_quota - you have exceeded your billing limit\n";
      expect(inferExitCode("codex", logs)).toBe(1);
    });

    it("returns 1 on billing error", () => {
      const logs = "billing limit exceeded\n";
      expect(inferExitCode("codex", logs)).toBe(1);
    });
  });

  describe("opencode", () => {
    it("returns 0 for clean opencode logs", () => {
      const logs = '{"type":"message","role":"assistant","content":"Done"}\n';
      expect(inferExitCode("opencode", logs)).toBe(0);
    });

    it("returns 1 when error event is present", () => {
      const logs = '{"type":"error","message":"something broke"}\n';
      expect(inferExitCode("opencode", logs)).toBe(1);
    });

    it("returns 1 on ANTHROPIC_API_KEY auth error", () => {
      const logs = "Error: ANTHROPIC_API_KEY is not set\n";
      expect(inferExitCode("opencode", logs)).toBe(1);
    });

    it("returns 1 on OPENAI_API_KEY auth error", () => {
      const logs = "Error: OPENAI_API_KEY is invalid\n";
      expect(inferExitCode("opencode", logs)).toBe(1);
    });

    it("returns 1 on model not found", () => {
      const logs = "model_not_found: the specified model does not exist\n";
      expect(inferExitCode("opencode", logs)).toBe(1);
    });

    it("returns 1 on fatal error", () => {
      const logs = "fatal: repository not found\n";
      expect(inferExitCode("opencode", logs)).toBe(1);
    });
  });

  describe("default (unknown agent type)", () => {
    it("uses claude-code patterns as default", () => {
      expect(inferExitCode("some-future-agent", "fatal: error")).toBe(1);
      expect(inferExitCode("some-future-agent", "all good")).toBe(0);
    });
  });
});

describe("shouldEscalateNoPr", () => {
  const defaults = {
    success: true,
    isReviewTask: false,
    isPlanningRun: false,
    hasRepoUrl: true,
    detectedPrUrl: undefined as string | undefined | null,
  };

  it("escalates when a repo task succeeds without a PR", () => {
    expect(shouldEscalateNoPr(defaults)).toBe(true);
  });

  it("does not escalate when a PR was detected", () => {
    expect(
      shouldEscalateNoPr({ ...defaults, detectedPrUrl: "https://github.com/org/repo/pull/42" }),
    ).toBe(false);
  });

  it("does not escalate when the agent failed", () => {
    expect(shouldEscalateNoPr({ ...defaults, success: false })).toBe(false);
  });

  it("does not escalate for review tasks", () => {
    expect(shouldEscalateNoPr({ ...defaults, isReviewTask: true })).toBe(false);
  });

  it("does not escalate for planning runs", () => {
    expect(shouldEscalateNoPr({ ...defaults, isPlanningRun: true })).toBe(false);
  });

  it("does not escalate for standalone tasks (no repo)", () => {
    expect(shouldEscalateNoPr({ ...defaults, hasRepoUrl: false })).toBe(false);
  });

  it("does not escalate when detectedPrUrl is null", () => {
    // null is treated as falsy — same as undefined
    expect(shouldEscalateNoPr({ ...defaults, detectedPrUrl: null })).toBe(true);
  });

  it("does not escalate when all exemptions apply simultaneously", () => {
    expect(
      shouldEscalateNoPr({
        success: false,
        isReviewTask: true,
        isPlanningRun: true,
        hasRepoUrl: false,
        detectedPrUrl: "https://github.com/org/repo/pull/1",
      }),
    ).toBe(false);
  });
});

describe("classifyRunOutcome", () => {
  const defaults = {
    success: true,
    isReviewTask: false,
    sessionId: "sess-1" as string | undefined,
    detectedPrUrl: undefined as string | undefined | null,
  };

  it("returns no_output when a non-review run produced no session", () => {
    expect(classifyRunOutcome({ ...defaults, sessionId: undefined })).toBe("no_output");
  });

  it("returns pr_opened when a PR was detected on a non-review run", () => {
    expect(
      classifyRunOutcome({ ...defaults, detectedPrUrl: "https://github.com/org/repo/pull/42" }),
    ).toBe("pr_opened");
  });

  it("never returns pr_opened for review tasks", () => {
    expect(
      classifyRunOutcome({
        ...defaults,
        isReviewTask: true,
        detectedPrUrl: "https://github.com/org/repo/pull/42",
      }),
    ).toBe("success");
  });

  it("returns success for a successful run", () => {
    expect(classifyRunOutcome(defaults)).toBe("success");
  });

  it("returns failure for a failed non-review run", () => {
    expect(classifyRunOutcome({ ...defaults, success: false })).toBe("failure");
  });

  it("returns failure for a failed review run (issue #552 regression)", () => {
    // Previously review tasks were unconditionally routed to the success
    // branch, marking API-error review runs as completed.
    expect(classifyRunOutcome({ ...defaults, success: false, isReviewTask: true })).toBe("failure");
  });

  it("returns success for a successful review run", () => {
    expect(classifyRunOutcome({ ...defaults, isReviewTask: true })).toBe("success");
  });

  it("fails the reporter's exact scenario: review run, API error result event, exit 0", () => {
    // Issue #552: Claude Code hit "API Error: Usage credits required for 1M
    // context", emitted an is_error result event, and exited 0. The task was
    // wrongly marked Done (agent success) with the error in the message.
    const apiError =
      "API Error: Usage credits required for 1M context · turn on usage credits at claude.ai/settings/usage, or use --model to switch to standard context";
    const logs = [
      '{"type":"system","subtype":"init","session_id":"s-1","model":"claude-sonnet-4-6[1m]","tools":[]}',
      JSON.stringify({
        type: "assistant",
        session_id: "s-1",
        message: { content: [{ type: "text", text: apiError }] },
      }),
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: apiError,
        num_turns: 1,
        duration_ms: 500,
        session_id: "s-1",
      }),
    ].join("\n");

    const exitCode = inferExitCode("claude-code", logs);
    const result = new ClaudeCodeAdapter().parseResult(exitCode, logs);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Usage credits required for 1M context");

    const outcome = classifyRunOutcome({
      success: result.success,
      isReviewTask: true,
      sessionId: "s-1",
      detectedPrUrl: undefined,
    });
    expect(outcome).toBe("failure");
  });
});

describe("ingestPrToolCallLine", () => {
  const claudeStream = [
    { type: "system", subtype: "init", session_id: "s", model: "m", tools: [] },
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "This is like https://github.com/o/r/pull/812, see #812." },
          { type: "tool_use", id: "t1", name: "Bash", input: { command: "gh pr view 812" } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: "url: https://github.com/o/r/pull/812",
          },
        ],
      },
    },
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "t2",
            name: "Bash",
            input: { command: "git push -u origin HEAD && gh pr create --fill" },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t2", content: "https://github.com/o/r/pull/900\n" },
        ],
      },
    },
    {
      type: "assistant",
      message: { content: [{ type: "text", text: "Opened https://github.com/o/r/pull/900" }] },
    },
    { type: "result", subtype: "success", is_error: false, result: "done" },
  ].map((e) => JSON.stringify(e));

  it("adopts only the PR a claude create call returned, not ones it mentioned or viewed", () => {
    const tracker = new PrToolCallTracker();
    for (const line of [...claudeStream, "plain text https://github.com/o/r/pull/5"]) {
      ingestPrToolCallLine(tracker, "claude-code", line);
    }
    expect(tracker.matches.map((m) => m.url)).toEqual(["https://github.com/o/r/pull/900"]);
  });

  it("reads codex exec --json command items", () => {
    const tracker = new PrToolCallTracker();
    ingestPrToolCallLine(
      tracker,
      "codex",
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "i",
          type: "command_execution",
          command: "bash -lc 'gh pr create --fill'",
          aggregated_output: "https://github.com/o/r/pull/3",
          exit_code: 0,
          status: "completed",
        },
      }),
    );
    // A claude-shaped line from a codex run is not misread.
    for (const line of claudeStream) ingestPrToolCallLine(tracker, "codex", line);
    expect(tracker.matches.map((m) => m.url)).toEqual(["https://github.com/o/r/pull/3"]);
  });
});

describe("buildAgentCommand — opencode", () => {
  it("closes stdin so `opencode run` does not wait for EOF on the exec pipe", () => {
    const cmds = buildAgentCommand("opencode", { OPTIO_OPENCODE_MODEL: "openai/gpt-4.1" });
    const run = cmds.find((l) => l.includes("opencode run"));
    expect(run).toBe(
      "opencode run --format json --model 'openai/gpt-4.1' \"$OPTIO_PROMPT\" </dev/null",
    );
  });
});

describe("buildAgentCommand — each runtime's MCP config", () => {
  const home = "/home/agent/optio/runs/r1";

  it("Gemini runs in the run's own home", () => {
    const script = buildAgentCommand("gemini", { OPTIO_PROMPT: "hi" }).join("\n");
    expect(script).toContain('export GEMINI_CLI_HOME="$OPTIO_GEMINI_HOME"');
    expect(script.indexOf("GEMINI_CLI_HOME")).toBeLessThan(script.indexOf("gemini -p"));
  });

  it("OpenCode reads the run's own config", () => {
    const script = buildAgentCommand("opencode", { OPTIO_PROMPT: "hi" }).join("\n");
    expect(script).toContain('export OPENCODE_CONFIG="$OPTIO_OPENCODE_CONFIG"');
    expect(script.indexOf("OPENCODE_CONFIG")).toBeLessThan(script.indexOf("opencode run"));
  });

  it("Copilot is handed the run's MCP config file, only when it has one", () => {
    const flags = (env: Record<string, string>) =>
      buildAgentCommand("copilot", env).find((l) => l.includes("--output-format json"));
    expect(flags({ OPTIO_PROMPT: "hi" })).not.toContain("--additional-mcp-config");
    expect(
      flags({ OPTIO_PROMPT: "hi", OPTIO_COPILOT_MCP_CONFIG: `${home}/copilot/mcp-config.json` }),
    ).toContain(`--additional-mcp-config '@${home}/copilot/mcp-config.json'`);
  });

  it("Cursor approves the run's MCP servers up front", () => {
    const line = buildAgentCommand("cursor", { OPTIO_PROMPT: "hi" }).find((l) =>
      l.startsWith("cursor-agent"),
    );
    expect(line).toContain("--approve-mcps");
  });
});

describe("runResultColumns", () => {
  it("stores the run's summary and error without NULs (Postgres refuses them)", () => {
    expect(runResultColumns({ summary: "done\u0000", error: "stderr: \u0000boom" })).toEqual({
      resultSummary: "done�",
      errorMessage: "stderr: �boom",
    });
  });

  it("writes no error column when the run has no error", () => {
    expect(runResultColumns({ summary: "ok" })).toEqual({ resultSummary: "ok" });
    expect(runResultColumns({})).toEqual({ resultSummary: undefined });
  });
});

describe("effectiveProvisioningRetryCount", () => {
  it("keeps the count the task row carries across a reconciler re-enqueue", () => {
    // The reconciler enqueues only `{ taskId }`: the count must come from the row.
    expect(effectiveProvisioningRetryCount(undefined, { provisioningRetryCount: 2 })).toBe(2);
  });

  it("takes the larger of the job data and the task row", () => {
    expect(effectiveProvisioningRetryCount(3, { provisioningRetryCount: 1 })).toBe(3);
    expect(effectiveProvisioningRetryCount(1, { provisioningRetryCount: 3 })).toBe(3);
  });

  it("defaults to 0 when no count exists anywhere", () => {
    expect(effectiveProvisioningRetryCount(undefined, undefined)).toBe(0);
    expect(effectiveProvisioningRetryCount(undefined, {})).toBe(0);
    expect(effectiveProvisioningRetryCount(undefined, { provisioningRetryCount: "2" })).toBe(0);
    expect(effectiveProvisioningRetryCount(Number.NaN, { provisioningRetryCount: 2 })).toBe(2);
  });
});

describe("provisioningBackoffRemaining", () => {
  it("reports the remaining back-off carried on the task row", () => {
    const remaining = provisioningBackoffRemaining(
      { provisioningRetryNotBefore: Date.now() + 10_000 },
      Date.now(),
    );
    expect(remaining).toBeGreaterThan(9_000);
    expect(remaining).toBeLessThanOrEqual(10_000);
  });

  it("is 0 once the back-off has passed or was never set", () => {
    expect(
      provisioningBackoffRemaining({ provisioningRetryNotBefore: Date.now() - 1 }, Date.now()),
    ).toBe(0);
    expect(provisioningBackoffRemaining({}, Date.now())).toBe(0);
    expect(provisioningBackoffRemaining(undefined, Date.now())).toBe(0);
    expect(provisioningBackoffRemaining({ provisioningRetryNotBefore: "soon" }, Date.now())).toBe(
      0,
    );
  });
});
