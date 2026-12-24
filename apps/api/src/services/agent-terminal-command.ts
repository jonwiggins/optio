import { checkCodexAuthMode } from "@optio/agent-adapters";
import { costForTokens, priceForModel, shellQuote, type AgentResult } from "@optio/shared";
import { z } from "zod";
import { EXPORT_CODEX_API_KEY } from "../utils/codex-config.js";
import { pairedCodexCommand } from "../utils/paired-codex-runner.js";
import { codexModelFlags } from "./pooled-agent-command.js";
import { ptySupervisorSource } from "./pty-supervisor.js";
import type { TerminalState } from "./agent-terminal.js";

/**
 * Every turn gets a fresh CLI home, which an interactive CLI reads as its very
 * first run: it opens on a theme picker, folder trust, a bypass warning or a
 * "use this API key?" question and waits there, never reaching the prompt. The
 * person already chose the repository, the agent and its sign-in in Optio, so
 * answer those before the CLI starts. Only the last 20 characters of a key are
 * written, the form Claude Code itself records.
 */
const SEED_CLAUDE_HOME = `node -e '
const state = {
  hasCompletedOnboarding: true,
  bypassPermissionsModeAccepted: true,
  projects: { [process.cwd()]: { hasTrustDialogAccepted: true } },
};
const key = process.env.ANTHROPIC_API_KEY;
if (key) state.customApiKeyResponses = { approved: [key.slice(-20)], rejected: [] };
require("node:fs").writeFileSync(process.env.CLAUDE_CONFIG_DIR + "/.claude.json", JSON.stringify(state), { mode: 0o600 });
'`;
// Appended: the run's config.toml may already declare its MCP servers.
const TRUST_CODEX_CHECKOUT = `node -e '
require("node:fs").appendFileSync(process.env.CODEX_HOME + "/config.toml",
  "\\n[projects." + JSON.stringify(process.cwd()) + "]\\ntrust_level = \\"trusted\\"\\n", { mode: 0o600 });
'`;

const hook = (command: string) => [{ hooks: [{ type: "command", command }] }];
function claudeCommand(env: Record<string, string>, turnId: string) {
  const settings = JSON.stringify({
    ...JSON.parse(env.OPTIO_CLAUDE_SETTINGS_JSON || "{}"),
    hooks: {
      Stop: hook('cat > "$OPTIO_PTY_STOP.tmp" && mv "$OPTIO_PTY_STOP.tmp" "$OPTIO_PTY_STOP"'),
      Notification: hook('touch "$OPTIO_PTY_BLOCKED"'),
      PermissionRequest: hook('touch "$OPTIO_PTY_BLOCKED"'),
    },
  });
  const model = env.OPTIO_CLAUDE_MODEL;
  const flag = model
    ? " --model " + shellQuote(model + (env.OPTIO_CLAUDE_CONTEXT_WINDOW === "1m" ? "[1m]" : ""))
    : "";
  return `exec claude --dangerously-skip-permissions --session-id ${turnId} --settings ${shellQuote(settings)}${flag} -- "$OPTIO_PROMPT"`;
}

/** A borrowed ChatGPT login lives in the runner's app-server, never in this CLI. */
const remote = (launch: string) =>
  launch.replace(/^exec codex/, 'exec codex --remote "$OPTIO_CODEX_REMOTE"');

/** This goes over the private startRun channel, never the terminal socket.
 * The inner script (including all quoted options) is data, not a tmux command. */
export function agentTerminalCommand(
  runtime: string,
  env: Record<string, string>,
  turnId: string,
  maxTurns: number,
): string[] {
  z.string().uuid().parse(turnId);
  const supervisor = `"$OPTIO_RUN_DIR/terminal.mjs" ${runtime} ${turnId} "$OPTIO_RUN_DIR/native.sh"`;
  if (runtime !== "codex" && runtime !== "claude-code")
    throw new Error("Unsupported terminal runtime");
  const codex = runtime === "codex";
  const paired = codex && !!env.OPTIO_PAIRED_CODEX;
  if (codex) checkCodexAuthMode(env.OPTIO_CODEX_AUTH_MODE);
  // The pod is the sandbox, as in every other pod run (buildPooledAgentCommand).
  const launch = codex
    ? `exec codex --dangerously-bypass-approvals-and-sandbox${codexModelFlags(env)} -- "$OPTIO_PROMPT"`
    : claudeCommand(env, turnId);
  return [
    "set -eu",
    "umask 077",
    "command -v tmux >/dev/null && command -v node >/dev/null || exit 1",
    "test ! -e /workspace/.session-ended",
    `export OPTIO_PTY_MAX_TURNS=${z.number().int().positive().parse(maxTurns)}`,
    ...(codex
      ? [
          ...EXPORT_CODEX_API_KEY,
          'export CODEX_HOME="$OPTIO_RUN_DIR/codex"',
          'mkdir -p "$CODEX_HOME"',
          TRUST_CODEX_CHECKOUT,
          // Interactive Codex requires a login in its per-turn home. Use stdin
          // before creating the PTY so neither keystrokes nor argv carry the key.
          'if [ "${OPTIO_CODEX_AUTH_MODE:-api-key}" = api-key ] && [ -n "${CODEX_API_KEY:-}" ]; then printf %s "$CODEX_API_KEY" | codex login --with-api-key >/dev/null 2>&1; fi',
        ]
      : [
          'export CLAUDE_CONFIG_DIR="$OPTIO_RUN_DIR/claude"',
          'mkdir -p "$CLAUDE_CONFIG_DIR"',
          ...(env.OPTIO_AUTH_MODE === "max-subscription" ? ["unset ANTHROPIC_API_KEY"] : []),
          SEED_CLAUDE_HOME,
        ]),
    `printf '%s' ${shellQuote(Buffer.from("#!/bin/bash\n" + (paired ? remote(launch) : launch) + "\n").toString("base64"))} | base64 -d > "$OPTIO_RUN_DIR/native.sh"`,
    'chmod 700 "$OPTIO_RUN_DIR/native.sh"',
    `cat > "$OPTIO_RUN_DIR/terminal.mjs" <<'OPTIO_NATIVE_SUPERVISOR'`,
    ptySupervisorSource(),
    "OPTIO_NATIVE_SUPERVISOR",
    paired ? pairedCodexCommand(env, ` --terminal ${supervisor}`) : `exec node ${supervisor}`,
  ];
}

const tokens = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional();
const receipt = z.object({
  type: z.enum(["done", "failed"]),
  inputTokens: tokens,
  outputTokens: tokens,
  cacheReadTokens: tokens,
  cacheWriteTokens: tokens,
  model: z
    .string()
    .regex(/^[A-Za-z0-9._:/-]{1,120}$/)
    .optional(),
});

/** Accept only events in the supervisor protocol. Neither terminal bytes
 * nor diagnostic output can become a receipt, error text or tool details. */
export function terminalReader(
  status: (state: TerminalState) => Promise<void>,
  frame: (event: { type: "text" | "tool_use" | "tool_result"; content: string }) => Promise<void>,
) {
  let final: AgentResult | undefined;
  let ready = false;
  const invalid = () => new Error("Invalid agent terminal event.");
  return {
    async line(line: string) {
      if (!line.trim()) return;
      if (final || line.length > 1024 * 1024) throw invalid();
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        throw invalid();
      }
      switch (value?.type) {
        case "working":
        case "needs_input":
        case "stalled":
          ready = true;
          await status(value.type);
          break;
        case "text":
          if (typeof value.text !== "string") throw invalid();
          if (value.text) await frame({ type: "text", content: value.text + "\n" });
          break;
        case "tool_use":
        case "tool_result":
          await frame({
            type: value.type,
            content: value.type === "tool_use" ? "Running a tool" : "Tool returned a result",
          });
          break;
        default: {
          const parsed = receipt.safeParse(value);
          if (!parsed.success) throw invalid();
          const { type, ...usage } = parsed.data;
          const counts = {
            inputTokens: usage.inputTokens ?? 0,
            outputTokens: usage.outputTokens ?? 0,
            cacheReadTokens: usage.cacheReadTokens ?? 0,
            cacheWriteTokens: usage.cacheWriteTokens ?? 0,
          };
          const price = priceForModel(usage.model, {
            inputTokens: counts.inputTokens + counts.cacheReadTokens + counts.cacheWriteTokens,
          });
          final = {
            ...usage,
            success: ready && type === "done",
            ...(price && Object.values(counts).some((n) => n > 0)
              ? { costUsd: costForTokens(counts, price), costBasis: "estimated" as const }
              : {}),
          };
        }
      }
    },
    finish(exitCode: number): AgentResult {
      if (final?.success && exitCode === 0) return final;
      return {
        ...final,
        success: false,
        error:
          "The agent terminal stopped without completing the turn. Check the agent image, sign-in and session history before retrying.",
      };
    },
  };
}
