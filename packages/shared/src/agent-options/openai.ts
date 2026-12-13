import type { ProviderCatalog } from "./types.js";

/**
 * Hardcoded baseline for OpenAI (Codex agent). Lives under the `openai`
 * provider id because the underlying list-models API is OpenAI's.
 *
 * The live list comes first from Codex itself: each Optio Local daemon reads
 * the machine's Codex model catalog (`codex debug models`: the models, their
 * reasoning efforts and defaults, in Codex's own order) and the options
 * endpoint merges it in (`mergeCodexModels`). This baseline mirrors that
 * catalog as of Codex 0.177.3 (`codex debug models --bundled`: the list the
 * release ships with, the one a pod's Codex starts from) for installs with
 * no machine paired; older ids stay so saved rows keep their label. The
 * CLI's `cli-probes.test.ts` holds it to that list.
 *
 * NOTE: the DB columns for this are `repos.copilotModel` / `copilotEffort`
 * — a historical naming quirk shared with Copilot; see `docs/tasks.md`. We
 * keep `modelField: "copilotModel"` and the `copilotEffort` key so the UI
 * writes the columns the runtime reads.
 */
const FULL_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const MAX_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const STANDARD_EFFORTS = ["low", "medium", "high", "xhigh"];
// Codex 0.177.3 lists persistent as an effort on GPT-6.3-Astra only.
const PERSISTENT_EFFORTS = [...FULL_EFFORTS, "persistent"];

export const OPENAI_CATALOG: ProviderCatalog = {
  provider: "openai",
  label: "OpenAI Codex",
  modelField: "copilotModel",
  models: [
    {
      id: "gpt-6.3-astra",
      label: "GPT-6.3-Astra",
      description: "Our most capable and intuitive model.",
      efforts: PERSISTENT_EFFORTS,
      defaultEffort: "low",
      source: "baseline",
    },
    {
      id: "gpt-6.2-sol",
      label: "GPT-6.2-Sol",
      description: "Fast, go-to model for coding and everyday work.",
      // Keep Optio's fallback on Sol. Moving existing work to Astra without
      // a model selection would change its price.
      latest: true,
      efforts: FULL_EFFORTS,
      defaultEffort: "low",
      source: "baseline",
    },
    {
      id: "gpt-6.2-astra",
      label: "GPT-6.2-Astra",
      description: "Previous generation model for complex coding and professional work.",
      efforts: FULL_EFFORTS,
      defaultEffort: "low",
      source: "baseline",
    },
    {
      id: "gpt-6.1-terra",
      label: "GPT-6.1 Terra",
      description: "Efficient model that excels at visual understanding and computer use.",
      efforts: FULL_EFFORTS,
      defaultEffort: "low",
      source: "baseline",
    },
    {
      id: "gpt-6.1-sol",
      label: "GPT-6.1-Sol",
      description: "Previous generation model for coding and everyday work.",
      efforts: FULL_EFFORTS,
      defaultEffort: "low",
      source: "baseline",
    },
    {
      id: "gpt-6-astra",
      label: "GPT-6-Astra",
      description: "Previous generation model for complex coding and professional work.",
      efforts: FULL_EFFORTS,
      defaultEffort: "low",
      source: "baseline",
    },
    {
      id: "gpt-6-sol",
      label: "GPT-6-Sol",
      description: "Legacy model for coding and everyday work.",
      efforts: FULL_EFFORTS,
      defaultEffort: "medium",
      source: "baseline",
    },
    {
      id: "gpt-6-luna",
      label: "GPT-6-Luna",
      description: "Fast and affordable model for easier tasks.",
      efforts: MAX_EFFORTS,
      defaultEffort: "medium",
      source: "baseline",
    },
    {
      id: "gpt-5.6-sol",
      label: "GPT-5.6-Sol",
      description: "Legacy model for coding and everyday work.",
      efforts: FULL_EFFORTS,
      defaultEffort: "low",
      source: "baseline",
    },
    {
      id: "gpt-5.6-terra",
      label: "GPT-5.6-Terra",
      description: "Legacy balanced model for agentic coding.",
      efforts: FULL_EFFORTS,
      defaultEffort: "medium",
      source: "baseline",
    },
    {
      id: "gpt-5.6-luna",
      label: "GPT-5.6-Luna",
      description: "Legacy fast model for simpler tasks.",
      efforts: MAX_EFFORTS,
      defaultEffort: "medium",
      source: "baseline",
    },
    {
      id: "gpt-5.5",
      label: "GPT-5.5",
      description: "Legacy coding model.",
      efforts: STANDARD_EFFORTS,
      defaultEffort: "medium",
      source: "baseline",
    },
    {
      id: "gpt-5.4",
      label: "GPT-5.4",
      efforts: STANDARD_EFFORTS,
      defaultEffort: "medium",
      source: "baseline",
    },
    {
      id: "gpt-5.4-mini",
      label: "GPT-5.4-Mini",
      efforts: STANDARD_EFFORTS,
      defaultEffort: "medium",
      source: "baseline",
    },
    {
      id: "gpt-5.2",
      label: "GPT-5.2",
      efforts: STANDARD_EFFORTS,
      defaultEffort: "medium",
      source: "baseline",
    },
  ],
  aliases: {
    "gpt-5": "gpt-5.4",
    "gpt-5-mini": "gpt-5.4-mini",
  },
  options: [
    {
      key: "copilotEffort",
      label: "Reasoning effort",
      kind: "select",
      runsOn: ["pod", "local"],
      localParam: "effort",
      modelEfforts: true,
      choices: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "Extra high" },
        { value: "max", label: "Max" },
        { value: "ultra", label: "Ultra" },
        // Persistent comes from the selected model's efforts only, so
        // unknown models and the CLI default never offer it.
      ],
    },
    {
      // A pod always skips Codex's approvals and sandbox (the pod is the
      // sandbox); on your own machine the daemon does too unless this says
      // otherwise.
      key: "codexPermissionMode",
      label: "Permissions",
      kind: "select",
      default: "bypassPermissions",
      runsOn: ["local"],
      localParam: "permissionMode",
      choices: [
        {
          value: "bypassPermissions",
          label: "Skip all checks",
          description:
            "--yolo: no approval prompts and no sandbox; every command runs as you on this machine",
        },
        {
          value: "auto",
          label: "Auto",
          description:
            "Keeps Codex's workspace-write sandbox: edits the working directory freely, nothing outside it",
        },
        {
          value: "default",
          label: "Codex's own settings",
          description: "Keeps the approval and sandbox config of this machine's Codex",
        },
      ],
      helpText: "Skip all checks runs everything Codex tries; Auto keeps its sandbox.",
    },
  ],
  liveRefreshSupported: true,
};
