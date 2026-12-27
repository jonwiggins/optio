import { pairedCodexCommand } from "../utils/paired-codex-runner.js";
import { observeSubagents } from "../utils/subagent-observer.js";
import { shellQuote } from "@optio/shared";
import { printPriorClaudeUsage, printPriorCodexUsage } from "../utils/prior-usage.js";
import { requireTranscript, transcriptPath } from "../utils/session-transcript.js";
import {
  checkCodexAuthMode,
  OPENCODE_AUTO_APPROVE_FLAG,
  opencodeHeadlessEnabled,
} from "@optio/agent-adapters";
import { piCommand } from "../utils/pi-command.js";
import { EXPORT_CODEX_API_KEY, EXPORT_CODEX_HOME } from "../utils/codex-config.js";
import {
  copilotMcpConfigFlag,
  EXPORT_GEMINI_HOME,
  EXPORT_OPENCODE_CONFIG,
} from "../utils/harness-config.js";

/** The first stdin line for Claude Code's stream-json input: the prompt as a user message. */
export function buildInitialClaudeStreamMessage(prompt: string): string {
  return (
    JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: prompt }] },
    }) + "\n"
  );
}

/**
 * The shell command that runs one agent turn in a pooled pod — a Job run
 * (`workflow-worker`) or a Persistent Agent turn (`persistent-agent-worker`).
 * Both used to carry their own copy; this is the one builder.
 *
 * Unlike Repo Tasks there is no adapter writing settings files into a
 * worktree: every parameter arrives as env (see `agentOptionsEnv`) and is
 * turned into a CLI flag here. The prompt itself is never embedded — it's
 * read from `$OPTIO_PROMPT` or written to stdin (Claude Code stream-json).
 */
export function buildPooledAgentCommand(
  agentType: string,
  env: Record<string, string>,
  opts: {
    maxTurns: number;
    label: string;
    /** Continue the CLI's own session, whose transcript is already in the pod. */
    resume?: { sessionId: string; cwd: string };
  },
): string[] {
  const { maxTurns, label, resume } = opts;
  const q = shellQuote;

  switch (agentType) {
    case "claude-code": {
      const authSetup =
        env.OPTIO_AUTH_MODE === "max-subscription"
          ? [
              `if curl -sf "${env.OPTIO_API_URL}/api/auth/claude-token" > /dev/null 2>&1; then echo "[optio] Token proxy OK"; fi`,
              `unset ANTHROPIC_API_KEY 2>/dev/null || true`,
            ]
          : [];

      const flags: string[] = [];
      if (env.OPTIO_CLAUDE_MODEL) {
        const ctx = env.OPTIO_CLAUDE_CONTEXT_WINDOW === "1m" ? "[1m]" : "";
        flags.push(`--model ${q(env.OPTIO_CLAUDE_MODEL + ctx)}`);
      }
      // Effort + extended thinking, as the same settings keys the claude-code
      // adapter writes to ~/.claude/settings.json for Repo Tasks.
      if (env.OPTIO_CLAUDE_SETTINGS_JSON)
        flags.push(`--settings ${q(env.OPTIO_CLAUDE_SETTINGS_JSON)}`);
      if (resume) flags.push(`--resume ${q(resume.sessionId)}`);

      return [
        ...authSetup,
        `echo "[optio] Running ${label} (Claude Code)..."`,
        ...(resume
          ? [
              ...requireTranscript("claude-code", resume.sessionId, resume.cwd),
              printPriorClaudeUsage(resume.sessionId),
            ]
          : []),
        observeSubagents("claude"),
        `claude --print \\`,
        `  --dangerously-skip-permissions \\`,
        `  --input-format stream-json \\`,
        `  --output-format stream-json \\`,
        `  --verbose \\`,
        `  --max-turns ${maxTurns} \\`,
        `  ${flags.join(" ")}`.trim(),
      ];
    }
    case "codex": {
      checkCodexAuthMode(env.OPTIO_CODEX_AUTH_MODE);
      const transcript = resume
        ? [
            ...requireTranscript("codex", resume.sessionId, resume.cwd),
            printPriorCodexUsage(
              `"$HOME/${transcriptPath("codex", resume.sessionId, resume.cwd)}"`,
            ),
          ]
        : [];
      // `resume` takes `exec`'s flags before it.
      const resumed = resume ? ` resume ${q(resume.sessionId)}` : "";
      if (env.OPTIO_PAIRED_CODEX) {
        return [
          `echo "[optio] Running ${label} (paired Codex)..."`,
          'export CODEX_HOME="$OPTIO_RUN_DIR/codex"',
          'mkdir -p "$CODEX_HOME" || exit 1',
          ...transcript,
          pairedCodexCommand(env, codexModelFlags(env) + resumed),
        ];
      }
      return [
        `echo "[optio] Running ${label} (Codex)..."`,
        observeSubagents("codex"),
        ...EXPORT_CODEX_API_KEY,
        ...EXPORT_CODEX_HOME,
        ...transcript,
        // The pod is the sandbox; `--full-auto` is gone from recent Codex
        // releases. Codex reads a non-TTY stdin to EOF before its first model
        // call, and the run's stdin stays open for messages: give it none.
        `codex exec --dangerously-bypass-approvals-and-sandbox${codexModelFlags(env)}${resumed} "$OPTIO_PROMPT" --json </dev/null`,
      ];
    }
    case "copilot": {
      const modelFlag = env.COPILOT_MODEL ? ` --model ${q(env.COPILOT_MODEL)}` : "";
      const effortFlag = env.COPILOT_EFFORT ? ` --effort ${q(env.COPILOT_EFFORT)}` : "";
      return [
        `echo "[optio] Running ${label} (Copilot)..."`,
        `copilot --autopilot --yolo --max-autopilot-continues ${maxTurns} \\`,
        `  --output-format json --no-ask-user${modelFlag}${effortFlag}${copilotMcpConfigFlag(env)} \\`,
        `  -p "$OPTIO_PROMPT"`,
      ];
    }
    case "opencode": {
      const modelFlag = env.OPTIO_OPENCODE_MODEL ? ` --model ${q(env.OPTIO_OPENCODE_MODEL)}` : "";
      const agentFlag = env.OPTIO_OPENCODE_AGENT ? ` --agent ${q(env.OPTIO_OPENCODE_AGENT)}` : "";
      const autoApprove = opencodeHeadlessEnabled() ? ` ${OPENCODE_AUTO_APPROVE_FLAG}` : "";
      // `opencode run` reads stdin to EOF before it starts whenever stdin is
      // not a TTY; the pod exec hands it a pipe that never closes.
      return [
        `echo "[optio] Running ${label} (OpenCode)..."`,
        ...EXPORT_OPENCODE_CONFIG,
        // With the headless rules on, approve what no rule denies, so a
        // headless ask never aborts (#585).
        `opencode run --format json${autoApprove}${modelFlag}${agentFlag} "$OPTIO_PROMPT" </dev/null`,
      ];
    }
    case "gemini": {
      const modelFlag = env.OPTIO_GEMINI_MODEL ? ` -m ${q(env.OPTIO_GEMINI_MODEL)}` : "";
      const approvalFlag = env.OPTIO_GEMINI_APPROVAL_MODE
        ? ` --approval-mode ${q(env.OPTIO_GEMINI_APPROVAL_MODE)}`
        : "";
      return [
        `echo "[optio] Running ${label} (Gemini)..."`,
        ...EXPORT_GEMINI_HOME,
        `gemini${modelFlag}${approvalFlag} -p "$OPTIO_PROMPT" --output-format stream-json`,
      ];
    }
    case "pi":
      return piCommand(env);
    case "cursor": {
      const modelFlag = env.OPTIO_CURSOR_MODEL ? ` --model ${q(env.OPTIO_CURSOR_MODEL)}` : "";
      // --approve-mcps: the run's MCP servers load without an approval prompt.
      return [
        `echo "[optio] Running ${label} (Cursor)..."`,
        `cursor-agent --print --trust --force --approve-mcps \\`,
        `  --output-format stream-json${modelFlag} "$OPTIO_PROMPT"`,
      ];
    }
    default:
      return [`echo "Unknown agent type: ${agentType}"`, `exit 1`];
  }
}

/**
 * Codex's model and reasoning effort, as `codex exec` flags: `-m` and a
 * `model_reasoning_effort` config override. Shared by the pooled pods here
 * and the Repo Task pods (task-worker). Values are shell-quoted; an effort
 * that isn't a plain word is dropped rather than written into the override.
 */
export function codexModelFlags(env: Record<string, string>): string {
  let flags = "";
  // Model provider overrides (`model_provider="amazon-bedrock"`), as JSON.
  if (env.OPTIO_CODEX_PROVIDER_CONFIG) {
    try {
      const overrides = JSON.parse(env.OPTIO_CODEX_PROVIDER_CONFIG) as unknown;
      if (Array.isArray(overrides)) {
        for (const o of overrides) {
          if (typeof o === "string" && /^[A-Za-z0-9_.-]+=/.test(o)) flags += ` -c ${shellQuote(o)}`;
        }
      }
    } catch {
      // malformed: run with the CLI's own provider
    }
  }
  if (env.OPTIO_CODEX_MODEL) flags += ` -m ${shellQuote(env.OPTIO_CODEX_MODEL)}`;
  const effort = env.OPTIO_CODEX_EFFORT;
  if (effort && /^[A-Za-z0-9_-]{1,32}$/.test(effort)) {
    flags += ` -c ${shellQuote(`model_reasoning_effort="${effort}"`)}`;
  }
  return flags;
}
