import type { LocalClaimAgent } from "../types/local.js";

/**
 * A resume key as a person pastes it to claim a session started outside
 * Optio: the bare id, or what they had in hand — `claude --resume <id>`,
 * `codex resume <id>`, the transcript's path. Claude Code session ids are
 * UUIDv4 and Codex thread ids UUIDv7; both are just UUIDs, so the id alone
 * never says which agent wrote it — the words around it may, and otherwise
 * the machine finds out from which transcript it has.
 */
export interface ParsedSessionKey {
  /** The session id, lower-case. */
  sessionId: string;
  /** The agent, when the pasted text names it. */
  agent?: LocalClaimAgent;
}

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

/** A session id as the API takes it: a UUID and nothing else. */
export const CLAIM_SESSION_ID_RE = new RegExp(`^${UUID}$`);

/** The longest text `parseSessionKey` looks at (a pasted command line, a path). */
const MAX_KEY_LENGTH = 1000;

/**
 * The session id (and agent, when named) in a pasted resume key, or null
 * when there is no id in it or more than one different one.
 */
export function parseSessionKey(input: string): ParsedSessionKey | null {
  const text = input.trim();
  if (!text || text.length > MAX_KEY_LENGTH) return null;
  const ids = new Set([...text.matchAll(new RegExp(UUID, "g"))].map((m) => m[0].toLowerCase()));
  if (ids.size !== 1) return null;
  const [sessionId] = ids;
  return { sessionId, ...agentOf(text) };
}

function agentOf(text: string): { agent?: LocalClaimAgent } {
  const lower = text.toLowerCase();
  if (/(^|[\s/])codex(\s|$)/.test(lower) || /(^|\/)rollout-[^/]*\.jsonl$/.test(lower)) {
    return { agent: "codex" };
  }
  if (/(^|[\s/])claude(\s|$)/.test(lower) || /\/\.claude\/projects\//.test(lower)) {
    return { agent: "claude-code" };
  }
  return {};
}

/** The agents of some sessions, named: "Codex", "Claude Code and Codex". */
export function agentNames(sessions: Array<{ agent: LocalClaimAgent }>): string {
  const names: Record<LocalClaimAgent, string> = { "claude-code": "Claude Code", codex: "Codex" };
  const present = new Set(sessions.map((s) => s.agent));
  return (["claude-code", "codex"] as const)
    .filter((agent) => present.has(agent))
    .map((agent) => names[agent])
    .join(" and ");
}
