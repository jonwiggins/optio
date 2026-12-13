import { describe, expect, it } from "vitest";
import {
  applyKeywordSuggestion,
  checkPromptKeywords,
  connectionSlug,
  connectionSkillNames,
  promptSkills,
  findPromptTokens,
  keywordSuggestions,
  promptDeliveryFor,
  PROMPT_KEYWORDS,
  type KeywordContext,
} from "./index.js";

const claude: KeywordContext = {
  harness: "claude-code",
  delivery: "start",
  skills: [
    { name: "deploy", on: true },
    { name: "triage", on: false },
  ],
};
const codex: KeywordContext = { ...claude, harness: "codex" };
const library: KeywordContext = { harness: null, delivery: null, skills: null };

const one = (prompt: string, ctx: KeywordContext) => {
  const found = checkPromptKeywords(prompt, ctx);
  expect(found).toHaveLength(1);
  return found[0];
};

describe("findPromptTokens", () => {
  it("finds a slash command at the start, past template markers", () => {
    const [t] = findPromptTokens("{{#if urgent}}/goal all tests pass{{/if}}");
    expect(t).toMatchObject({ type: "slash", name: "goal", atStart: true, conditional: true });
    expect(t.rest).toBe("all tests pass");
  });

  it("takes slash commands only at a line start and before a space", () => {
    const names = findPromptTokens("Edit src/goal.ts\n/deploy now\nsee /usr/bin/env").map(
      (t) => t.text,
    );
    expect(names).toEqual(["/deploy"]);
    expect(findPromptTokens("x\n/deploy now")[0].atStart).toBe(false);
  });

  it("reads Codex mentions with Codex's grammar, skipping ${…} and $1", () => {
    const tokens = findPromptTokens("Use $deploy: then ${HOME} and $1 and \\$escaped");
    expect(tokens.map((t) => t.name)).toEqual(["deploy:"]);
  });

  it("finds ultrathink, retired phrases, and file mentions but not people or emails", () => {
    const tokens = findPromptTokens(
      "Please think hard. ULTRATHINK about @src/a.ts and @AGENTS.md. Ask @jon or a@b.co.",
    );
    expect(tokens.map((t) => [t.type, t.text])).toEqual([
      ["retired-thinking", "think hard"],
      ["ultrathink", "ULTRATHINK"],
      ["mention", "@src/a.ts"],
      ["mention", "@AGENTS.md"],
    ]);
  });

  it("never matches inside a {{param}}", () => {
    expect(findPromptTokens("{{ultrathink}} {{$x}}")).toEqual([]);
  });
});

describe("checkPromptKeywords — Claude Code", () => {
  it("/goal as the first word of a prompt Claude receives is active", () => {
    const k = one("/goal npm test exits 0", claude);
    expect(k.severity).toBe("active");
    expect(k.message).toContain("2.1.139");
  });

  it("/goal anywhere else, with no condition, or in a task file is a warning", () => {
    expect(one("Fix it\n/goal tests pass", claude).message).toMatch(/first word/);
    expect(one("/goal", claude).message).toMatch(/needs a condition/);
    expect(one("/goal tests pass", { ...claude, delivery: "file" }).message).toMatch(/task file/);
    expect(one("/goal tests pass", { ...claude, delivery: "embedded" }).message).toMatch(
      /persistent agent/,
    );
  });

  it("distinguishes native commands and clears from goals and custom skills", () => {
    expect(one("/goal {{condition}}", claude).severity).toBe("active");
    expect(one("/goal clear", claude).message).toMatch(/clears/);
    expect(one("/review", claude).kind).toBe("command");
    const mismatch = one("/mention readme", { ...claude, skills: null });
    expect(mismatch.severity).toBe("warning");
    expect(mismatch.message).toContain("Codex composer");
  });

  it("checks /skill against the work's skills", () => {
    expect(one("/deploy staging", claude).severity).toBe("active");
    expect(one("/triage now", claude).message).toMatch(/off for this work/);
    expect(one("/nope now", claude).message).toMatch(/no skill or command named nope/);
    expect(one("/nope now", { ...claude, skills: null }).severity).toBe("info");
    expect(one("Then\n/deploy", claude).severity).toBe("info");
  });

  it("says $skill is Codex's syntax", () => {
    expect(one("Use $deploy", claude).message).toMatch(/start the prompt with \/deploy/);
    expect(checkPromptKeywords("echo $whatever", claude)).toEqual([]);
  });

  it("ultrathink is active; old thinking phrases are text", () => {
    expect(one("ultrathink about this", claude).severity).toBe("active");
    expect(one("think harder", claude).severity).toBe("info");
    expect(one("ultrathink", { ...claude, delivery: "file" }).severity).toBe("warning");
  });

  it("@file mentions include the file", () => {
    expect(one("Read @docs/a.md", claude).severity).toBe("active");
  });
});

describe("checkPromptKeywords — Codex", () => {
  it("$skill loads an enabled skill and flags the rest", () => {
    expect(one("Use $deploy now", codex).severity).toBe("active");
    expect(one("Use $triage now", codex).message).toMatch(/off for this work/);
    expect(one("Use $nope now", codex).message).toMatch(/no skill named nope/);
    expect(one("Use $deploy: now", codex).message).toMatch(/put a space after \$deploy/);
    expect(checkPromptKeywords("echo $GITHUB_TOKEN and $HOME", codex)).toEqual([]);
  });

  it("/goal and other slash commands are text in a prompt", () => {
    const goal = one("/goal ship it", codex);
    expect(goal.severity).toBe("warning");
    expect(goal.message).toMatch(/Persistent/);
    expect(one("/review the diff", codex).message).toMatch(/terminal UI/);
    expect(one("/deploy", codex).message).toMatch(/as \$deploy/);
  });

  it("ultrathink is Claude Code's", () => {
    expect(one("ultrathink", codex).message).toMatch(/reasoning effort/);
    expect(checkPromptKeywords("@src/a.ts think hard", codex)).toEqual([]);
  });
});

describe("checkPromptKeywords — other contexts", () => {
  it("a terminal has no keywords", () => {
    expect(checkPromptKeywords("/goal x ultrathink", { ...claude, harness: "" })).toEqual([]);
  });

  it("another runtime gets a note, not a verdict", () => {
    const k = one("/goal x", { ...claude, harness: "gemini" });
    expect(k.message).toMatch(/cannot verify \/goal for Gemini/);
  });

  it("distinguishes defaults from a specific work environment", () => {
    const lib = { ...codex, delivery: null };
    expect(one("$deploy", lib).severity).toBe("info");
    expect(one("$triage", lib).message).toContain("off by default");
    expect(one("$deploy", { ...codex, delivery: "file" }).severity).toBe("warning");
  });

  it("a saved prompt says which harness acts, without a verdict", () => {
    const found = checkPromptKeywords("/goal x\nultrathink $my-skill", library);
    expect(found.map((k) => k.severity)).toEqual(["info", "info", "info"]);
    expect(found.map((k) => k.harnesses)).toEqual([["claude-code"], ["claude-code"], ["codex"]]);
  });
});

describe("promptDeliveryFor", () => {
  it("follows how each kind hands over its prompt", () => {
    expect(promptDeliveryFor("repo-task", false)).toBe("file");
    expect(promptDeliveryFor("repo-blueprint", false)).toBe("file");
    expect(promptDeliveryFor("standalone", false)).toBe("start");
    expect(promptDeliveryFor("persistent-agent", false)).toBe("embedded");
    expect(promptDeliveryFor("pod-session", false)).toBeNull();
    expect(promptDeliveryFor("repo-task", true)).toBe("start");
    expect(promptDeliveryFor("local-blueprint", true)).toBe("start");
  });
});

describe("effective skills", () => {
  it("normalizes long runs of punctuation without losing words or creating double separators", () => {
    const punctuation = "-".repeat(100_000);
    expect(connectionSlug(punctuation)).toBe("connection");
    expect(connectionSlug(`${punctuation}AWS / 12${punctuation}East${punctuation}`)).toBe(
      "aws-12-east",
    );
    expect(connectionSlug("")).toBe("connection");
  });

  it.each([159, 160])(
    "keeps a distinct UUID suffix when the first %i characters collide",
    (length) => {
      const prefix = "x".repeat(length);
      const notes = [
        { name: `${prefix} East`, id: "b0081610-6e56-4098-bd7b-aed737208522" },
        { name: `${prefix} West`, id: "8bb1a423-b392-4fc1-9a26-babc22ab1fb1" },
      ];
      const { names, reserved, ambiguous } = connectionSkillNames(notes, "claude-code");
      const base = `connection-${prefix}`;
      expect([...ambiguous]).toEqual([base]);
      expect(reserved.has(base)).toBe(true);
      for (const { id } of notes) {
        const name = `${base}--${id}`;
        expect(names.get(id)).toBe(name);
        expect(reserved.has(name)).toBe(true);
        expect(name.length).toBeLessThan(256);
      }
    },
  );

  it("keeps Codex collision groups distinct even when their shortened prefixes match", () => {
    const prefix = "x".repeat(14);
    const notes = ["East", "West"].flatMap((region, i) =>
      ["a", "b"].map((zone, j) => ({
        id: `b0081610-6e56-4098-bd7b-aed7372085${i}${j}`,
        name: `${prefix} ${region} ${"y".repeat(32)} ${zone}`,
      })),
    );
    const lookalike = { id: "other", name: `${prefix}--${notes[0].id}` };
    const { names, ambiguous, reserved } = connectionSkillNames([...notes, lookalike], "codex");
    expect(ambiguous.size).toBe(2);
    expect(new Set(names.values()).size).toBe(5);
    for (const note of notes) {
      const value = `connection-${prefix}--${note.id}`;
      expect(names.get(note.id)).toBe(value);
      expect(reserved.has(value)).toBe(true);
    }
    expect(names.get(lookalike.id)).toBe(`connection-${prefix}-${notes[0].id}`);
  });

  it("warns on oversized Codex skill mentions and excludes them from suggestions", () => {
    const valid = "s".repeat(64);
    const long = valid + "s";
    const skills = [valid, long].map((name) => ({ name, on: true }));
    const ctx = { ...codex, skills };
    expect(one(`$${valid}`, ctx).severity).toBe("active");
    expect(one(`$${long}`, ctx)).toMatchObject({
      severity: "warning",
      message: expect.stringContaining("64 characters"),
    });
    expect(one(`/${long}`, ctx).message).toContain("64 characters");
    expect(keywordSuggestions("", ctx).map((s) => s.label)).toEqual(["Request goal", `$${valid}`]);
    expect(one(`/${long}`, { ...claude, skills }).severity).toBe("active");
  });

  it("checks and suggests only unambiguous Codex names after whitespace normalization", () => {
    const item = (id: string, name: string) => ({ id, name, scope: "workspace", default: true });
    const env = {
      skills: [
        item("a", "deploy"),
        item("b", "\u0085deploy "),
        item("c", "  release\u00a0  notes "),
      ],
      mcpServers: [],
      repo: null,
      connections: [],
      catalog: [],
    };
    const ctx = { ...codex, skills: promptSkills(env, "codex") };
    expect(one("$deploy", ctx)).toMatchObject({
      severity: "warning",
      message: expect.stringContaining("Multiple custom skills"),
    });
    expect(keywordSuggestions("", ctx).map((s) => s.label)).not.toContain("$deploy");
    expect(ctx.skills).toContainEqual({ name: "release notes", on: true });
    const settings = { skills: { remove: ["a"] } };
    const single = { ...codex, skills: promptSkills(env, "codex", settings) };
    expect(one("$deploy", single).severity).toBe("active");
    expect(keywordSuggestions("", single).map((s) => s.label)).toContain("$deploy");
    expect(promptSkills(env, "claude-code")).toEqual(
      env.skills.map(({ name }) => ({ name, on: true })),
    );
  });

  it("warns on a custom skill shadowing a note after Codex trims its name", () => {
    const conn = { id: "c", name: "Foo", scope: "workspace", default: true };
    const env = {
      skills: [{ ...conn, id: "s", name: "connection-foo " }],
      mcpServers: [],
      repo: null,
      connections: [conn],
      catalog: [{ ...conn, kind: "connection" as const, parts: ["note" as const], enabled: true }],
    };
    const ctx = { ...codex, skills: promptSkills(env, "codex") };
    expect(one("$connection-foo", ctx)).toMatchObject({
      severity: "warning",
      message: expect.stringContaining("takes precedence"),
    });
    expect(keywordSuggestions("", ctx).map((s) => s.label)).not.toContain("$connection-foo");
  });

  it("includes only note-bearing, enabled connections usable by this work", () => {
    const item = (id: string) => ({ id, name: id, scope: "workspace", default: true });
    const env = {
      skills: [],
      mcpServers: [],
      repo: null,
      connections: [item("work"), item("tools"), item("off")],
      catalog: ["work", "private", "tools", "off"].map((id) => ({
        ...item(id),
        kind: "connection" as const,
        parts: [id === "tools" ? ("tools" as const) : ("note" as const)],
        enabled: id !== "off",
      })),
    };
    const ctx = { ...codex, skills: promptSkills(env, "codex") };
    expect(ctx.skills).toEqual([{ name: "connection-work", on: true }]);
    expect(one("$connection-work", ctx).severity).toBe("active");
    expect(
      one("$connection-work", {
        ...ctx,
        skills: promptSkills(env, "codex", { connections: { remove: ["work"] } }),
      }).severity,
    ).toBe("warning");
    expect(
      one("/connection-work", { ...ctx, harness: "claude-code", delivery: null }).severity,
    ).toBe("info");
  });

  it("flags a masked leading slash after a literal Job conditional", () => {
    expect(one("{{#if urgent}}/goal tests pass{{/if}}", claude).severity).toBe("warning");
    expect(one("{{#if urgent}}/deploy now{{/if}}", claude).severity).toBe("warning");
  });
});

describe("keywordSuggestions", () => {
  it("offers /goal, enabled skills, and ultrathink to Claude Code", () => {
    expect(keywordSuggestions("Fix the bug", claude).map((s) => s.label)).toEqual([
      "/goal",
      "/deploy",
      "ultrathink",
    ]);
    expect(keywordSuggestions("/goal x ultrathink", claude)).toEqual([]);
    expect(keywordSuggestions("x", { ...claude, delivery: "file" })).toEqual([]);
    expect(
      keywordSuggestions("x", { ...claude, delivery: "embedded" }).map((s) => s.label),
    ).toEqual(["ultrathink"]);
  });

  it("offers $skill to Codex", () => {
    expect(keywordSuggestions("x", codex).map((s) => s.label)).toEqual(["Request goal", "$deploy"]);
    expect(keywordSuggestions("x $deploy", codex).map((s) => s.label)).toEqual(["Request goal"]);
  });

  it("converts a leading Codex slash goal only on explicit request", () => {
    const prompt = "/goal Verify {{target}}";
    const [goal] = keywordSuggestions(prompt, codex);
    const converted = applyKeywordSuggestion(prompt, goal, 0);
    expect(converted.prompt).toMatch(/^Use the create_goal tool.*\nVerify \{\{target\}\}$/);
    expect(keywordSuggestions(converted.prompt, codex).map((s) => s.label)).not.toContain(
      "Request goal",
    );
    expect(one(converted.prompt, codex).severity).toBe("info");
    expect(one(converted.prompt, claude).severity).toBe("warning");
    expect(one(goal.insert, codex).severity).toBe("warning");
  });

  it("applies at the start or at the caret", () => {
    const [goal] = keywordSuggestions("  Fix it", claude);
    expect(applyKeywordSuggestion("  Fix it", goal, 0)).toEqual({
      prompt: "/goal Fix it",
      cursor: 6,
    });
    const [, skill] = keywordSuggestions("Use now", codex);
    expect(applyKeywordSuggestion("Use now", skill, 3)).toEqual({
      prompt: "Use $deploy now",
      cursor: 11,
    });
  });
});

describe("the catalog", () => {
  it("links every entry to its docs", () => {
    for (const e of PROMPT_KEYWORDS) expect(e.docsUrl).toMatch(/^https:\/\//);
    expect(new Set(PROMPT_KEYWORDS.map((e) => e.id)).size).toBe(PROMPT_KEYWORDS.length);
  });
});
