/**
 * The words in a prompt that an agent harness acts on, as opposed to reading
 * them as text: slash commands, skill mentions, mode switches, thinking
 * keywords, file mentions. One entry per keyword per harness, each with the
 * place in the prompt it has to sit and the docs that say so.
 *
 * Verified in December 2026 against Claude Code 2.1.341 and Codex 0.177
 * (docs/prompt-keywords.md has the sources and the probes). Only keywords a
 * harness acts on in the way Optio runs it — `claude -p` / stream-json and
 * `codex exec` in a pod, the CLI's own launch on a machine — are listed. The
 * other runtimes (Gemini, OpenCode, Copilot, Cursor, OpenClaw, Pi) have no
 * entries: Optio does not rely on any prompt keyword of theirs.
 */

/** A runtime with keywords in the catalog (the `agentType` values). */
export type KeywordHarness = "claude-code" | "codex";

export const KEYWORD_HARNESSES: readonly KeywordHarness[] = ["claude-code", "codex"];

export const KEYWORD_HARNESS_LABEL: Record<KeywordHarness, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
};

export type KeywordKind = "command" | "skill" | "mode" | "thinking" | "mention";

/**
 * Where a keyword has to be for the harness to act on it: `start` — the
 * prompt's first word (Claude Code runs a slash command only when the
 * message begins with it); `anywhere` — any place in the message.
 */
export type KeywordPosition = "start" | "anywhere";

export interface KeywordEntry {
  /** Stable id (`claude-code:goal`). */
  id: string;
  harness: KeywordHarness;
  kind: KeywordKind;
  /** How it is written, for the help list (`/goal <condition>`). */
  syntax: string;
  /** What the harness does with it, in one sentence. */
  description: string;
  position: KeywordPosition;
  /** The oldest harness version that acts on it, when the docs give one. */
  minVersion?: string;
  docsUrl: string;
}

const CLAUDE_GOAL_DOCS = "https://code.claude.com/docs/en/goal";
const CLAUDE_SKILLS_DOCS = "https://code.claude.com/docs/en/skills";
const CLAUDE_ULTRATHINK_DOCS =
  "https://code.claude.com/docs/en/model-config#use-ultrathink-for-one-off-deep-reasoning";
const CLAUDE_MENTION_DOCS =
  "https://code.claude.com/docs/en/common-workflows#reference-files-and-directories";
const CODEX_SKILLS_DOCS = "https://developers.openai.com/codex/skills";
const CODEX_GOAL_DOCS =
  "https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex";

export const PROMPT_KEYWORDS: readonly KeywordEntry[] = [
  {
    id: "claude-code:goal",
    harness: "claude-code",
    kind: "mode",
    syntax: "/goal <condition>",
    description:
      "Claude keeps taking turns until an evaluator judges the goal met or impossible, subject to run limits.",
    position: "start",
    minVersion: "2.1.139",
    docsUrl: CLAUDE_GOAL_DOCS,
  },
  {
    id: "claude-code:skill",
    harness: "claude-code",
    kind: "skill",
    syntax: "/<skill-name>",
    description: "Claude Code passes the rest of the prompt to this skill or custom command.",
    position: "start",
    docsUrl: CLAUDE_SKILLS_DOCS,
  },
  {
    id: "claude-code:ultrathink",
    harness: "claude-code",
    kind: "thinking",
    syntax: "ultrathink",
    description: "Asks for deeper reasoning on this turn without changing the effort setting.",
    position: "anywhere",
    docsUrl: CLAUDE_ULTRATHINK_DOCS,
  },
  {
    id: "claude-code:mention",
    harness: "claude-code",
    kind: "mention",
    syntax: "@path/to/file",
    description: "Includes the file's contents (or a directory's listing) with the prompt.",
    position: "anywhere",
    docsUrl: CLAUDE_MENTION_DOCS,
  },
  {
    id: "codex:skill",
    harness: "codex",
    kind: "skill",
    syntax: "$<skill-name>",
    description: "Loads the skill's instructions into the turn.",
    position: "anywhere",
    docsUrl: CODEX_SKILLS_DOCS,
  },
  {
    id: "codex:goal",
    harness: "codex",
    kind: "mode",
    syntax: "/goal <objective>",
    description:
      "Codex treats /goal as a command in its own composer. In a launch prompt, ask it to create a goal explicitly.",
    position: "start",

    docsUrl: CODEX_GOAL_DOCS,
  },
];

export function keywordEntry(id: string): KeywordEntry | undefined {
  return PROMPT_KEYWORDS.find((e) => e.id === id);
}

/** The catalog's harness for an agent type, or null when it has no keywords. */
export function keywordHarness(agentType: string | null | undefined): KeywordHarness | null {
  return agentType === "claude-code" || agentType === "codex" ? agentType : null;
}

/**
 * Phrases that used to raise Claude Code's thinking budget and no longer do:
 * it passes them through as ordinary text (the ultrathink docs above).
 */
export const RETIRED_THINKING_PHRASES = [
  "think hard",
  "think harder",
  "think more",
  "think a lot",
  "think longer",
  "think deeply",
  "megathink",
] as const;

/**
 * Names Codex never treats as a skill mention (its `is_common_env_var`), so
 * `$HOME` in a prompt is not flagged.
 */
export const CODEX_IGNORED_MENTIONS = new Set([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "PWD",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TERM",
  "XDG_CONFIG_HOME",
]);

/** Common built-ins. The CLI version, account and interaction mode determine availability. */
export const CLAUDE_COMMANDS = new Set([
  "model",
  "effort",
  "fast",
  "color",
  "rename",
  "mcp",
  "config",
  "output-style",
  "plan",
  "review",
  "code-review",
  "security-review",
  "compact",
  "init",
  "help",
  "permissions",
  "loop",
  "batch",
  "context",
  "clear",
  "resume",
  "diff",
  "status",
  "agents",
  "skills",
  "usage",
  "btw",
  "branch",
  "fork",
  "memory",
  "doctor",
]);

// Codex 0.177.3, codex-rs/tui/src/slash_command.rs
export const CODEX_COMPOSER_COMMANDS = new Set([
  "mention",
  "experimental",
  "debug-config",
  "ps",
  "rollout",
  "subagents",
  "apps",
  "plan",
  "review",
  "init",
  "diff",
  "model",
  "status",
  "skills",
  "compact",
  "agents",
]);

/** A visible, editable request. The model chooses whether to call the goal tool. */
export const CODEX_GOAL_REQUEST =
  "Use the create_goal tool to set and pursue the following objective.\n";
