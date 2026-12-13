/**
 * Finds the candidate keywords in a prompt: what a harness might act on.
 * Whether one does is `checkPromptKeywords`'s call (check.ts); this only
 * says where each candidate is and where it sits in the prompt.
 *
 * Prompts are templates (`{{param}}`, `{{#if flag}}…{{/if}}`): the markers
 * are never keywords themselves, a leading `{{#if}}` does not stop a slash
 * command from being the prompt's first word, and a keyword inside a block
 * is marked `conditional` (it is only there when the block renders).
 */

import { CODEX_GOAL_REQUEST } from "./catalog.js";

export type PromptTokenType =
  | "goal-request"
  /** `/name` at the start of a line. */
  | "slash"
  /** `$name` (Codex's skill mention). */
  | "dollar"
  /** `ultrathink`. */
  | "ultrathink"
  /** A phrase that used to raise thinking and no longer does ("think hard"). */
  | "retired-thinking"
  /** `@path` that looks like a file (has a `/` or a `.`). */
  | "mention";

export interface PromptToken {
  type: PromptTokenType;
  /** Offsets into the prompt, end exclusive. */
  start: number;
  end: number;
  /** The token as written (`/goal`, `$deploy`, `@src/a.ts`). */
  text: string;
  /** The name without its sigil (`goal`, `deploy`, `src/a.ts`). */
  name: string;
  /** The prompt's first word (leading whitespace and template markers aside). */
  atStart: boolean;
  /** Inside a `{{#if}}` block, so only present when it renders. */
  conditional: boolean;
  /** The condition after a leading goal command. */
  rest: string;
}

const MARKER = /\{\{[^{}]*\}\}/g;

/** The prompt with every `{{…}}` marker blanked out (same length), and the if-depth at each offset. */
function maskTemplate(prompt: string): { masked: string; depthAt: (i: number) => number } {
  const depth = new Uint32Array(prompt.length + 1);
  let level = 0;
  let last = 0;
  const masked = prompt.replace(MARKER, (m, offset: number) => {
    const inner = m.slice(2, -2).trim();
    if (!/^#if\b|^\/if$/.test(inner)) return "_".repeat(m.length);
    depth.fill(level, last, offset);
    last = offset + m.length;
    level = inner.startsWith("#") ? level + 1 : Math.max(0, level - 1);
    return " ".repeat(m.length);
  });
  depth.fill(level, last);
  return { masked, depthAt: (i) => depth[i] };
}

const SLASH = /(^|\n)([ \t]*)\/([A-Za-z][\w:.-]*)(?=[ \t\r\n]|$)/g;
// Codex's mention grammar: `$` then [A-Za-z0-9_:-]+ (skills/src/mentions.rs).
// A name must start with a letter here, so `$1` and `$(…)` are not flagged.
const DOLLAR = /(?<![\w$\\])\$([A-Za-z][A-Za-z0-9_:-]*)/g;
const ULTRATHINK = /\bultrathink\b/gi;
const RETIRED = /\b(think (?:hard|harder|more|a lot|longer|deeply)|megathink)\b/gi;
const MENTION = /(?<![\w@`])@((?:\.{1,2}\/|\/|~\/)?[\w-][\w.-]*(?:\/[\w.-]+)*\/?)/g;

export function findPromptTokens(prompt: string): PromptToken[] {
  const { masked, depthAt } = maskTemplate(prompt);
  const firstContent = masked.search(/\S/);
  const tokens: PromptToken[] = [];
  const push = (type: PromptTokenType, start: number, text: string, name: string) => {
    const end = start + text.length;
    tokens.push({
      type,
      start,
      end,
      text,
      name,
      atStart: start === firstContent,
      conditional: depthAt(start) > 0,
      rest:
        start === firstContent && (type === "goal-request" || (type === "slash" && name === "goal"))
          ? prompt
              .slice(end)
              .replace(/\{\{\s*\/if\s*\}\}/g, " ")
              .trim()
          : "",
    });
  };

  if (prompt.trimStart().startsWith(CODEX_GOAL_REQUEST.trimEnd())) {
    push("goal-request", firstContent, CODEX_GOAL_REQUEST.trimEnd(), "create_goal");
  }
  for (const m of masked.matchAll(SLASH)) {
    const start = m.index + m[1].length + m[2].length;
    push("slash", start, `/${m[3]}`, m[3]);
  }
  for (const m of masked.matchAll(DOLLAR)) {
    if (masked[m.index + m[0].length] === "{") continue;
    push("dollar", m.index, m[0], m[1]);
  }
  for (const m of masked.matchAll(ULTRATHINK)) push("ultrathink", m.index, m[0], m[0]);
  for (const m of masked.matchAll(RETIRED)) push("retired-thinking", m.index, m[0], m[0]);
  for (const m of masked.matchAll(MENTION)) {
    // A sentence's full stop is not part of the path.
    const name = m[1].replace(/\.+$/, "");
    if (!/[./]/.test(name)) continue; // @someone is a person, not a file
    push("mention", m.index, `@${name}`, name);
  }
  return tokens.sort((a, b) => a.start - b.start);
}
