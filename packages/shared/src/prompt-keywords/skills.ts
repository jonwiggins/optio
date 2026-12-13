import {
  applyIdOverrides,
  type WorkEnvironmentItem,
  type WorkEnvironmentOptions,
  type WorkSettings,
} from "../work/settings.js";

export interface PromptSkill {
  name: string;
  on: boolean;
  warning?: string;
}

/** A file-system-safe slug for a connection's skill directory. */
export function connectionSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .match(/[a-z0-9]+/g)
      ?.join("-") ?? "connection"
  );
}

// Codex validates the normalized name in SKILL.md (including the prefix).
// https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/skills/src/parser.rs
export const CODEX_SKILL_NAME_LIMIT = 64;

/** Match Rust's split_whitespace().join(" "), including Unicode whitespace. */
export function codexSkillName(name: string): string {
  return name
    .split(/\p{White_Space}+/u)
    .filter(Boolean)
    .join(" ");
}

export function codexSkillNameTooLong(name: string): boolean {
  return [...codexSkillName(name)].length > CODEX_SKILL_NAME_LIMIT;
}

function noteName(name: string, harness: string | null, suffix = ""): string {
  // Leave room for the prefix and a collision suffix. Joining alphanumeric
  // runs means truncation can leave at most one trailing separator.
  const prefix = "connection-";
  const limit = harness === "codex" ? CODEX_SKILL_NAME_LIMIT - prefix.length - suffix.length : 160;
  const slug = connectionSlug(name).slice(0, limit);
  return `${prefix}${slug.endsWith("-") ? slug.slice(0, -1) : slug}${suffix}`;
}

/**
 * Resolve *enabled* notes only. When names collapse to the same slug, keep
 * both under distinct names. A normal slug can never contain the double dash.
 * The IDs are the same UUIDs the work already uses for its overrides.
 */
export function connectionSkillNames(
  notes: { id: string; name: string }[],
  harness: string | null,
) {
  const taken = new Set<string>();
  const ambiguous = new Set<string>();
  for (const note of notes) {
    const base = noteName(note.name, harness);
    if (taken.has(base)) ambiguous.add(base);
    taken.add(base);
  }
  const names = new Map<string, string>();
  for (const note of notes) {
    const base = noteName(note.name, harness);
    const name = ambiguous.has(base)
      ? noteName(note.name, harness, `--${connectionSlug(note.id)}`)
      : base;
    names.set(note.id, name);
    taken.add(name);
  }
  // Reserve ambiguous base names too. A custom skill cannot take their place.
  return { names, reserved: taken, ambiguous };
}

/**
 * Codex matches the normalized name in the header, regardless of the
 * directory. Two matches disable invocation. Give notes precedence and
 * leave out every ambiguous custom skill until the user picks just one.
 */
export function customSkillNames(
  enabled: { name: string }[],
  harness: string | null,
  reserved: ReadonlySet<string>,
) {
  const normalize = (name: string) => (harness === "codex" ? codexSkillName(name) : name);
  const seen = new Set<string>();
  const conflicts = new Set<string>();
  const ambiguous = new Set<string>();
  for (const skill of enabled) {
    const name = normalize(skill.name);
    if (!name) continue;
    if (reserved.has(name)) conflicts.add(name);
    else if (harness === "codex" && seen.has(name)) ambiguous.add(name);
    seen.add(name);
  }
  function nameFor(raw: string) {
    const name = normalize(raw);
    return reserved.has(name) || ambiguous.has(name) ? null : name;
  }
  return { nameFor, conflicts, ambiguous };
}

/** The same owner-scoped resources and effective overrides used to build the pod. */
export function promptSkills(
  env: WorkEnvironmentOptions,
  harness: string | null,
  settings?: WorkSettings,
): PromptSkill[] {
  const enabledIds = (items: WorkEnvironmentItem[], part: "connections" | "skills") =>
    new Set(
      applyIdOverrides(
        items.filter((s) => s.default),
        items,
        (s) => s.id,
        settings?.[part],
      ).map((s) => s.id),
    );
  // The catalog can include other users' private connections for an admin.
  // Only env.connections is scoped to what the work's owner can actually use.
  const notes = new Set(
    env.catalog
      .filter((e) => e.kind === "connection" && e.enabled && e.parts.includes("note"))
      .map((e) => e.id),
  );
  const available = env.connections.filter((c) => notes.has(c.id));
  const on = enabledIds(available, "connections");
  const { names, reserved, ambiguous } = connectionSkillNames(
    available.filter((c) => on.has(c.id)),
    harness,
  );
  const skills = enabledIds(env.skills, "skills");
  const custom = customSkillNames(
    env.skills.filter((s) => skills.has(s.id)),
    harness,
    reserved,
  );
  const out: PromptSkill[] = [];
  for (const name of custom.ambiguous) {
    out.push({
      name,
      on: false,
      warning:
        "Multiple custom skills share this name in Codex. Rename a skill or enable only one under Where → Environment.",
    });
  }
  for (const name of ambiguous) {
    out.push({
      name,
      on: false,
      warning:
        "Multiple connection notes share this name. Choose a skill with its connection ID or rename a connection.",
    });
  }
  for (const conn of available) {
    const name = names.get(conn.id) ?? noteName(conn.name, harness);
    if (!on.has(conn.id) && reserved.has(name)) continue;
    out.push({
      name,
      on: on.has(conn.id),
      ...(custom.conflicts.has(name)
        ? { warning: "The connection note takes precedence over a custom skill with this name." }
        : {}),
    });
  }
  for (const s of env.skills) {
    const name = custom.nameFor(s.name);
    if (name) out.push({ name, on: skills.has(s.id) });
  }
  return out;
}
