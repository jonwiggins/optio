import { describe, expect, it } from "vitest";
import { OPENAI_CATALOG, optionChoicesFor, resolveModelId } from "@optio/shared";
import { parseClaudeHelp, parseCodexModels } from "../local/cli-probes.js";

// Trimmed from `claude --help` (Claude Code 2.1.282): the choices wrap
// across lines, and `default` (Manual's config value) isn't listed.
const HELP_2_1_282 = `Usage: claude [options] [command] [prompt]

Options:
  --effort <level>                      Effort level for the current session
                                        (low, medium, high, xhigh, max)
  --permission-mode <mode>              Permission mode to use for the session
                                        (choices: "acceptEdits", "auto",
                                        "bypassPermissions", "manual",
                                        "dontAsk", "plan")
  -p, --print                           Print response and exit
`;

// An older release: no auto mode, no --effort.
const HELP_OLD = `Options:
  --permission-mode <mode>  Permission mode to use for the session (choices: "acceptEdits", "bypassPermissions", "default", "plan")
  -p, --print               Print response and exit
`;

describe("parseClaudeHelp", () => {
  it("reads the permission modes and --effort from a current claude", () => {
    const caps = parseClaudeHelp(HELP_2_1_282);
    expect(caps?.effort).toBe(true);
    expect(caps?.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(caps?.permissionModes).toEqual(
      expect.arrayContaining(["auto", "bypassPermissions", "manual", "default"]),
    );
  });

  it("knows an older claude has neither auto mode nor --effort", () => {
    const caps = parseClaudeHelp(HELP_OLD);
    expect(caps?.effort).toBe(false);
    expect(caps?.permissionModes).not.toContain("auto");
    expect(caps?.permissionModes).toContain("default");
  });

  it("leaves the modes unknown when the help doesn't list them", () => {
    expect(
      parseClaudeHelp("  --permission-mode <mode>  Permission mode to use\n  --effort <level>\n"),
    ).toEqual({ permissionModes: null, effort: true, effortLevels: null });
  });

  it("is null for anything that isn't Claude Code's help", () => {
    expect(parseClaudeHelp("zsh: command not found: claude")).toBeNull();
    expect(parseClaudeHelp("")).toBeNull();
  });
});

// Shaped like `codex debug models` (Codex 0.146), minus the long fields.
const CATALOG = {
  models: [
    {
      slug: "gpt-5.5",
      display_name: "GPT-5.5",
      description: "Frontier model for complex coding.",
      default_reasoning_level: "medium",
      supported_reasoning_levels: [
        { effort: "low", description: "Fast" },
        { effort: "medium" },
        { effort: "high" },
        { effort: "xhigh" },
      ],
      visibility: "list",
      priority: 7,
    },
    {
      slug: "codex-auto-review",
      display_name: "Codex Auto Review",
      default_reasoning_level: "medium",
      supported_reasoning_levels: [{ effort: "low" }],
      visibility: "hide",
      priority: 43,
    },
    {
      slug: "gpt-5.6-sol",
      display_name: "GPT-5.6-Sol",
      description: "Latest frontier agentic coding model.",
      default_reasoning_level: "low",
      supported_reasoning_levels: [
        { effort: "low" },
        { effort: "medium" },
        { effort: "high" },
        { effort: "xhigh" },
        { effort: "max" },
        { effort: "ultra" },
      ],
      visibility: "list",
      priority: 1,
      base_instructions: "You are Codex…",
    },
  ],
};

describe("parseCodexModels", () => {
  it("lists Codex's picker models in its priority order with their efforts", () => {
    expect(parseCodexModels(JSON.stringify(CATALOG))).toEqual([
      {
        id: "gpt-5.6-sol",
        label: "GPT-5.6-Sol",
        description: "Latest frontier agentic coding model.",
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "low",
      },
      {
        id: "gpt-5.5",
        label: "GPT-5.5",
        description: "Frontier model for complex coding.",
        efforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      },
    ]);
  });

  it("reads through a login shell's banner", () => {
    const models = parseCodexModels(`Welcome back!\n${JSON.stringify(CATALOG)}\n`);
    expect(models?.map((m) => m.id)).toEqual(["gpt-5.6-sol", "gpt-5.5"]);
  });

  it("reads Codex's models_cache.json the same way", () => {
    const cache = { fetched_at: "2026-09-01T00:00:00Z", client_version: "0.146.0", ...CATALOG };
    expect(parseCodexModels(JSON.stringify(cache))?.[0].id).toBe("gpt-5.6-sol");
  });

  it("drops efforts that aren't plain words", () => {
    const odd = {
      models: [
        {
          slug: "m",
          supported_reasoning_levels: [{ effort: "high" }, { effort: "x; rm" }, "low"],
          default_reasoning_level: "$(id)",
        },
      ],
    };
    expect(parseCodexModels(JSON.stringify(odd))).toEqual([
      { id: "m", label: "m", efforts: ["high", "low"], defaultEffort: null },
    ]);
  });

  it("is null for output that isn't a catalog", () => {
    expect(parseCodexModels("zsh: command not found: codex")).toBeNull();
    expect(parseCodexModels('{"error":"nope"}')).toBeNull();
    expect(parseCodexModels('{"models":[{"slug":"x","visibility":"hide"}]}')).toBeNull();
  });
});

// `codex debug models --bundled` of the Codex the agent images install
// (0.177.3, which made GPT-6.3-Astra the default and gave it the Persistent
// effort: codex-rs/models-manager/models.json at rust-v0.177.3), in the order
// the binary prints it, minus the long fields.
const SIX = ["low", "medium", "high", "xhigh", "max", "ultra"];
const bundled = (
  slug: string,
  display_name: string,
  description: string,
  priority: number,
  default_reasoning_level: string,
  efforts: string[],
  visibility = "list",
) => ({
  slug,
  display_name,
  description,
  default_reasoning_level,
  supported_reasoning_levels: efforts.map((effort) => ({ effort })),
  visibility,
  priority,
});
const BUNDLED_0_177_3 = {
  models: [
    bundled("gpt-6.3-astra", "GPT-6.3-Astra", "Our most capable and intuitive model.", 1, "low", [
      ...SIX,
      "persistent",
    ]),
    bundled(
      "gpt-6.2-sol",
      "GPT-6.2-Sol",
      "Fast, go-to model for coding and everyday work.",
      2,
      "low",
      SIX,
    ),
    bundled(
      "gpt-6.2-astra",
      "GPT-6.2-Astra",
      "Previous generation model for complex coding and professional work.",
      3,
      "low",
      SIX,
    ),
    bundled(
      "gpt-6-astra",
      "GPT-6-Astra",
      "Previous generation model for complex coding and professional work.",
      6,
      "low",
      SIX,
    ),
    bundled(
      "gpt-6.1-sol",
      "GPT-6.1-Sol",
      "Previous generation model for coding and everyday work.",
      5,
      "low",
      SIX,
    ),
    bundled(
      "gpt-6.1-terra",
      "GPT-6.1 Terra",
      "Efficient model that excels at visual understanding and computer use.",
      4,
      "low",
      SIX,
    ),
    bundled(
      "gpt-6-sol",
      "GPT-6-Sol",
      "Legacy model for coding and everyday work.",
      7,
      "medium",
      SIX,
    ),
    bundled(
      "gpt-6-luna",
      "GPT-6-Luna",
      "Fast and affordable model for easier tasks.",
      8,
      "medium",
      SIX.slice(0, 5),
    ),
    bundled(
      "gpt-5.6-sol",
      "GPT-5.6-Sol",
      "Legacy model for coding and everyday work.",
      9,
      "low",
      SIX,
    ),
    bundled(
      "gpt-5.6-terra",
      "GPT-5.6-Terra",
      "Legacy balanced model for agentic coding.",
      10,
      "medium",
      SIX,
    ),
    bundled(
      "gpt-5.6-luna",
      "GPT-5.6-Luna",
      "Legacy fast model for simpler tasks.",
      11,
      "medium",
      SIX.slice(0, 5),
    ),
    bundled(
      "gpt-daybreak-blue-latest",
      "Daybreak Blue",
      "Latest frontier agentic coding model for broad defensive cybersecurity work.",
      12,
      "low",
      SIX,
      "hide",
    ),
    bundled(
      "gpt-daybreak-red-latest",
      "Daybreak Red",
      "Cyber-permissive variant of our latest frontier agentic coding model for advanced, authorized cybersecurity research.",
      13,
      "medium",
      SIX,
      "hide",
    ),
    bundled("gpt-5.5", "GPT-5.5", "Legacy coding model.", 14, "medium", SIX.slice(0, 4)),
    bundled(
      "codex-auto-review",
      "Codex Auto Review",
      "Automatic approval review model for Codex.",
      43,
      "medium",
      SIX.slice(0, 5),
      "hide",
    ),
  ],
};

// #863: an install with no machine paired offers the baseline alone, and it
// had stopped at GPT-5.6 while the pods' Codex had moved on to GPT-6.
describe("the OpenAI baseline catalog", () => {
  const codex = parseCodexModels(JSON.stringify(BUNDLED_0_177_3))!;

  it("leads with what the images' Codex lists, in its order", () => {
    expect(codex.map((m) => m.id)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-5.5",
    ]);
    const lead = OPENAI_CATALOG.models.slice(0, codex.length);
    expect(
      lead.map(({ id, label, description, efforts, defaultEffort }) => ({
        id,
        label,
        description,
        efforts,
        defaultEffort,
      })),
    ).toEqual(codex);
  });

  it("keeps Sol as the fallback and lets work opt in to Astra", () => {
    expect(codex[0].id).toBe("gpt-6.3-astra");
    expect(OPENAI_CATALOG.models.filter((m) => m.latest).map((m) => m.id)).toEqual(["gpt-6.2-sol"]);
    expect(resolveModelId("openai", undefined)).toBe("gpt-6.2-sol");
    expect(resolveModelId("openai", "gpt-6.3-astra")).toBe("gpt-6.3-astra");
    // A saved choice is not moved.
    expect(resolveModelId("openai", "gpt-5.6-sol")).toBe("gpt-5.6-sol");
  });

  it("offers Persistent only for the model that lists it", () => {
    const effort = OPENAI_CATALOG.options.find((o) => o.key === "copilotEffort")!;
    const astra = OPENAI_CATALOG.models.find((m) => m.id === "gpt-6.3-astra");
    const sol = OPENAI_CATALOG.models.find((m) => m.id === "gpt-6.2-sol");
    expect(optionChoicesFor(effort, astra).map((c) => c.value)).toContain("persistent");
    expect(optionChoicesFor(effort, undefined).map((c) => c.value)).not.toContain("persistent");
    expect(optionChoicesFor(effort, sol).map((c) => c.value)).not.toContain("persistent");
  });

  it("keeps the ids Codex no longer lists, so a saved choice keeps its label", () => {
    expect(OPENAI_CATALOG.models.slice(codex.length).map((m) => m.id)).toEqual([
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.2",
    ]);
    for (const target of Object.values(OPENAI_CATALOG.aliases)) {
      expect(OPENAI_CATALOG.models.map((m) => m.id)).toContain(target);
    }
  });
});
