import type {
  AgentTaskInput,
  AgentContainerConfig,
  AgentResult,
  CodexAuthMode,
} from "@optio/shared";
import {
  TASK_BRANCH_PREFIX,
  priceForModel,
  CODEX_APP_SERVER_ERROR,
  CODEX_AUTH_MODE_ERROR,
} from "@optio/shared";
import type { AgentAdapter, AgentResultParser } from "./types.js";
import { ConversationMeter, type ConversationUsage } from "./conversation-usage.js";
import { firstPrMatch, inOrder, parseAllLines } from "./types.js";

/**
 * Codex CLI (codex exec --dangerously-bypass-approvals-and-sandbox --json) outputs NDJSON events.
 * Each line is a JSON object. Known event shapes:
 *
 * - { type: "item.completed", item: { type: "agent_message", text: "..." } }  (current Codex)
 * - { type: "turn.completed", usage: { ... } } / { type: "turn.failed", error: { message: "..." } }
 * - { type: "message", role: "assistant"|"system", content: "..." }
 * - { type: "function_call", name: "shell"|"...", call_id: "...", arguments: "..." }
 * - { type: "function_call_output", call_id: "...", output: "..." }
 * - { type: "error", message: "..." }
 * - { error: { message: "...", type: "...", code: "..." } }  (OpenAI API error envelope)
 * - { type: "usage", ... } or inline usage in final message
 *
 * The final summary event may contain usage data with input_tokens / output_tokens.
 */

/** Known Codex-compatible model pricing (USD per 1M tokens) */
const CODEX_MODEL_PRICING: Record<string, { input: number; output: number; cachedInput?: number }> =
  {
    "codex-mini": { input: 1.5, output: 6.0, cachedInput: 0.375 },
    "o4-mini": { input: 1.1, output: 4.4, cachedInput: 0.275 },
    o3: { input: 10.0, output: 40.0, cachedInput: 2.5 },
    "gpt-4.1": { input: 2.0, output: 8.0, cachedInput: 0.5 },
    "gpt-4.1-mini": { input: 0.4, output: 1.6, cachedInput: 0.1 },
    "gpt-4.1-nano": { input: 0.1, output: 0.4, cachedInput: 0.025 },
  };

// The bundled CLI supports the app-server subcommand, but no remote
// app-server sign-in for `codex exec`. Never fall back to a billable key.
export { CODEX_APP_SERVER_ERROR } from "@optio/shared";

export function checkCodexAuthMode(mode?: string) {
  if (mode === "app-server") throw new Error(CODEX_APP_SERVER_ERROR);
  if (mode !== undefined && mode !== "api-key" && mode !== "bedrock") {
    throw new Error(CODEX_AUTH_MODE_ERROR);
  }
}

export class CodexAdapter implements AgentAdapter {
  readonly type = "codex";
  readonly displayName = "OpenAI Codex";

  validateSecrets(
    availableSecrets: string[],
    codexAuthMode?: CodexAuthMode,
  ): { valid: boolean; missing: string[] } {
    checkCodexAuthMode(codexAuthMode);
    const missing =
      codexAuthMode === "bedrock" || availableSecrets.includes("OPENAI_API_KEY")
        ? []
        : ["OPENAI_API_KEY"];
    return { valid: missing.length === 0, missing };
  }

  buildContainerConfig(input: AgentTaskInput): AgentContainerConfig {
    checkCodexAuthMode(input.codexAuthMode);
    // Use the pre-rendered prompt from the template system, or fall back to raw prompt
    const prompt = input.renderedPrompt ?? this.buildPrompt(input);

    const env: Record<string, string> = {
      OPTIO_TASK_ID: input.taskId,
      OPTIO_REPO_URL: input.repoUrl,
      OPTIO_REPO_BRANCH: input.repoBranch,
      OPTIO_PROMPT: prompt,
      OPTIO_AGENT_TYPE: "codex",
      OPTIO_BRANCH_NAME: `${TASK_BRANCH_PREFIX}${input.taskId}`,
    };
    // Model and reasoning effort (Codex shares Copilot's copilotModel /
    // copilotEffort settings); the task worker turns them into flags.
    if (input.copilotModel) env.OPTIO_CODEX_MODEL = input.copilotModel;
    if (input.copilotEffort) env.OPTIO_CODEX_EFFORT = input.copilotEffort;

    const requiredSecrets: string[] = [];

    if (input.codexAuthMode === "bedrock") {
      // A model provider (Amazon Bedrock): AWS region + credentials in env and
      // `-c model_provider="amazon-bedrock"` (see codexModelFlags) — no OpenAI key.
      env.OPTIO_CODEX_AUTH_MODE = "bedrock";
      Object.assign(env, input.modelProviderEnv ?? {});
      if (input.codexProviderConfig?.length) {
        env.OPTIO_CODEX_PROVIDER_CONFIG = JSON.stringify(input.codexProviderConfig);
      }
    } else {
      env.OPTIO_CODEX_AUTH_MODE = "api-key";
      requiredSecrets.push("OPENAI_API_KEY");
    }

    const setupFiles: AgentContainerConfig["setupFiles"] = [];

    // Write the task file into the worktree
    if (input.taskFileContent && input.taskFilePath) {
      setupFiles.push({
        path: input.taskFilePath,
        content: input.taskFileContent,
      });
    }

    return {
      env,
      requiredSecrets,
      setupFiles,
    };
  }

  parseResult(exitCode: number, logs: string): AgentResult {
    return parseAllLines(this.createResultParser(), exitCode, logs);
  }

  createResultParser(recorded?: ConversationUsage | null): AgentResultParser {
    // Extract the PR URL from anywhere in the output (its first mention)
    const pr = firstPrMatch(/^https:\/\/github\.com\/[^\s"]+\/pull\/\d+/);
    const parsed = this.logParser(recorded);
    return {
      conversation: parsed.conversation,
      push(line) {
        pr.push(line);
        parsed.push(line);
      },
      finish(exitCode) {
        const prMatch = pr.value;

        // Parse NDJSON lines to extract structured data
        const {
          costUsd,
          errorMessage,
          hasError,
          summary,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          costBasis,
          model,
        } = parsed.done();

        const success = exitCode === 0 && !hasError;

        return {
          success,
          prUrl: prMatch?.[0],
          costUsd,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          costBasis,
          model,
          summary:
            summary ??
            (success ? "Agent completed successfully" : `Agent exited with code ${exitCode}`),
          error: !success ? (errorMessage ?? `Exit code: ${exitCode}`) : undefined,
        };
      },
    };
  }

  private logParser(recorded?: ConversationUsage | null): {
    push(line: string): void;
    conversation(): ConversationUsage | undefined;
    done(): {
      model?: string;
      costUsd?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      costBasis?: "reported" | "estimated";
      errorMessage?: string;
      hasError: boolean;
      summary?: string;
    };
  } {
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedTokens = 0;
    // A resumed thread's usage is the whole thread's.
    const meter = new ConversationMeter(recorded);
    const total = () =>
      totalInputTokens || totalOutputTokens
        ? {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            cachedTokens: totalCachedTokens,
          }
        : undefined;
    let directCost: number | undefined;
    let model: string | undefined;
    let errorMessage: string | undefined;
    let hasError = false;
    let lastAssistantMessage: string | undefined;

    const push = (line: string): void => {
      if (!line.trim()) return;

      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        // Not JSON — check for error patterns in raw text
        if (!errorMessage && isRawTextError(line)) {
          errorMessage = line.trim();
          hasError = true;
          // Log raw error for diagnostics (helps catch API key issues, auth failures, etc.)
          console.warn(`[codex] Raw error: ${errorMessage}`);
        }
        return;
      }

      if (event.type === "optio.prior-usage") {
        const usage = event.total_token_usage;
        if (usage)
          meter.prior({
            inputTokens: usage.input_tokens || 0,
            outputTokens: usage.output_tokens || 0,
            cachedTokens: usage.cached_input_tokens || 0,
          });
        return;
      }
      meter.output(event.type === "thread.started" ? event.thread_id : undefined);

      // Extract model name
      if (event.model && !model) {
        model = event.model;
      }

      // OpenAI structured API error envelope: { error: { message, type, code } }
      if (event.error && typeof event.error === "object" && event.error.message) {
        errorMessage = event.error.message;
        hasError = true;
        return;
      }

      // Error events: { type: "error", message: "..." }
      if (event.type === "error") {
        errorMessage = event.message ?? event.error ?? JSON.stringify(event);
        hasError = true;
        return;
      }

      // Track assistant messages for summary
      if (event.type === "message" && event.role === "assistant" && event.content) {
        if (typeof event.content === "string") {
          lastAssistantMessage = event.content;
        }
      }
      if (event.type === "item.completed" && event.item?.type === "agent_message") {
        if (typeof event.item.text === "string") {
          lastAssistantMessage = event.item.text;
        }
      }

      // Extract usage data — may appear in multiple places
      const usage = event.usage ?? event.response?.usage;
      if (usage) {
        if (usage.input_tokens) totalInputTokens += usage.input_tokens;
        if (usage.output_tokens) totalOutputTokens += usage.output_tokens;
        if (usage.cache_creation_input_tokens)
          totalInputTokens += usage.cache_creation_input_tokens;
        if (usage.cache_read_input_tokens) totalInputTokens += usage.cache_read_input_tokens;
        // Also handle OpenAI-style naming
        if (usage.prompt_tokens) totalInputTokens += usage.prompt_tokens;
        if (usage.completion_tokens) totalOutputTokens += usage.completion_tokens;
        // Cached tokens (discounted pricing)
        if (usage.cached_input_tokens) totalCachedTokens += usage.cached_input_tokens;
        if (usage.cached_tokens) totalCachedTokens += usage.cached_tokens;
        if (usage.prompt_tokens_details?.cached_tokens)
          totalCachedTokens += usage.prompt_tokens_details.cached_tokens;
      }

      // Capture direct cost without returning early — subsequent lines may
      // contain error events or additional messages that we still need to parse.
      if (event.total_cost_usd != null) {
        directCost = event.total_cost_usd;
      }
    };

    const done = () => {
      const thread = total();
      const {
        inputTokens = 0,
        outputTokens = 0,
        cachedTokens = 0,
      } = thread ? meter.own(thread) : {};
      // Prefer direct cost from the agent over token-calculated cost
      let costUsd: number | undefined = directCost;
      if (costUsd == null && (inputTokens > 0 || outputTokens > 0)) {
        const shared = priceForModel(model);
        const pricing = shared
          ? { ...shared, cachedInput: shared.cacheRead }
          : model
            ? CODEX_MODEL_PRICING[model]
            : undefined;
        // Cached tokens are a subset of input tokens and charged at a discounted rate
        const nonCachedInputTokens = Math.max(0, inputTokens - cachedTokens);
        const cachedRate = pricing ? (pricing.cachedInput ?? pricing.input * 0.25) : 0;
        costUsd = pricing
          ? (nonCachedInputTokens / 1_000_000) * pricing.input +
            (cachedTokens / 1_000_000) * cachedRate +
            (outputTokens / 1_000_000) * pricing.output
          : undefined;
      }

      return {
        costUsd,
        model,
        inputTokens: inputTokens || undefined,
        outputTokens: outputTokens || undefined,
        cacheReadTokens: cachedTokens,
        costBasis: directCost == null ? ("estimated" as const) : ("reported" as const),
        errorMessage,
        hasError,
        summary: lastAssistantMessage ? truncate(lastAssistantMessage, 200) : undefined,
      };
    };

    return { push, done, conversation: () => meter.conversation(total()) };
  }

  private buildPrompt(input: AgentTaskInput): string {
    const parts = [input.prompt, "", "Instructions:", "- Work on the task described above."];
    if (input.taskFilePath) {
      parts.push(`- Read the task file at ${input.taskFilePath} for full details.`);
    }
    parts.push(
      "- When you are done, create a pull request using the gh CLI.",
      `- Use branch name: ${TASK_BRANCH_PREFIX}${input.taskId}`,
      "- Write a clear PR title and description summarizing your changes.",
    );
    if (input.additionalContext) {
      parts.push("", "Additional context:", input.additionalContext);
    }
    return parts.join("\n");
  }
}

function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + "\u2026";
}

/** Detect common Codex/OpenAI error patterns in non-JSON output lines */
function isRawTextError(line: string): boolean {
  // Auth / API key errors
  if (
    /error|failed|fatal/i.test(line) &&
    /OPENAI_API_KEY|api\.openai\.com|authentication|unauthorized|quota/i.test(line)
  ) {
    return true;
  }
  // Model not found
  if (
    /model_not_found|does not exist/i.test(line) ||
    inOrder(line, "model", "not found") ||
    inOrder(line, "invalid", "model")
  ) {
    return true;
  }
  // Context length exceeded
  if (/context.?length|maximum.?context|token.?limit|too many tokens/i.test(line)) {
    return true;
  }
  // Content filter / safety
  if (/content.?filter|content.?policy|safety.?system|flagged/i.test(line)) {
    return true;
  }
  // Server errors
  if (/server.?error|internal.?error|service.?unavailable|503|502/i.test(line)) {
    return true;
  }
  return false;
}
