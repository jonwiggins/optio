export type { AgentAdapter, AgentResultParser } from "./types.js";
export type { ConversationUsage } from "./conversation-usage.js";
export { ClaudeCodeAdapter } from "./claude-code.js";
export { CodexAdapter, CODEX_APP_SERVER_ERROR, checkCodexAuthMode } from "./codex.js";
export { CopilotAdapter } from "./copilot.js";
export { OpenCodeAdapter, OPENCODE_PLACEHOLDER_KEY, OPENCODE_PROVIDER_KEYS } from "./opencode.js";
export {
  OPENCODE_AUTO_APPROVE_FLAG,
  OPENCODE_GLOBAL_AGENTS_MD,
  OPENCODE_GLOBAL_AGENTS_MD_PATH,
  opencodeHeadlessEnabled,
  opencodeHeadlessPermission,
} from "./opencode-headless.js";
export { GeminiAdapter } from "./gemini.js";
export { OpenClawAdapter } from "./openclaw.js";
export { PiAdapter, PI_PROVIDER_KEYS } from "./pi.js";
export { CursorAdapter } from "./cursor.js";

import type { AgentAdapter } from "./types.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexAdapter } from "./codex.js";
import { CopilotAdapter } from "./copilot.js";
import { OpenCodeAdapter } from "./opencode.js";
import { GeminiAdapter } from "./gemini.js";
import { OpenClawAdapter } from "./openclaw.js";
import { PiAdapter } from "./pi.js";
import { CursorAdapter } from "./cursor.js";

const adapters: Record<string, AgentAdapter> = {
  "claude-code": new ClaudeCodeAdapter(),
  codex: new CodexAdapter(),
  copilot: new CopilotAdapter(),
  gemini: new GeminiAdapter(),
  opencode: new OpenCodeAdapter(),
  cursor: new CursorAdapter(),
  pi: new PiAdapter(),
};

// OpenClaw is experimental — only register when explicitly enabled
if (process.env.OPTIO_OPENCLAW_ENABLED === "true") {
  adapters.openclaw = new OpenClawAdapter();
}

export function getAdapter(type: string): AgentAdapter {
  const adapter = adapters[type];
  if (!adapter) {
    if (type === "openclaw" && process.env.OPTIO_OPENCLAW_ENABLED !== "true") {
      throw new Error(
        "OpenClaw adapter is disabled. Set OPTIO_OPENCLAW_ENABLED=true to enable it.",
      );
    }
    throw new Error(`Unknown agent type: ${type}. Available: ${Object.keys(adapters).join(", ")}`);
  }
  return adapter;
}

export function getAvailableAdapters(): AgentAdapter[] {
  return Object.values(adapters);
}
