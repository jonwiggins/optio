/**
 * Which keywords in a prompt the work's harness will act on, and which it
 * won't (and why): the wrong harness, the wrong place in the prompt, a skill
 * the work doesn't have, or a prompt Optio doesn't hand over as the agent's
 * first message.
 */
import { CODEX_SKILL_NAME_LIMIT, codexSkillNameTooLong, type PromptSkill } from "./skills.js";
import type { WorkKind } from "../work/spec.js";
import {
  CLAUDE_COMMANDS,
  CODEX_COMPOSER_COMMANDS,
  CODEX_GOAL_REQUEST,
  CODEX_IGNORED_MENTIONS,
  KEYWORD_HARNESS_LABEL,
  keywordEntry,
  keywordHarness,
  type KeywordHarness,
  type KeywordKind,
} from "./catalog.js";
import { findPromptTokens, type PromptToken } from "./parse.js";

/**
 * How Optio hands the prompt to the agent:
 * - `start` — the prompt is the agent's first message, from its first word
 *   (a Job in a pod; every run on a machine);
 * - `embedded` — inside the first message, after the agent's role and notes
 *   (a persistent agent's initial prompt);
 * - `file` — in a task file the agent is told to read (a Repo Task or a
 *   scheduled Task in a pod: the repo's prompt template comes first).
 */
export type PromptDelivery = "start" | "embedded" | "file";

/** How a piece of work's prompt reaches its agent; null when it asks for none. */
export function promptDeliveryFor(kind: WorkKind, local: boolean): PromptDelivery | null {
  if (kind === "pod-session") return null;
  if (local) return "start";
  switch (kind) {
    case "repo-task":
    case "repo-blueprint":
      return "file";
    case "persistent-agent":
      return "embedded";
    default:
      return "start";
  }
}

export interface KeywordContext {
  /** The agent type (`claude-code`, `codex`, …); null = not known yet (a saved prompt). */
  harness: string | null;
  /** How the prompt reaches the agent; null = not known. */
  delivery: PromptDelivery | null;
  /**
   * The skills the work could have, and whether it will (its environment):
   * null = not known (work on a machine uses the machine's own).
   */
  skills: PromptSkill[] | null;
}

/** `active`: the harness acts on it here. `warning`: it won't, though it looks meant to. */
export type KeywordSeverity = "active" | "info" | "warning";

export interface CheckedKeyword {
  token: PromptToken;
  kind: KeywordKind;
  severity: KeywordSeverity;
  /** One sentence for the tooltip and the list under the editor. */
  message: string;
  /** The harnesses that act on this kind of token. */
  harnesses: KeywordHarness[];
  docsUrl?: string;
}

const DELIVERY_NOTE: Record<Exclude<PromptDelivery, "start">, string> = {
  file: "Optio gives a Repo Task's agent this prompt in a task file it reads, after the repo's prompt template, so it arrives as text.",
  embedded:
    "Optio puts a persistent agent's role and notes before this prompt, so it is not the start of the agent's message.",
};

function runtimeName(harness: string): string {
  const known = keywordHarness(harness);
  if (known) return KEYWORD_HARNESS_LABEL[known];
  return harness.charAt(0).toUpperCase() + harness.slice(1);
}

function skillNamed(ctx: KeywordContext, name: string) {
  return (
    ctx.skills?.find((s) => s.name === name && s.on) ?? ctx.skills?.find((s) => s.name === name)
  );
}

const off = (name: string, ctx: KeywordContext) =>
  ctx.delivery === null
    ? `The skill ${name} is off by default. Check Where → Environment when using this prompt.`
    : `The skill ${name} is off for this work. Enable it under Where → Environment.`;

function checkSlash(t: PromptToken, ctx: KeywordContext): CheckedKeyword | null {
  const harness = ctx.harness ? keywordHarness(ctx.harness) : null;
  const skill = skillNamed(ctx, t.name);
  const notFirst = (what: string) =>
    `${what} only as the prompt's first word. Here Claude reads it as text.`;

  if (t.name === "goal") {
    const claude = keywordEntry("claude-code:goal")!;
    const codex = keywordEntry("codex:goal")!;
    const base = { token: t, kind: "mode" as const, harnesses: ["claude-code" as const] };
    if (harness === "claude-code") {
      const docsUrl = claude.docsUrl;
      if (!t.atStart)
        return { ...base, severity: "warning", docsUrl, message: notFirst("/goal sets a goal") };
      if (ctx.delivery && ctx.delivery !== "start")
        return {
          ...base,
          severity: "warning",
          docsUrl,
          message: `/goal won't set a goal here. ${DELIVERY_NOTE[ctx.delivery]}`,
        };
      if (!t.rest)
        return {
          ...base,
          severity: "warning",
          docsUrl,
          message: "/goal needs a condition. Say what must be true when the work is done.",
        };
      if (/^(clear|stop|off|reset|none|cancel)$/i.test(t.rest))
        return {
          ...base,
          severity: "warning",
          docsUrl,
          message:
            "This clears the current goal. Give /goal a completion condition to start a new one.",
        };
      if (!ctx.delivery)
        return {
          ...base,
          severity: "info",
          docsUrl,
          message:
            "Claude sets a goal if the rendered prompt starts its first message. Repo task files do not run slash commands.",
        };
      return {
        ...base,
        severity: "active",
        docsUrl,
        message: `${claude.description} Needs Claude Code ${claude.minVersion}+.`,
      };
    }
    if (harness === "codex")
      return {
        ...base,
        severity: "warning",
        docsUrl: codex.docsUrl,
        message:
          "Codex runs /goal only when it is typed into its own composer. Use Request goal to ask Codex explicitly. For more reasoning time, choose GPT-6.3-Astra and Persistent under Who.",
      };
    if (ctx.harness)
      return {
        ...base,
        severity: "info",
        docsUrl: claude.docsUrl,
        message: `Optio cannot verify /goal for ${runtimeName(ctx.harness)}.`,
      };
    return {
      ...base,
      severity: "info",
      docsUrl: claude.docsUrl,
      message:
        "Claude Code sets a goal when this starts its first message. Codex reads the launch prompt as text.",
    };
  }

  const claudeSkill = keywordEntry("claude-code:skill")!;
  const skillBase = {
    token: t,
    kind: "skill" as const,
    harnesses: ["claude-code" as const],
    docsUrl: claudeSkill.docsUrl,
  };

  if (harness === "claude-code") {
    if (t.atStart && CLAUDE_COMMANDS.has(t.name)) {
      return {
        ...skillBase,
        kind: "command",
        docsUrl: "https://code.claude.com/docs/en/commands",
        severity: ctx.delivery && ctx.delivery !== "start" ? "warning" : "info",
        message:
          ctx.delivery && ctx.delivery !== "start"
            ? `/${t.name} won't run here. ${DELIVERY_NOTE[ctx.delivery]}`
            : `/${t.name} is a Claude Code command. Some built-ins require an interactive session.`,
      };
    }
    if (t.atStart && !skill && CODEX_COMPOSER_COMMANDS.has(t.name))
      return {
        ...skillBase,
        kind: "command",
        harnesses: ["codex"],
        docsUrl: "https://developers.openai.com/codex/cli/slash-commands",
        severity: "warning",
        message: `/${t.name} is a Codex composer command. Claude Code would need a matching skill or custom command.`,
      };
    if (skill) {
      if (!skill.on) return { ...skillBase, severity: "warning", message: off(t.name, ctx) };
      if (!t.atStart)
        return {
          ...skillBase,
          severity: "info",
          message: `Claude runs /${t.name} only when it is the prompt's first word; here it is text (Claude may still use the skill on its own).`,
        };
      if (ctx.delivery && ctx.delivery !== "start")
        return {
          ...skillBase,
          severity: "warning",
          message: `/${t.name} won't run the skill here. ${DELIVERY_NOTE[ctx.delivery]}`,
        };
      return {
        ...skillBase,
        severity: ctx.delivery ? "active" : "info",
        message: ctx.delivery
          ? claudeSkill.description
          : "Enabled by default. Claude runs this skill if it starts the first message.",
      };
    }
    if (!t.atStart) return null;
    if (ctx.skills === null)
      return {
        ...skillBase,
        severity: "info",
        message: `Claude Code runs /${t.name} if a skill or command by that name is installed where it runs.`,
      };
    return {
      ...skillBase,
      severity: "warning",
      message: `Optio lists no skill or command named ${t.name}. Check the repo or add a skill under Where → Environment.`,
    };
  }

  if (harness === "codex") {
    if (skill)
      return {
        ...skillBase,
        harnesses: ["codex"],
        docsUrl: keywordEntry("codex:skill")!.docsUrl,
        severity: "warning",
        message: `Codex invokes skills as $${t.name}.`,
      };
    if (!t.atStart) return null;
    return {
      ...skillBase,
      kind: "command",
      harnesses: [],
      docsUrl: "https://developers.openai.com/codex/cli/slash-commands",
      severity: "warning",
      message: `Codex reads /${t.name} as text. Its slash commands run in its terminal UI.`,
    };
  }

  if (!t.atStart && !skill) return null;
  if (ctx.harness)
    return {
      ...skillBase,
      severity: "info",
      message: `Optio cannot verify /${t.name} for ${runtimeName(ctx.harness)}.`,
    };
  return {
    ...skillBase,
    severity: "info",
    message: `Claude Code runs a skill or command named ${t.name} when /${t.name} starts the prompt. Codex reads it as text.`,
  };
}

function checkDollar(t: PromptToken, ctx: KeywordContext): CheckedKeyword | null {
  const harness = ctx.harness ? keywordHarness(ctx.harness) : null;
  const entry = keywordEntry("codex:skill")!;
  const skill = skillNamed(ctx, t.name);
  // `$GITHUB_TOKEN` is a variable, not a skill, unless a skill has that name.
  if (CODEX_IGNORED_MENTIONS.has(t.name.toUpperCase()) || (!skill && /^[A-Z0-9_]+$/.test(t.name)))
    return null;
  const base = {
    token: t,
    kind: "skill" as const,
    harnesses: ["codex" as const],
    docsUrl: entry.docsUrl,
  };
  if (harness === "codex") {
    if (skill) {
      if (!skill.on) return { ...base, severity: "warning", message: off(t.name, ctx) };
      if (ctx.delivery === "file")
        return {
          ...base,
          severity: "warning",
          message: `$${t.name} won't load the skill here. ${DELIVERY_NOTE.file}`,
        };
      return {
        ...base,
        severity: ctx.delivery ? "active" : "info",
        message: ctx.delivery
          ? entry.description
          : "Enabled by default. Codex loads this skill when mentioned in a direct prompt.",
      };
    }
    const bare = t.name.replace(/[:-]+$/, "");
    if (bare !== t.name && skillNamed(ctx, bare))
      return {
        ...base,
        severity: "warning",
        message: `Codex reads this as a skill named "${t.name}". Please put a space after $${bare}.`,
      };
    if (ctx.skills === null)
      return {
        ...base,
        severity: "info",
        message: `Codex loads the skill ${t.name} if one by that name is installed where it runs.`,
      };
    return {
      ...base,
      severity: "warning",
      message: `Optio lists no skill named ${t.name}. Check the repo or add a skill under Where → Environment.`,
    };
  }
  if (harness === "claude-code") {
    if (!skill && !t.name.includes("-")) return null;
    return {
      ...base,
      severity: "warning",
      message: `For Claude Code, start the prompt with /${t.name} to run the skill.`,
    };
  }
  if (ctx.harness) return null;
  return {
    ...base,
    severity: "info",
    message: `Codex loads the skill ${t.name}. Claude Code reads $${t.name} as text.`,
  };
}

function checkUltrathink(t: PromptToken, ctx: KeywordContext): CheckedKeyword {
  const entry = keywordEntry("claude-code:ultrathink")!;
  const base = {
    token: t,
    kind: "thinking" as const,
    harnesses: ["claude-code" as const],
    docsUrl: entry.docsUrl,
  };
  const harness = ctx.harness ? keywordHarness(ctx.harness) : null;
  if (harness === "claude-code") {
    if (ctx.delivery === "file")
      return {
        ...base,
        severity: "warning",
        message: `ultrathink won't raise reasoning here. ${DELIVERY_NOTE.file}`,
      };
    return { ...base, severity: ctx.delivery ? "active" : "info", message: entry.description };
  }
  if (ctx.harness)
    return {
      ...base,
      severity: "info",
      message: `ultrathink is a Claude Code keyword. Optio cannot activate it for ${runtimeName(ctx.harness)}.${
        harness === "codex" ? " Raise Codex's reasoning effort under Who instead." : ""
      }`,
    };
  return { ...base, severity: "info", message: `Claude Code: ${entry.description}` };
}

function checkRetired(t: PromptToken, ctx: KeywordContext): CheckedKeyword | null {
  const harness = ctx.harness ? keywordHarness(ctx.harness) : null;
  if (ctx.harness && harness !== "claude-code") return null;
  return {
    token: t,
    kind: "thinking",
    severity: "info",
    harnesses: [],
    docsUrl: keywordEntry("claude-code:ultrathink")!.docsUrl,
    message: `"${t.text}" is no longer a Claude Code keyword and is read as text. Use ultrathink, or the effort setting under Who.`,
  };
}

function checkMention(t: PromptToken, ctx: KeywordContext): CheckedKeyword | null {
  const harness = ctx.harness ? keywordHarness(ctx.harness) : null;
  const entry = keywordEntry("claude-code:mention")!;
  const base = {
    token: t,
    kind: "mention" as const,
    harnesses: ["claude-code" as const],
    docsUrl: entry.docsUrl,
  };
  if (harness === "claude-code") {
    if (ctx.delivery === "file")
      return {
        ...base,
        severity: "info",
        message: `In a task file Claude sees only the path ${t.name} (it can still open it).`,
      };
    return { ...base, severity: ctx.delivery ? "active" : "info", message: entry.description };
  }
  if (ctx.harness) return null;
  return { ...base, severity: "info", message: `Claude Code: ${entry.description}` };
}

/** Every keyword in the prompt, checked against the work it is for. Non-overlapping, in order. */
export function checkPromptKeywords(prompt: string, ctx: KeywordContext): CheckedKeyword[] {
  // A terminal has no agent: nothing in the prompt is a keyword.
  if (ctx.harness === "") return [];
  const out: CheckedKeyword[] = [];
  let reached = 0;
  for (const t of findPromptTokens(prompt)) {
    if (t.start < reached) continue;
    let checked: CheckedKeyword | null;
    switch (t.type) {
      case "goal-request":
        checked = {
          token: t,
          kind: "mode",
          harnesses: ["codex"],
          docsUrl: keywordEntry("codex:goal")!.docsUrl,
          severity: !t.rest || (ctx.harness && ctx.harness !== "codex") ? "warning" : "info",
          message: !t.rest
            ? "Describe the objective after the goal request."
            : ctx.harness && ctx.harness !== "codex"
              ? "This request uses Codex's goal tool. Claude Code uses /goal at the start of its first message."
              : "This asks Codex to create a goal. The model must call the tool, and the run can still end before the goal is met.",
        };
        break;
      case "slash":
        checked = checkSlash(t, ctx);
        break;
      case "dollar":
        checked = checkDollar(t, ctx);
        break;
      case "ultrathink":
        checked = checkUltrathink(t, ctx);
        break;
      case "retired-thinking":
        checked = checkRetired(t, ctx);
        break;
      case "mention":
        checked = checkMention(t, ctx);
        break;
    }
    if (checked) {
      if (checked.kind === "skill") {
        const warning =
          ctx.harness === "codex" && codexSkillNameTooLong(t.name)
            ? `Codex skips skills with names longer than ${CODEX_SKILL_NAME_LIMIT} characters. Shorten the skill name.`
            : skillNamed(ctx, t.name)?.warning;
        if (warning) checked = { ...checked, severity: "warning", message: warning };
      }
      // Jobs substitute simple parameters only. A literal {{#if}} before a
      // slash command prevents Claude from dispatching the command.
      if (
        ctx.harness === "claude-code" &&
        ctx.delivery === "start" &&
        t.type === "slash" &&
        t.atStart &&
        prompt.slice(0, t.start).trim()
      ) {
        checked = {
          ...checked,
          severity: "warning",
          message:
            "A template marker comes before this command. Jobs leave {{#if}} blocks as text. Put the command first.",
        };
      }
      out.push(checked);
      reached = t.end;
    }
  }
  return out;
}

export interface KeywordSuggestion {
  id: string;
  /** The button's text (`/goal`, `$deploy`). */
  label: string;
  /** What it inserts. */
  insert: string;
  /** `start`: at the very start of the prompt; `cursor`: where the caret is. */
  at: "start" | "cursor";
  description: string;
}

/**
 * The keywords worth one click for this work: only ones its harness acts on
 * where Optio puts the prompt, and not already in it.
 */
export function keywordSuggestions(prompt: string, ctx: KeywordContext): KeywordSuggestion[] {
  const harness = ctx.harness ? keywordHarness(ctx.harness) : null;
  if (!harness) return [];
  const out: KeywordSuggestion[] = [];
  // Codex's /goal is handled by its composer, which launch prompts bypass.
  // A visible request can also be read from a task file.
  if (harness === "codex" && !prompt.trimStart().startsWith(CODEX_GOAL_REQUEST.trimEnd()))
    out.push({
      id: "codex:goal",
      label: "Request goal",
      insert: CODEX_GOAL_REQUEST,
      at: "start",
      description:
        "Ask Codex to use its goal tool. This replaces a leading /goal with an explicit request.",
    });
  if (ctx.delivery === "file") return out;
  const startsWithSlash = /^\s*\//.test(prompt.replace(/\{\{[^{}]*\}\}/g, ""));
  const skills = [
    ...new Set((ctx.skills ?? []).filter((s) => s.on && !s.warning).map((s) => s.name)),
  ]
    .filter((name) =>
      harness === "claude-code"
        ? /^[A-Za-z][\w:.-]*$/.test(name) && name !== "goal" && !CLAUDE_COMMANDS.has(name)
        : /^[A-Za-z][\w:-]*$/.test(name) &&
          !codexSkillNameTooLong(name) &&
          !CODEX_IGNORED_MENTIONS.has(name.toUpperCase()),
    )
    .slice(0, 6);
  if (harness === "claude-code") {
    if ((!ctx.delivery || ctx.delivery === "start") && !startsWithSlash) {
      const goal = keywordEntry("claude-code:goal")!;
      out.push({
        id: "claude-code:goal",
        label: "/goal",
        insert: "/goal ",
        at: "start",
        description: `${goal.description} The prompt becomes the condition.`,
      });
      for (const name of skills)
        out.push({
          id: `claude-code:skill:${name}`,
          label: `/${name}`,
          insert: `/${name} `,
          at: "start",
          description: `Runs the skill ${name}, with the rest of the prompt as its arguments.`,
        });
    }
    if (!/\bultrathink\b/i.test(prompt))
      out.push({
        id: "claude-code:ultrathink",
        label: "ultrathink",
        insert: "ultrathink",
        at: "cursor",
        description: keywordEntry("claude-code:ultrathink")!.description,
      });
  } else {
    for (const name of skills) {
      if (prompt.includes(`$${name}`)) continue;
      out.push({
        id: `codex:skill:${name}`,
        label: `$${name}`,
        insert: `$${name}`,
        at: "cursor",
        description: `Loads the skill ${name} into the turn.`,
      });
    }
  }
  return out;
}

/** The prompt with a suggestion applied, and where the caret goes after it. */
export function applyKeywordSuggestion(
  prompt: string,
  s: KeywordSuggestion,
  cursor: number,
): { prompt: string; cursor: number } {
  if (s.at === "start") {
    const body =
      s.id === "codex:goal"
        ? prompt.trimStart().replace(/^\/goal(?:\s+|$)/, "")
        : prompt.trimStart();
    return { prompt: s.insert + body, cursor: s.insert.length };
  }
  const at = Math.max(0, Math.min(cursor, prompt.length));
  const before = prompt.slice(0, at);
  const after = prompt.slice(at);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = after && !/^\s/.test(after) ? " " : "";
  const text = `${lead}${s.insert}${trail}`;
  return { prompt: before + text + after, cursor: at + text.length };
}
