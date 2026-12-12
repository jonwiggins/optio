"use client";

/**
 * Local Automations: "when X happens, run this agent on my machine".
 *
 * An automation (a `work_definitions` row of kind `local-blueprint`) is Who
 * (agent) + What (prompt) + Where (host / dir / repo — or the event's repo) +
 * When (triggers) + Then (keep the session open for chat, or exit when
 * done). Triggers are the generic schedule / webhook / ticket ones plus the
 * event triggers — GitHub / GitLab / Slack / Linear / Jira / PagerDuty /
 * Sentry fed by the signed ingress endpoints, and Pylon / Alertmanager /
 * Datadog fed by a per-trigger URL and secret.
 */

import { useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api-client";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { WebhookSigning } from "@/components/triggers/webhook-signing";
import { randomSlug } from "@/lib/random-slug";
import {
  BookOpen,
  Bot,
  ChevronDown,
  ChevronRight,
  Loader2,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useFeatures } from "@/hooks/use-features";
import { AgentAvatar } from "@/components/agent-avatar";
import { workOrigin } from "@optio/shared";
import { triggerLabel, triggerTypeIcon } from "@/components/brand-icon";
import {
  featureAllows,
  featureFilter,
  type DeploymentFeatures,
  DATADOG_PAYLOAD_TEMPLATE,
  GITHUB_REVIEW_STATES,
  isSelfSecretTriggerType,
} from "@optio/shared";
import {
  newTriggerSecret,
  CopyButton,
  SECRET_HEADER,
  TriggerSecretDialog,
  type SelfSecretTriggerType,
} from "@/components/triggers/pylon-secret-dialog";
import {
  ALERTMANAGER_KINDS,
  DATADOG_KINDS,
  GITHUB_ACTOR_KINDS,
  GITHUB_ALERT_KINDS,
  GITHUB_COMMENT_KINDS,
  GITHUB_KINDS,
  type EventKind,
  GITLAB_KINDS,
  JIRA_KINDS,
  LINEAR_KINDS,
  PAGERDUTY_KINDS,
  SENTRY_KINDS,
  eventTriggerSummary,
} from "@/components/triggers/event-trigger-details";
import { TRIGGER_PARAMS } from "@/components/work-form/model";
import { Button } from "@/components/ui/button";
import { inputClass } from "@/components/ui/input";

type TriggerType =
  | "schedule"
  | "webhook"
  | "ticket"
  | "github"
  | "gitlab"
  | "slack"
  | "linear"
  | "jira"
  | "pylon"
  | "pagerduty"
  | "sentry"
  | "alertmanager"
  | "datadog";
type Agent = "claude-code" | "codex" | "cursor" | "gemini" | "opencode";
type SessionMode = "interactive" | "headless";

const AGENTS: Agent[] = ["claude-code", "codex", "cursor", "gemini", "opencode"];
const AGENT_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  gemini: "Gemini",
  opencode: "OpenCode",
};
const TICKET_SOURCES = ["github", "gitlab", "linear", "jira", "notion"] as const;

/**
 * The event source a new trigger starts on: GitHub by default, GitLab where
 * the deployment feature lists offer no GitHub (the restricted deployment).
 */
export function defaultEventSource(features: DeploymentFeatures): "github" | "gitlab" {
  return featureAllows("triggers", "github", features) ? "github" : "gitlab";
}

/**
 * What an automation's pickers offer under the deployment features, in
 * their order: the trigger types, the ticket sources, the agents, and the
 * starter presets supported by the selected triggers.
 */
export function automationChoices(features: DeploymentFeatures): {
  triggerTypes: TriggerType[];
  ticketSources: (typeof TICKET_SOURCES)[number][];
  agents: Agent[];
  presetIds: string[];
} {
  return {
    triggerTypes: featureFilter("triggers", Object.keys(TRIGGER_META) as TriggerType[], features),
    ticketSources: featureFilter("ticketSources", TICKET_SOURCES, features),
    agents: featureFilter("runtimes", AGENTS, features),
    presetIds: offeredPresets(features).map((p) => p.id),
  };
}

function offeredPresets(features: DeploymentFeatures): Preset[] {
  return PRESETS.filter((p) => !p.trigger || featureAllows("triggers", p.trigger.type, features));
}
const TRIGGER_META: Record<TriggerType, { label: string; icon: any }> = {
  schedule: { label: "Schedule", icon: triggerTypeIcon("schedule") },
  webhook: { label: "Webhook", icon: triggerTypeIcon("webhook") },
  ticket: { label: "Ticket sync", icon: triggerTypeIcon("ticket") },
  github: { label: "GitHub", icon: triggerTypeIcon("github") },
  gitlab: { label: "GitLab", icon: triggerTypeIcon("gitlab") },
  slack: { label: "Slack", icon: triggerTypeIcon("slack") },
  linear: { label: "Linear", icon: triggerTypeIcon("linear") },
  jira: { label: "Jira", icon: triggerTypeIcon("jira") },
  pylon: { label: "Pylon", icon: triggerTypeIcon("pylon") },
  pagerduty: { label: "PagerDuty", icon: triggerTypeIcon("pagerduty") },
  sentry: { label: "Sentry", icon: triggerTypeIcon("sentry") },
  alertmanager: { label: "Alertmanager", icon: triggerTypeIcon("alertmanager") },
  datadog: { label: "Datadog", icon: triggerTypeIcon("datadog") },
};

/** Prompt params each trigger source provides, for the hint strip (the form's list, plus the generic ones). */
const PARAM_HINTS: Record<string, string[]> = {
  ...TRIGGER_PARAMS,
  webhook: ["(fields mapped from the payload)"],
  schedule: [],
};

export function triggerSummary(trigger: any): string {
  const c = (trigger.config ?? {}) as Record<string, any>;
  switch (trigger.type) {
    case "schedule":
      return String(c.cronExpression ?? "");
    case "webhook":
      return `POST /api/hooks/${String(c.path ?? "")}`;
    case "ticket": {
      const labels = Array.isArray(c.labels) ? (c.labels as string[]) : [];
      return `${String(c.source ?? "any source")}${labels.length ? ` · ${labels.join(", ")}` : ""}`;
    }
    case "github": {
      const events = Array.isArray(c.events) && c.events.length ? c.events.join(", ") : "any";
      const repos = Array.isArray(c.repos) && c.repos.length ? ` in ${c.repos.join(", ")}` : "";
      return `${events}${c.login ? ` → @${c.login}` : ""}${repos}`;
    }
    case "slack": {
      const by =
        c.postedBy === "bots" || c.postedBy === "anyone"
          ? ` · ${c.bot ? String(c.bot) : c.postedBy === "bots" ? "bots" : "people + bots"}`
          : "";
      return `${c.channelId ?? "?"}${c.mentionOnly ? " (@-mentions)" : ""}${by}${c.keyword ? ` · "${c.keyword}"` : ""}`;
    }
    case "linear": {
      const events = Array.isArray(c.events) && c.events.length ? c.events.join(", ") : "any";
      const teams = Array.isArray(c.teams) && c.teams.length ? ` in ${c.teams.join(", ")}` : "";
      return `${events}${c.user ? ` → ${c.user}` : ""}${teams}${c.othersOnly ? " · from others" : ""}`;
    }
    case "gitlab":
    case "jira":
    case "pylon":
    case "pagerduty":
    case "sentry":
    case "alertmanager":
    case "datadog":
    // Made in the Work form (this form doesn't offer it), listed here.
    case "jenkins":
      return eventTriggerSummary(trigger.type, c);
    default:
      return "";
  }
}

interface Preset {
  id: string;
  title: string;
  blurb: string;
  icon: any;
  form: Partial<FormState>;
  trigger?: { type: TriggerType; config: Record<string, unknown> };
}

const PRESETS: Preset[] = [
  {
    id: "pr-review",
    title: "Review PRs I'm tagged on",
    blurb: "GitHub asks for my review → an agent reviews the PR in my checkout and reports back.",
    icon: triggerTypeIcon("github"),
    form: {
      name: "PR review requested",
      agent: "claude-code",
      sessionMode: "headless",
      locationKind: "event",
      commandTemplate:
        "I was asked to review {{url}} ({{repo}} #{{number}}: {{title}}).\n\n" +
        "Fetch the branch `{{headBranch}}`, read the diff against `{{baseBranch}}`, and review it for " +
        "correctness, missing tests, and anything risky. Post your review as a comment on the PR " +
        "with `gh pr review`, requesting changes only if something is actually wrong. " +
        "Finish with a short summary of what you found.",
    },
    trigger: { type: "github", config: { events: ["review_requested", "mentioned"], login: "" } },
  },
  {
    id: "slack-channel",
    title: "Act on a Slack channel",
    blurb: "A message lands in a channel → an agent picks it up with the message as its prompt.",
    icon: triggerTypeIcon("slack"),
    form: {
      name: "Slack channel request",
      agent: "claude-code",
      sessionMode: "interactive",
      locationKind: "event",
      commandTemplate:
        "A teammate posted this in Slack ({{permalink}}):\n\n{{text}}\n\n" +
        "Work out what they need, do it, and summarize what you did. If you can't finish " +
        "without more information, say exactly what you need.",
    },
    trigger: { type: "slack", config: { channelId: "", mentionOnly: false } },
  },
  {
    id: "linear-triage",
    title: "Triage Linear tickets assigned to me",
    blurb: "A Linear issue is assigned to me → an agent triages it and opens a draft PR.",
    icon: triggerTypeIcon("linear"),
    form: {
      name: "Linear ticket triage",
      agent: "claude-code",
      sessionMode: "headless",
      locationKind: "dir",
      commandTemplate:
        "Triage Linear issue {{identifier}}: {{title}}\n{{url}}\n\n{{description}}\n\n" +
        "Reproduce or locate the problem in this repo, implement a fix on a new branch named " +
        "`{{identifier}}-fix`, add or update tests, and open a draft pull request with " +
        "`gh pr create --draft` that references {{identifier}}. If the issue isn't actionable from " +
        "this repo, explain why.",
    },
    trigger: { type: "linear", config: { events: ["assigned", "mentioned"], user: "" } },
  },
];

interface FormState {
  name: string;
  description: string;
  hostId: string;
  locationKind: "event" | "dir" | "repoUrl";
  dir: string;
  repoUrl: string;
  agent: "" | Agent;
  commandTemplate: string;
  /** Saved prompt from the Prompts library used as the agent prompt instead of commandTemplate. */
  promptTemplateId: string | null;
  sessionMode: SessionMode;
  spawnMode: "auto" | "hold";
}

const EMPTY_FORM: FormState = {
  name: "",
  description: "",
  hostId: "",
  locationKind: "event",
  dir: "",
  repoUrl: "",
  agent: "claude-code",
  commandTemplate: "",
  promptTemplateId: null,
  sessionMode: "interactive",
  spawnMode: "auto",
};

export function formFromBlueprint(bp: any): FormState {
  return {
    name: bp.name ?? "",
    description: bp.description ?? "",
    hostId: bp.hostId ?? "",
    locationKind: bp.dir ? "dir" : bp.repoUrl ? "repoUrl" : "event",
    dir: bp.dir ?? "",
    repoUrl: bp.repoUrl ?? "",
    agent: bp.agent ?? "",
    commandTemplate: bp.commandTemplate ?? "",
    promptTemplateId: bp.agent ? (bp.promptTemplateId ?? null) : null,
    sessionMode: bp.sessionMode ?? "interactive",
    spawnMode: bp.spawnMode ?? "auto",
  };
}

/** First few lines of a saved prompt for the read-only preview. */
export function previewLines(text: string, max = 6): string {
  const lines = text.split("\n");
  return lines.length > max ? `${lines.slice(0, max).join("\n")}\n…` : text;
}

const input = inputClass();
const smallInput = inputClass({ size: "sm" });

export function AutomationsSection({
  hosts,
  defaultOpen = false,
}: {
  hosts: any[];
  defaultOpen?: boolean;
}) {
  const router = useRouter();
  // Presets on an event source the deployment features doesn't offer are left out.
  const { features } = useFeatures();
  const presets = offeredPresets(features);
  const [open, setOpen] = useState(defaultOpen);
  const [blueprints, setBlueprints] = useState<any[]>([]);
  const [triggersById, setTriggersById] = useState<Record<string, any[]>>({});
  const [templates, setTemplates] = useState<any[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [minted, setMinted] = useState<MintedSecret | null>(null);
  const [editor, setEditor] = useState<
    { mode: "create"; preset?: Preset } | { mode: "edit"; blueprint: any } | null
  >(null);

  const refetch = async () => {
    try {
      const res = await api.listLocalBlueprints();
      setBlueprints(res.blueprints);
      const entries = await Promise.all(
        res.blueprints.map(async (bp: any) => {
          try {
            const t = await api.listLocalBlueprintTriggers(bp.id);
            return [bp.id, t.triggers] as const;
          } catch {
            return [bp.id, []] as const;
          }
        }),
      );
      setTriggersById(Object.fromEntries(entries));
    } catch {
      /* the section stays empty; the toast on actions reports real errors */
    }
  };

  useEffect(() => {
    if (!open || loaded) return;
    // Saved prompts are loaded once alongside the blueprints; a failure just
    // leaves the picker empty.
    const loadTemplates = api
      .listTemplates()
      .then((res) => setTemplates(res.templates ?? []))
      .catch(() => {});
    Promise.all([refetch(), loadTemplates]).then(() => setLoaded(true));
  }, [open, loaded]);

  const handleDelete = async (bp: any) => {
    if (!confirm(`Delete automation "${bp.name}" and its triggers?`)) return;
    try {
      await api.deleteLocalBlueprint(bp.id);
      setBlueprints((prev) => prev.filter((b) => b.id !== bp.id));
      setTriggersById((prev) => {
        const { [bp.id]: _gone, ...rest } = prev;
        return rest;
      });
      // Don't leave the editor open on a blueprint that no longer exists.
      setEditor((cur) => (cur?.mode === "edit" && cur.blueprint.id === bp.id ? null : cur));
      toast.success("Automation deleted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete automation");
    }
  };

  const handleToggle = async (bp: any) => {
    try {
      const res = await api.updateLocalBlueprint(bp.id, { enabled: !bp.enabled });
      setBlueprints((prev) => prev.map((b) => (b.id === bp.id ? res.blueprint : b)));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update automation");
    }
  };

  const handleRun = async (bp: any) => {
    try {
      const res = await api.spawnLocalBlueprint(bp.id);
      toast.success(`Started "${res.terminal.title}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start");
    }
  };

  return (
    <section id="automations" className="mt-8 scroll-mt-6">
      {minted && (
        <TriggerSecretDialog
          type={minted.type}
          triggerId={minted.triggerId}
          secret={minted.secret}
          onDone={() => setMinted(null)}
        />
      )}
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2 text-sm font-medium text-text-muted hover:text-text transition-colors"
      >
        {open ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        <Sparkles className="w-4 h-4" />
        Automations
        {loaded && blueprints.length > 0 && (
          <span className="text-xs text-text-muted/60">({blueprints.length})</span>
        )}
      </button>

      {open && (
        <div className="mt-3 space-y-3">
          {!loaded ? (
            <div className="flex items-center gap-2 py-4 text-text-muted text-sm">
              <Loader2 className="w-4 h-4 animate-spin" />
              Loading automations...
            </div>
          ) : (
            <>
              {blueprints.length === 0 && !editor && (
                <p className="text-xs text-text-muted">
                  Nothing wired up yet. An automation runs an agent on your machine when something
                  happens — a review request on GitHub, a message in a Slack channel, a Linear
                  ticket landing on you, a schedule, or a webhook.
                </p>
              )}

              {blueprints.map((bp) => (
                <AutomationRow
                  key={bp.id}
                  blueprint={bp}
                  hosts={hosts}
                  templates={templates}
                  triggers={triggersById[bp.id] ?? []}
                  onTriggers={(next) => setTriggersById((prev) => ({ ...prev, [bp.id]: next }))}
                  onDelete={() => handleDelete(bp)}
                  onToggle={() => handleToggle(bp)}
                  onRun={() => handleRun(bp)}
                  // Edited in the unified session form, like every recurring session.
                  onEdit={() => router.push(`/work/${bp.id}/edit`)}
                />
              ))}

              {editor ? (
                <AutomationEditor
                  key={
                    editor.mode === "edit" ? editor.blueprint.id : `new-${editor.preset?.id ?? ""}`
                  }
                  hosts={hosts}
                  templates={templates}
                  initial={
                    editor.mode === "edit"
                      ? formFromBlueprint(editor.blueprint)
                      : { ...EMPTY_FORM, ...(editor.preset?.form ?? {}) }
                  }
                  pendingTrigger={editor.mode === "create" ? editor.preset?.trigger : undefined}
                  existingTriggers={
                    editor.mode === "edit" ? (triggersById[editor.blueprint.id] ?? []) : []
                  }
                  blueprintId={editor.mode === "edit" ? editor.blueprint.id : undefined}
                  onCancel={() => setEditor(null)}
                  onSaved={(bp, created) => {
                    setBlueprints((prev) =>
                      prev.some((b) => b.id === bp.id)
                        ? prev.map((b) => (b.id === bp.id ? bp : b))
                        : [bp, ...prev],
                    );
                    if (created) {
                      const { trigger, secret } = withoutSecret(created);
                      setTriggersById((prev) => ({
                        ...prev,
                        [bp.id]: [...(prev[bp.id] ?? []), trigger],
                      }));
                      if (secret) setMinted({ type: trigger.type, triggerId: trigger.id, secret });
                    }
                    setEditor(null);
                  }}
                />
              ) : (
                <div className="space-y-2">
                  <div
                    className={cn("grid gap-2 sm:grid-cols-3", presets.length === 0 && "hidden")}
                  >
                    {presets.map((preset) => {
                      const Icon = preset.icon;
                      return (
                        <button
                          key={preset.id}
                          onClick={() => setEditor({ mode: "create", preset })}
                          className="text-left rounded-lg border border-dashed border-border p-3 hover:border-primary/50 hover:bg-primary/5 transition-colors"
                        >
                          <div className="flex items-center gap-2 text-sm font-medium">
                            <Icon className="w-4 h-4 text-primary" />
                            {preset.title}
                          </div>
                          <p className="text-[11px] text-text-muted mt-1 leading-snug">
                            {preset.blurb}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                  <button
                    onClick={() => setEditor({ mode: "create" })}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-dashed border-border text-xs text-text-muted hover:text-text hover:border-primary/40 transition-colors"
                  >
                    <Plus className="w-3 h-3" />
                    New automation from scratch
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function AutomationRow({
  blueprint,
  hosts,
  templates,
  triggers,
  onTriggers,
  onDelete,
  onToggle,
  onRun,
  onEdit,
}: {
  blueprint: any;
  hosts: any[];
  templates: any[];
  triggers: any[];
  onTriggers: (next: any[]) => void;
  onDelete: () => void;
  onToggle: () => void;
  onRun: () => void;
  onEdit: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [running, setRunning] = useState(false);
  const host = hosts.find((h) => h.id === blueprint.hostId);
  const promptTemplate =
    blueprint.agent && blueprint.promptTemplateId
      ? templates.find((t) => t.id === blueprint.promptTemplateId)
      : undefined;

  const run = async () => {
    setRunning(true);
    await onRun();
    setRunning(false);
  };

  const where = blueprint.dir
    ? blueprint.dir
    : blueprint.repoUrl
      ? blueprint.repoUrl
      : "the event's repo";

  return (
    <div className="rounded-lg border border-border bg-bg-card">
      <div className="flex items-start gap-3 p-3">
        <button
          onClick={() => setExpanded(!expanded)}
          className="mt-0.5 text-text-muted hover:text-text transition-colors"
          aria-label={expanded ? "Collapse" : "Expand triggers"}
        >
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
        </button>
        <AgentAvatar
          runtime={blueprint.agent ?? "terminal"}
          origin={workOrigin({
            source: "local-blueprint",
            triggers: triggers.map((t) => ({ type: t.type, source: t.config?.source })),
          })}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <Link
              href={`/local/automations/${blueprint.id}`}
              className="text-sm font-medium truncate hover:text-primary transition-colors"
            >
              {blueprint.name}
            </Link>
            {blueprint.agent ? (
              <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border border-primary/30 bg-primary/10 text-primary">
                <Bot className="w-3 h-3" />
                {AGENT_LABELS[blueprint.agent] ?? blueprint.agent}
              </span>
            ) : (
              <span className="text-[10px] px-1.5 py-0.5 rounded border border-border bg-bg text-text-muted">
                shell
              </span>
            )}
            {blueprint.agent && (
              <span
                className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border border-border bg-bg text-text-muted"
                title={
                  blueprint.sessionMode === "headless"
                    ? "Runs one turn and exits; the result lands in Needs you and can be resumed as a chat"
                    : "Stays open at the prompt so you can chat with it when you're ready"
                }
              >
                <MessageSquare className="w-3 h-3" />
                {blueprint.sessionMode === "headless" ? "exit when done" : "keeps session open"}
              </span>
            )}
            {blueprint.spawnMode === "hold" && (
              <span className="text-[10px] px-1.5 py-0.5 rounded border border-border bg-bg text-text-muted uppercase tracking-wide">
                hold
              </span>
            )}
          </div>
          <div className="text-[11px] text-text-muted mt-0.5 truncate">
            <span className="font-mono">{where}</span>
            {host ? ` on ${host.name}` : ""}
            {" · "}
            {blueprint.agent && blueprint.promptTemplateId ? (
              <span className="inline-flex items-center gap-1" title="Saved prompt">
                <BookOpen className="w-3 h-3 shrink-0" />
                {promptTemplate?.name ?? "saved prompt"}
              </span>
            ) : (
              String(blueprint.commandTemplate ?? "").split("\n")[0]
            )}
          </div>
          {triggers.length > 0 && (
            <div className="flex flex-wrap gap-1 mt-1.5">
              {triggers.map((t) => {
                const meta = TRIGGER_META[t.type as TriggerType];
                const Icon = meta ? triggerTypeIcon(t.type, t.config?.source) : Play;
                return (
                  <span
                    key={t.id}
                    className={cn(
                      "inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] max-w-full",
                      t.enabled
                        ? "border-border bg-bg text-text-muted"
                        : "border-border/50 text-text-muted/50 line-through",
                    )}
                    title={triggerSummary(t)}
                  >
                    <Icon className="w-3 h-3 shrink-0" />
                    <span className="truncate">
                      {meta?.label ?? t.type}: {triggerSummary(t)}
                    </span>
                  </span>
                );
              })}
            </div>
          )}
        </div>
        <div className="shrink-0 flex items-center gap-1">
          <button
            onClick={onToggle}
            className={cn(
              "px-2 py-1 rounded-md text-[11px] font-medium transition-colors",
              blueprint.enabled
                ? "bg-success/10 text-success"
                : "bg-bg border border-border text-text-muted hover:text-text",
            )}
            title={blueprint.enabled ? "Enabled — click to pause" : "Paused — click to enable"}
          >
            {blueprint.enabled ? "On" : "Paused"}
          </button>
          <Button size="sm" onClick={run} disabled={running} title="Run now">
            {running ? <Loader2 className="animate-spin" /> : <Play />}
            Run
          </Button>
          <button
            onClick={onEdit}
            className="p-1.5 rounded-md text-text-muted hover:text-text transition-colors"
            title="Edit automation"
            aria-label="Edit"
          >
            <Pencil className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={onDelete}
            className="p-1.5 rounded-md text-text-muted hover:text-error transition-colors"
            title="Delete automation"
            aria-label="Delete"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
      {expanded && (
        <TriggerList blueprintId={blueprint.id} triggers={triggers} onChange={onTriggers} />
      )}
    </div>
  );
}

function TriggerList({
  blueprintId,
  triggers,
  onChange,
}: {
  blueprintId: string;
  triggers: any[];
  onChange: (next: any[]) => void;
}) {
  const [showAdd, setShowAdd] = useState(false);
  const [minted, setMinted] = useState<MintedSecret | null>(null);

  const handleDelete = async (triggerId: string) => {
    try {
      await api.deleteLocalBlueprintTrigger(blueprintId, triggerId);
      onChange(triggers.filter((t) => t.id !== triggerId));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete trigger");
    }
  };

  const handleToggle = async (t: any) => {
    try {
      const res = await api.updateLocalBlueprintTrigger(blueprintId, t.id, { enabled: !t.enabled });
      onChange(triggers.map((x) => (x.id === t.id ? res.trigger : x)));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update trigger");
    }
  };

  return (
    <div className="border-t border-border/60 px-3 py-2.5 space-y-2">
      <div className="text-[10px] uppercase tracking-wide text-text-muted/70">When</div>
      {triggers.length === 0 ? (
        <p className="text-xs text-text-muted/70">
          No triggers yet — this automation only runs when you press Run.
        </p>
      ) : (
        triggers.map((t) => {
          const meta = TRIGGER_META[t.type as TriggerType];
          const Icon = meta ? triggerTypeIcon(t.type, t.config?.source) : Play;
          return (
            <div key={t.id} className="flex items-center gap-2 text-xs">
              <Icon className="w-3.5 h-3.5 text-text-muted shrink-0" />
              <span className="text-[10px] uppercase tracking-wide text-text-muted w-16 shrink-0">
                {meta?.label ?? t.type}
              </span>
              <span className="font-mono text-text-muted truncate flex-1">{triggerSummary(t)}</span>
              {t.lastFiredAt && (
                <span className="text-[10px] text-text-muted/60 shrink-0">
                  last {new Date(t.lastFiredAt).toLocaleString()}
                </span>
              )}
              <button
                onClick={() => handleToggle(t)}
                className="text-[10px] text-text-muted hover:text-text shrink-0"
              >
                {t.enabled ? "pause" : "enable"}
              </button>
              <button
                onClick={() => handleDelete(t.id)}
                className="p-1 rounded text-text-muted hover:text-error transition-colors shrink-0"
                title="Delete trigger"
                aria-label="Delete trigger"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          );
        })
      )}

      {showAdd ? (
        <AddTriggerForm
          onCancel={() => setShowAdd(false)}
          onSubmit={async (type, config) => {
            const res = await api.createLocalBlueprintTrigger(blueprintId, { type, config });
            const shown = withoutSecret(res.trigger);
            onChange([...triggers, shown.trigger]);
            setShowAdd(false);
            toast.success("Trigger added");
            if (shown.secret) {
              setMinted({
                type: shown.trigger.type,
                triggerId: res.trigger.id,
                secret: shown.secret,
              });
            }
          }}
        />
      ) : (
        <button
          onClick={() => setShowAdd(true)}
          className="flex items-center gap-1 text-[11px] text-text-muted hover:text-text transition-colors"
        >
          <Plus className="w-3 h-3" />
          Add trigger
        </button>
      )}
      {minted && (
        <TriggerSecretDialog
          type={minted.type}
          triggerId={minted.triggerId}
          secret={minted.secret}
          onDone={() => setMinted(null)}
        />
      )}
    </div>
  );
}

/** A self-secret trigger's secret, shown once right after it is made. */
interface MintedSecret {
  type: SelfSecretTriggerType;
  triggerId: string;
  secret: string;
}

/**
 * Keep credentials out of the saved list. Only server-minted tokens
 * need the one-time dialog. The generic signing key was shown in the form.
 */
function withoutSecret(trigger: any): {
  trigger: any;
  secret: string | null;
} {
  const c = (trigger?.config ?? {}) as Record<string, unknown>;
  if (
    (trigger?.type !== "webhook" && !isSelfSecretTriggerType(String(trigger?.type ?? ""))) ||
    typeof c.secret !== "string" ||
    !c.secret
  ) {
    return { trigger, secret: null };
  }
  const { secret, ...rest } = c;
  return {
    trigger: { ...trigger, config: { ...rest, hasSecret: true } },
    secret: trigger.type === "webhook" ? null : String(secret),
  };
}

/** Trigger config editor. Returns the (type, config) pair on submit. */
function AddTriggerForm({
  initialType: initialTypeProp,
  initialConfig,
  onCancel,
  onSubmit,
  submitLabel = "Add",
}: {
  initialType?: TriggerType;
  initialConfig?: Record<string, unknown>;
  onCancel: () => void;
  onSubmit: (type: TriggerType, config: Record<string, unknown>) => Promise<void>;
  submitLabel?: string;
}) {
  const { features } = useFeatures();
  const initialType = initialTypeProp ?? defaultEventSource(features);
  const [type, setType] = useState<TriggerType>(initialType);
  const [saving, setSaving] = useState(false);
  const c = initialConfig ?? {};

  // schedule / webhook / ticket
  const [cron, setCron] = useState(String(c.cronExpression ?? "0 9 * * 1-5"));
  const [webhookKey, setWebhookKey] = useState<string | undefined>(() =>
    initialTypeProp === "webhook" && initialConfig
      ? typeof c.secret === "string"
        ? c.secret
        : undefined
      : newTriggerSecret(),
  );
  const [path, setPath] = useState(String(c.path ?? `local-${randomSlug()}`));
  const [source, setSource] = useState<(typeof TICKET_SOURCES)[number]>(
    (c.source as any) ?? (featureAllows("ticketSources", "github", features) ? "github" : "gitlab"),
  );
  const [labels, setLabels] = useState(Array.isArray(c.labels) ? c.labels.join(", ") : "");
  // github
  const [ghEvents, setGhEvents] = useState<string[]>(
    Array.isArray(c.events) && type === "github" ? (c.events as string[]) : ["review_requested"],
  );
  const [ghLogin, setGhLogin] = useState(String(c.login ?? ""));
  const [ghRepos, setGhRepos] = useState(Array.isArray(c.repos) ? c.repos.join(", ") : "");
  const [ghPostedBy, setGhPostedBy] = useState(
    c.postedBy === "bots" || c.postedBy === "anyone" ? c.postedBy : "people",
  );
  const [ghAuthorOnly, setGhAuthorOnly] = useState(c.authorOnly === true);
  const [ghIgnoreLogins, setGhIgnoreLogins] = useState(
    Array.isArray(c.ignoreLogins) ? c.ignoreLogins.join(", ") : "",
  );
  const [ghBodyMatches, setGhBodyMatches] = useState(String(c.bodyMatches ?? ""));
  const [ghReviewStates, setGhReviewStates] = useState<string[]>(
    Array.isArray(c.reviewStates) ? (c.reviewStates as string[]) : [],
  );
  const [ghSeverities, setGhSeverities] = useState(
    Array.isArray(c.severities) ? c.severities.join(", ") : "",
  );
  // slack
  const [channelId, setChannelId] = useState(String(c.channelId ?? ""));
  const [keyword, setKeyword] = useState(String(c.keyword ?? ""));
  const [mentionOnly, setMentionOnly] = useState(Boolean(c.mentionOnly));
  const [includeThreads, setIncludeThreads] = useState(Boolean(c.includeThreads));
  const [postedBy, setPostedBy] = useState(
    c.postedBy === "bots" || c.postedBy === "anyone" ? c.postedBy : "people",
  );
  const [bot, setBot] = useState(String(c.bot ?? ""));
  // linear
  const [lnEvents, setLnEvents] = useState<string[]>(
    Array.isArray(c.events) && type === "linear" ? (c.events as string[]) : ["assigned"],
  );
  const [lnUser, setLnUser] = useState(String(c.user ?? ""));
  const [lnTeams, setLnTeams] = useState(Array.isArray(c.teams) ? c.teams.join(", ") : "");
  const [lnOthersOnly, setLnOthersOnly] = useState(type === "linear" && c.othersOnly === true);
  // pagerduty
  const [pdEvents, setPdEvents] = useState<string[]>(
    Array.isArray(c.events) && type === "pagerduty"
      ? (c.events as string[])
      : ["incident.triggered"],
  );
  const [pdServices, setPdServices] = useState(
    Array.isArray(c.services) ? c.services.join(", ") : "",
  );
  const [pdUrgency, setPdUrgency] = useState<"any" | "high" | "low">(
    c.urgency === "high" || c.urgency === "low" ? c.urgency : "any",
  );
  // pylon
  const [pyEvents, setPyEvents] = useState(
    Array.isArray(c.events) && type === "pylon" ? c.events.join(", ") : "",
  );
  // github / gitlab: branch and workflow filters
  const [branches, setBranches] = useState(Array.isArray(c.branches) ? c.branches.join(", ") : "");
  const [workflows, setWorkflows] = useState(
    Array.isArray(c.workflows) ? c.workflows.join(", ") : "",
  );
  // gitlab
  const [glEvents, setGlEvents] = useState<string[]>(
    Array.isArray(c.events) && type === "gitlab" ? (c.events as string[]) : ["review_requested"],
  );
  const [glUsername, setGlUsername] = useState(String(c.username ?? ""));
  const [glProjects, setGlProjects] = useState(
    Array.isArray(c.projects) && type === "gitlab" ? c.projects.join(", ") : "",
  );
  // jira
  const [jrEvents, setJrEvents] = useState<string[]>(
    Array.isArray(c.events) && type === "jira" ? (c.events as string[]) : ["assigned"],
  );
  const [jrUser, setJrUser] = useState(type === "jira" ? String(c.user ?? "") : "");
  const [jrProjects, setJrProjects] = useState(
    Array.isArray(c.projects) && type === "jira" ? c.projects.join(", ") : "",
  );
  const [jrIssueTypes, setJrIssueTypes] = useState(
    Array.isArray(c.issueTypes) ? c.issueTypes.join(", ") : "",
  );
  const [jrStatuses, setJrStatuses] = useState(
    Array.isArray(c.statuses) ? c.statuses.join(", ") : "",
  );
  // sentry
  const [seEvents, setSeEvents] = useState<string[]>(
    Array.isArray(c.events) && type === "sentry" ? (c.events as string[]) : ["issue_created"],
  );
  const [seProjects, setSeProjects] = useState(
    Array.isArray(c.projects) && type === "sentry" ? c.projects.join(", ") : "",
  );
  const [seEnvironments, setSeEnvironments] = useState(
    Array.isArray(c.environments) ? c.environments.join(", ") : "",
  );
  const [seLevels, setSeLevels] = useState(Array.isArray(c.levels) ? c.levels.join(", ") : "");
  // alertmanager
  const [amEvents, setAmEvents] = useState<string[]>(
    Array.isArray(c.events) && type === "alertmanager" ? (c.events as string[]) : ["firing"],
  );
  const [amAlertnames, setAmAlertnames] = useState(
    Array.isArray(c.alertnames) ? c.alertnames.join(", ") : "",
  );
  const [amSeverities, setAmSeverities] = useState(
    Array.isArray(c.severities) ? c.severities.join(", ") : "",
  );
  const [amReceivers, setAmReceivers] = useState(
    Array.isArray(c.receivers) ? c.receivers.join(", ") : "",
  );
  // datadog
  const [ddEvents, setDdEvents] = useState<string[]>(
    Array.isArray(c.events) && type === "datadog" ? (c.events as string[]) : ["triggered"],
  );
  const [ddPriorities, setDdPriorities] = useState(
    Array.isArray(c.priorities) ? c.priorities.join(", ") : "",
  );
  const [ddTags, setDdTags] = useState(Array.isArray(c.tags) ? c.tags.join(", ") : "");
  const [ddMonitors, setDdMonitors] = useState(
    Array.isArray(c.monitors) ? c.monitors.join(", ") : "",
  );

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const list = (s: string) =>
    s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const toggle = (arr: string[], v: string) =>
    arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v];

  const build = (): Record<string, unknown> | string => {
    switch (type) {
      case "schedule":
        if (cron.trim().split(/\s+/).length !== 5) return "Cron expression needs five fields";
        return { cronExpression: cron.trim() };
      case "webhook":
        if (!path.trim()) return "Webhook path is required";
        return { path: path.trim(), ...(webhookKey ? { secret: webhookKey } : {}) };
      case "ticket": {
        const l = list(labels);
        return { source, ...(l.length ? { labels: l } : {}) };
      }
      case "github": {
        if (ghEvents.length === 0) return "Pick at least one GitHub event";
        const personal = ghEvents.some((e) => GITHUB_KINDS.find((k) => k.value === e)?.personal);
        if (personal && !ghLogin.trim()) return "Your GitHub username is required for those events";
        const r = list(ghRepos);
        const b = list(branches);
        const w = list(workflows);
        const l = list(labels);
        const actor = ghEvents.some((e) => GITHUB_ACTOR_KINDS.includes(e));
        const comment = ghEvents.some((e) => GITHUB_COMMENT_KINDS.includes(e));
        const ignore = list(ghIgnoreLogins);
        const sev = list(ghSeverities);
        return {
          events: ghEvents,
          ...(ghLogin.trim() ? { login: ghLogin.trim().replace(/^@/, "") } : {}),
          ...(r.length ? { repos: r } : {}),
          ...(b.length ? { branches: b } : {}),
          ...(w.length ? { workflows: w } : {}),
          ...(l.length ? { labels: l } : {}),
          ...(ignore.length ? { ignoreLogins: ignore } : {}),
          ...(actor && ghPostedBy !== "people" ? { postedBy: ghPostedBy } : {}),
          ...(actor && ghAuthorOnly ? { authorOnly: true } : {}),
          ...(comment && ghBodyMatches.trim() ? { bodyMatches: ghBodyMatches.trim() } : {}),
          ...(ghEvents.includes("pr_review_submitted") && ghReviewStates.length
            ? { reviewStates: ghReviewStates }
            : {}),
          ...(ghEvents.some((e) => GITHUB_ALERT_KINDS.includes(e)) && sev.length
            ? { severities: sev }
            : {}),
        };
      }
      case "gitlab": {
        if (glEvents.length === 0) return "Pick at least one GitLab event";
        const personal = glEvents.some((e) => GITLAB_KINDS.find((k) => k.value === e)?.personal);
        if (personal && !glUsername.trim())
          return "Your GitLab username is required for those events";
        const p = list(glProjects);
        const b = list(branches);
        const l = list(labels);
        return {
          events: glEvents,
          ...(glUsername.trim() ? { username: glUsername.trim().replace(/^@/, "") } : {}),
          ...(p.length ? { projects: p } : {}),
          ...(b.length ? { branches: b } : {}),
          ...(l.length ? { labels: l } : {}),
        };
      }
      case "jira": {
        if (jrEvents.length === 0) return "Pick at least one Jira event";
        const personal = jrEvents.some((e) => JIRA_KINDS.find((k) => k.value === e)?.personal);
        if (personal && !jrUser.trim())
          return "Your Jira account id, name, or email is required for those events";
        const p = list(jrProjects);
        const l = list(labels);
        const t = list(jrIssueTypes);
        const s = list(jrStatuses);
        return {
          events: jrEvents,
          ...(jrUser.trim() ? { user: jrUser.trim() } : {}),
          ...(p.length ? { projects: p } : {}),
          ...(l.length ? { labels: l } : {}),
          ...(t.length ? { issueTypes: t } : {}),
          ...(s.length ? { statuses: s } : {}),
        };
      }
      case "sentry": {
        if (seEvents.length === 0) return "Pick at least one Sentry event";
        const p = list(seProjects);
        const e = list(seEnvironments);
        const l = list(seLevels);
        return {
          events: seEvents,
          ...(p.length ? { projects: p } : {}),
          ...(e.length ? { environments: e } : {}),
          ...(l.length ? { levels: l } : {}),
        };
      }
      case "alertmanager": {
        if (amEvents.length === 0) return "Pick firing, resolved, or both";
        const a = list(amAlertnames);
        const s = list(amSeverities);
        const r = list(amReceivers);
        return {
          events: amEvents,
          ...(a.length ? { alertnames: a } : {}),
          ...(s.length ? { severities: s } : {}),
          ...(r.length ? { receivers: r } : {}),
        };
      }
      case "datadog": {
        if (ddEvents.length === 0) return "Pick at least one Datadog transition";
        const p = list(ddPriorities);
        const t = list(ddTags);
        const m = list(ddMonitors);
        return {
          events: ddEvents,
          ...(p.length ? { priorities: p } : {}),
          ...(t.length ? { tags: t } : {}),
          ...(m.length ? { monitors: m } : {}),
        };
      }
      case "slack":
        if (!/^[A-Z][A-Z0-9]{5,}$/.test(channelId.trim())) {
          return "Slack channel id looks wrong — it's the C0123… id from the channel details";
        }
        return {
          channelId: channelId.trim(),
          ...(keyword.trim() ? { keyword: keyword.trim() } : {}),
          ...(mentionOnly ? { mentionOnly: true } : {}),
          ...(includeThreads ? { includeThreads: true } : {}),
          ...(postedBy !== "people" ? { postedBy } : {}),
          ...(postedBy !== "people" && bot.trim() ? { bot: bot.trim() } : {}),
        };
      case "linear": {
        if (lnEvents.length === 0) return "Pick at least one Linear event";
        const personal = lnEvents.some((e) => LINEAR_KINDS.find((k) => k.value === e)?.personal);
        if (personal && !lnUser.trim())
          return "Your Linear name or user id is required for those events";
        if (lnOthersOnly && !lnUser.trim())
          return "Your Linear name or user id is required to skip your own tickets";
        const l = list(labels);
        const t = list(lnTeams);
        return {
          events: lnEvents,
          ...(lnUser.trim() ? { user: lnUser.trim().replace(/^@/, "") } : {}),
          ...(l.length ? { labels: l } : {}),
          ...(t.length ? { teams: t } : {}),
          ...(lnOthersOnly ? { othersOnly: true } : {}),
        };
      }
      case "pagerduty": {
        if (pdEvents.length === 0) return "Pick at least one PagerDuty event";
        const sv = list(pdServices);
        return {
          events: pdEvents,
          ...(sv.length ? { services: sv } : {}),
          ...(pdUrgency !== "any" ? { urgency: pdUrgency } : {}),
        };
      }
      case "pylon": {
        const ev = list(pyEvents);
        return ev.length ? { events: ev } : {};
      }
    }
  };

  const submit = async () => {
    const built = build();
    if (typeof built === "string") {
      toast.error(built);
      return;
    }
    setSaving(true);
    try {
      await onSubmit(type, built);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save trigger");
    }
    setSaving(false);
  };

  const checkbox = (k: EventKind, selected: string[], set: (next: string[]) => void) => (
    <label key={k.value} className="flex items-center gap-1.5 text-xs text-text-muted">
      <input
        type="checkbox"
        checked={selected.includes(k.value)}
        onChange={() => set(toggle(selected, k.value))}
        className="accent-[#6d28d9]"
      />
      {k.label}
    </label>
  );
  // A long checklist (GitHub's) sits under its groups' headings.
  const checkboxRow = (kinds: EventKind[], selected: string[], set: (next: string[]) => void) => {
    const groups = [...new Set(kinds.map((k) => k.group).filter((g): g is string => !!g))];
    return groups.length > 1 ? (
      <div className="space-y-1.5">
        {groups.map((group) => (
          <div key={group}>
            <p className="text-[11px] font-medium text-text-muted/70 mb-0.5">{group}</p>
            <div className="flex flex-wrap gap-x-3 gap-y-1">
              {kinds.filter((k) => k.group === group).map((k) => checkbox(k, selected, set))}
            </div>
          </div>
        ))}
      </div>
    ) : (
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {kinds.map((k) => checkbox(k, selected, set))}
      </div>
    );
  };

  return (
    <div className="rounded-md border border-border bg-bg p-2.5 space-y-2">
      <div className="flex items-center gap-1 flex-wrap">
        {automationChoices(features).triggerTypes.map((t) => {
          const Icon = TRIGGER_META[t].icon;
          return (
            <button
              key={t}
              type="button"
              onClick={() => setType(t)}
              className={cn(
                "inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] border transition-colors",
                type === t
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "border-border text-text-muted hover:text-text",
              )}
            >
              <Icon className="w-3 h-3" />
              {TRIGGER_META[t].label}
            </button>
          );
        })}
      </div>

      {type === "schedule" && (
        <input
          type="text"
          value={cron}
          onChange={(e) => setCron(e.target.value)}
          placeholder="0 9 * * 1-5"
          className={cn(smallInput, "w-full font-mono")}
        />
      )}

      {type === "webhook" && (
        <>
          <input
            type="text"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="my-hook-path"
            className={cn(smallInput, "w-full font-mono")}
          />
          {path.trim() && (
            <p className="text-[11px] text-text-muted font-mono break-all">
              POST {origin}/api/hooks/{path.trim()}
            </p>
          )}
          <WebhookSigning pending={webhookKey} onChange={setWebhookKey} />
        </>
      )}

      {type === "ticket" && (
        <div className="flex gap-2">
          <select
            value={source}
            onChange={(e) => setSource(e.target.value as any)}
            className={cn(smallInput, "w-auto")}
          >
            {automationChoices(features).ticketSources.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={labels}
            onChange={(e) => setLabels(e.target.value)}
            placeholder="labels, comma-separated (optional)"
            className={cn(smallInput, "flex-1")}
          />
        </div>
      )}

      {type === "github" && (
        <div className="space-y-2">
          {checkboxRow(GITHUB_KINDS, ghEvents, setGhEvents)}
          <div className="flex gap-2">
            <input
              type="text"
              value={ghLogin}
              onChange={(e) => setGhLogin(e.target.value)}
              placeholder="your GitHub username"
              required={ghEvents.some((e) => GITHUB_KINDS.find((k) => k.value === e)?.personal)}
              aria-invalid={
                ghEvents.some((e) => GITHUB_KINDS.find((k) => k.value === e)?.personal) &&
                !ghLogin.trim()
              }
              className={cn(smallInput, "flex-1 font-mono aria-[invalid=true]:border-error/60")}
            />
            <input
              type="text"
              value={ghRepos}
              onChange={(e) => setGhRepos(e.target.value)}
              placeholder="owner/repo, owner/other (optional)"
              className={cn(smallInput, "flex-1 font-mono")}
            />
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={branches}
              onChange={(e) => setBranches(e.target.value)}
              placeholder="branches, e.g. main, release/* (optional)"
              className={cn(smallInput, "flex-1 font-mono")}
            />
            <input
              type="text"
              value={workflows}
              onChange={(e) => setWorkflows(e.target.value)}
              placeholder="workflows, e.g. CI (optional)"
              className={cn(smallInput, "flex-1")}
            />
            <input
              type="text"
              value={labels}
              onChange={(e) => setLabels(e.target.value)}
              placeholder="labels (optional)"
              className={cn(smallInput, "w-40")}
            />
          </div>
          {ghEvents.some((e) => GITHUB_ACTOR_KINDS.includes(e)) && (
            <div className="flex gap-2 flex-wrap items-center">
              <select
                value={ghPostedBy}
                onChange={(e) => setGhPostedBy(e.target.value)}
                className={cn(smallInput, "w-44")}
                aria-label="Written by"
              >
                <option value="people">Written by people</option>
                <option value="bots">Written by bots</option>
                <option value="anyone">Written by anyone</option>
              </select>
              <label className="flex items-center gap-1.5 text-xs text-text-muted">
                <input
                  type="checkbox"
                  checked={ghAuthorOnly}
                  onChange={(e) => setGhAuthorOnly(e.target.checked)}
                  className="accent-[#6d28d9]"
                />
                Only when the author replies
              </label>
            </div>
          )}
          <div className="flex gap-2">
            <input
              type="text"
              value={ghIgnoreLogins}
              onChange={(e) => setGhIgnoreLogins(e.target.value)}
              placeholder="never from these users, e.g. optio-bot (optional)"
              className={cn(smallInput, "flex-1 font-mono")}
            />
            {ghEvents.some((e) => GITHUB_COMMENT_KINDS.includes(e)) && (
              <input
                type="text"
                value={ghBodyMatches}
                onChange={(e) => setGhBodyMatches(e.target.value)}
                placeholder="comment starts with, e.g. /optio retry (optional)"
                className={cn(smallInput, "flex-1 font-mono")}
              />
            )}
            {ghEvents.some((e) => GITHUB_ALERT_KINDS.includes(e)) && (
              <input
                type="text"
                value={ghSeverities}
                onChange={(e) => setGhSeverities(e.target.value)}
                placeholder="severities, e.g. critical, high (optional)"
                className={cn(smallInput, "w-56")}
              />
            )}
          </div>
          {ghEvents.includes("pr_review_submitted") && (
            <div className="flex flex-wrap gap-x-3 gap-y-1">
              {GITHUB_REVIEW_STATES.map((state) => (
                <label key={state} className="flex items-center gap-1.5 text-xs text-text-muted">
                  <input
                    type="checkbox"
                    checked={ghReviewStates.includes(state)}
                    onChange={() => setGhReviewStates(toggle(ghReviewStates, state))}
                    className="accent-[#6d28d9]"
                  />
                  {state === "approved"
                    ? "Reviews that approve"
                    : state === "changes_requested"
                      ? "Reviews that request changes"
                      : "Reviews that comment"}
                </label>
              ))}
            </div>
          )}
          <p className="text-[11px] text-text-muted/80 leading-snug">
            Add a repo or org webhook pointing at{" "}
            <code className="font-mono break-all">{origin}/api/webhooks/github</code> with the
            server&apos;s <code className="font-mono">GITHUB_WEBHOOK_SECRET</code>, subscribed to
            Pull requests, Issues, Issue comments, Pull request reviews and review comments — plus
            Pushes, Branch or tag creation / deletion, Releases, Workflow runs, Check suites,
            Deployment statuses, Repository dispatches, Discussions and the Dependabot / code
            scanning / secret scanning alerts for those kinds.
          </p>
        </div>
      )}

      {type === "gitlab" && (
        <div className="space-y-2">
          {checkboxRow(GITLAB_KINDS, glEvents, setGlEvents)}
          <div className="flex gap-2">
            <input
              type="text"
              value={glUsername}
              onChange={(e) => setGlUsername(e.target.value)}
              placeholder="your GitLab username"
              required={glEvents.some((e) => GITLAB_KINDS.find((k) => k.value === e)?.personal)}
              aria-invalid={
                glEvents.some((e) => GITLAB_KINDS.find((k) => k.value === e)?.personal) &&
                !glUsername.trim()
              }
              className={cn(smallInput, "flex-1 font-mono aria-[invalid=true]:border-error/60")}
              data-testid="gitlab-username"
            />
            <input
              type="text"
              value={glProjects}
              onChange={(e) => setGlProjects(e.target.value)}
              placeholder="group/project, group/other (optional)"
              className={cn(smallInput, "flex-1 font-mono")}
            />
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={branches}
              onChange={(e) => setBranches(e.target.value)}
              placeholder="branches, e.g. main, release/* (optional)"
              className={cn(smallInput, "flex-1 font-mono")}
            />
            <input
              type="text"
              value={labels}
              onChange={(e) => setLabels(e.target.value)}
              placeholder="labels (optional)"
              className={cn(smallInput, "w-40")}
            />
          </div>
          <p className="text-[11px] text-text-muted/80 leading-snug">
            GitLab → project (or group) → Settings → Webhooks → URL{" "}
            <code className="font-mono break-all">{origin}/api/webhooks/gitlab</code>, secret token
            = the deployment&apos;s <code className="font-mono">GITLAB_WEBHOOK_SECRET</code>; enable
            push, merge request, issue, comment, pipeline and release events.
          </p>
        </div>
      )}

      {type === "slack" && (
        <div className="space-y-2">
          <div className="flex gap-2">
            <input
              type="text"
              value={channelId}
              onChange={(e) => setChannelId(e.target.value)}
              placeholder="channel id, e.g. C0123ABCD"
              required
              aria-invalid={!channelId.trim()}
              className={cn(smallInput, "flex-1 font-mono aria-[invalid=true]:border-error/60")}
            />
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="only when the message contains… (optional)"
              className={cn(smallInput, "flex-1")}
            />
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            <label className="flex items-center gap-1.5 text-xs text-text-muted">
              <input
                type="checkbox"
                checked={mentionOnly}
                onChange={(e) => setMentionOnly(e.target.checked)}
                className="accent-[#6d28d9]"
              />
              Only when the app is @-mentioned
            </label>
            <label className="flex items-center gap-1.5 text-xs text-text-muted">
              <input
                type="checkbox"
                checked={includeThreads}
                onChange={(e) => setIncludeThreads(e.target.checked)}
                className="accent-[#6d28d9]"
              />
              Include thread replies
            </label>
          </div>
          <div className="flex gap-2">
            <select
              value={postedBy}
              onChange={(e) => setPostedBy(e.target.value as typeof postedBy)}
              aria-label="Posted by"
              className={cn(smallInput, "flex-1")}
            >
              <option value="people">Posted by people</option>
              <option value="bots">Posted by bots (apps, integrations, alerts)</option>
              <option value="anyone">Posted by anyone</option>
            </select>
            {postedBy !== "people" && (
              <input
                type="text"
                value={bot}
                onChange={(e) => setBot(e.target.value)}
                placeholder="only this bot: name, B… or A… id (optional)"
                className={cn(smallInput, "flex-1")}
              />
            )}
          </div>
          <p className="text-[11px] text-text-muted/80 leading-snug">
            In your Slack app, set the Event Subscriptions request URL to{" "}
            <code className="font-mono break-all">{origin}/api/webhooks/slack/events</code>,
            subscribe to <code className="font-mono">message.channels</code> (and{" "}
            <code className="font-mono">app_mention</code> for @-mentions), invite the app to the
            channel, and set <code className="font-mono">SLACK_SIGNING_SECRET</code> on the server.
          </p>
        </div>
      )}

      {type === "linear" && (
        <div className="space-y-2">
          {checkboxRow(LINEAR_KINDS, lnEvents, setLnEvents)}
          <div className="flex gap-2">
            <input
              type="text"
              value={lnUser}
              onChange={(e) => setLnUser(e.target.value)}
              placeholder="your Linear name, @handle, or user id"
              required={
                lnOthersOnly ||
                lnEvents.some((e) => LINEAR_KINDS.find((k) => k.value === e)?.personal)
              }
              aria-invalid={
                (lnOthersOnly ||
                  lnEvents.some((e) => LINEAR_KINDS.find((k) => k.value === e)?.personal)) &&
                !lnUser.trim()
              }
              className={cn(smallInput, "flex-1 aria-[invalid=true]:border-error/60")}
            />
            <input
              type="text"
              value={lnTeams}
              onChange={(e) => setLnTeams(e.target.value)}
              placeholder="team keys, e.g. ENG (optional)"
              className={cn(smallInput, "w-40 font-mono")}
            />
            <input
              type="text"
              value={labels}
              onChange={(e) => setLabels(e.target.value)}
              placeholder="labels (optional)"
              className={cn(smallInput, "w-40")}
            />
          </div>
          <label className="flex items-center gap-1.5 text-xs text-text-muted">
            <input
              type="checkbox"
              checked={lnOthersOnly}
              onChange={(e) => setLnOthersOnly(e.target.checked)}
              className="accent-[#6d28d9]"
            />
            Only tickets from someone else
            <span className="text-text-muted/60">
              — skips tickets you created and ones you assigned to yourself
            </span>
          </label>
          <p className="text-[11px] text-text-muted/80 leading-snug">
            In Linear → Settings → API → Webhooks, add{" "}
            <code className="font-mono break-all">{origin}/api/webhooks/linear</code> for Issues and
            Comments, and set <code className="font-mono">LINEAR_WEBHOOK_SECRET</code> on the server
            to the webhook&apos;s signing secret.
          </p>
        </div>
      )}

      {type === "jira" && (
        <div className="space-y-2">
          {checkboxRow(JIRA_KINDS, jrEvents, setJrEvents)}
          <div className="flex gap-2">
            <input
              type="text"
              value={jrUser}
              onChange={(e) => setJrUser(e.target.value)}
              placeholder="your Jira account id, display name, or email"
              required={jrEvents.some((e) => JIRA_KINDS.find((k) => k.value === e)?.personal)}
              aria-invalid={
                jrEvents.some((e) => JIRA_KINDS.find((k) => k.value === e)?.personal) &&
                !jrUser.trim()
              }
              className={cn(smallInput, "flex-1 aria-[invalid=true]:border-error/60")}
              data-testid="jira-user"
            />
            <input
              type="text"
              value={jrProjects}
              onChange={(e) => setJrProjects(e.target.value)}
              placeholder="project keys, e.g. ENG (optional)"
              className={cn(smallInput, "w-44 font-mono")}
            />
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              value={labels}
              onChange={(e) => setLabels(e.target.value)}
              placeholder="labels (optional)"
              className={cn(smallInput, "flex-1")}
            />
            <input
              type="text"
              value={jrIssueTypes}
              onChange={(e) => setJrIssueTypes(e.target.value)}
              placeholder="issue types, e.g. Bug (optional)"
              className={cn(smallInput, "flex-1")}
            />
            <input
              type="text"
              value={jrStatuses}
              onChange={(e) => setJrStatuses(e.target.value)}
              placeholder="into statuses, e.g. In Progress (optional)"
              className={cn(smallInput, "flex-1")}
            />
          </div>
          <p className="text-[11px] text-text-muted/80 leading-snug">
            Jira → Settings → System → WebHooks → URL{" "}
            <code className="font-mono break-all">{origin}/api/webhooks/jira</code> with a secret;
            set <code className="font-mono">JIRA_WEBHOOK_SECRET</code> on the server to it. Events:
            issue created / updated, comment created.
          </p>
        </div>
      )}

      {type === "pagerduty" && (
        <div className="space-y-2">
          {checkboxRow(PAGERDUTY_KINDS, pdEvents, setPdEvents)}
          <div className="flex gap-2">
            <input
              type="text"
              value={pdServices}
              onChange={(e) => setPdServices(e.target.value)}
              placeholder="services, e.g. Checkout API, PROD1 (optional)"
              className={cn(smallInput, "flex-1")}
            />
            <select
              value={pdUrgency}
              onChange={(e) => setPdUrgency(e.target.value as "any" | "high" | "low")}
              className={cn(smallInput, "w-36")}
              aria-label="Urgency"
            >
              <option value="any">Any urgency</option>
              <option value="high">High urgency</option>
              <option value="low">Low urgency</option>
            </select>
          </div>
          <p className="text-[11px] text-text-muted/80 leading-snug">
            PagerDuty → Integrations → Generic Webhooks (v3) → URL{" "}
            <code className="font-mono break-all">{origin}/api/webhooks/pagerduty</code>; the
            signing secret goes in the deployment&apos;s{" "}
            <code className="font-mono">PAGERDUTY_WEBHOOK_SECRET</code>.
          </p>
        </div>
      )}

      {type === "pylon" && (
        <div className="space-y-2">
          <input
            type="text"
            value={pyEvents}
            onChange={(e) => setPyEvents(e.target.value)}
            placeholder="event kinds, e.g. issue.created (optional — empty for any)"
            className={cn(smallInput, "w-full font-mono")}
          />
          <p className="text-[11px] text-text-muted/80 leading-snug">
            In Pylon → Settings → Triggers, add a webhook to{" "}
            <code className="font-mono break-all">{origin}/api/hooks/pylon/&lt;id&gt;</code> with
            the header <code className="font-mono">{SECRET_HEADER}</code>. The id and secret are
            made when the trigger is saved and shown once right after; the URL stays on the
            automation&apos;s page.
          </p>
        </div>
      )}

      {type === "sentry" && (
        <div className="space-y-2">
          {checkboxRow(SENTRY_KINDS, seEvents, setSeEvents)}
          <div className="flex gap-2">
            <input
              type="text"
              value={seProjects}
              onChange={(e) => setSeProjects(e.target.value)}
              placeholder="project slugs, e.g. backend (optional)"
              className={cn(smallInput, "flex-1 font-mono")}
            />
            <input
              type="text"
              value={seEnvironments}
              onChange={(e) => setSeEnvironments(e.target.value)}
              placeholder="environments, e.g. production (optional)"
              className={cn(smallInput, "flex-1")}
            />
            <input
              type="text"
              value={seLevels}
              onChange={(e) => setSeLevels(e.target.value)}
              placeholder="levels: fatal, error, warning (optional)"
              className={cn(smallInput, "flex-1")}
            />
          </div>
          <p className="text-[11px] text-text-muted/80 leading-snug">
            Sentry → Settings → Developer Settings → Internal Integrations → Webhook URL{" "}
            <code className="font-mono break-all">{origin}/api/webhooks/sentry</code>; enable the
            issue, alert rule and metric alert webhooks;{" "}
            <code className="font-mono">SENTRY_WEBHOOK_SECRET</code> = the integration&apos;s Client
            Secret.
          </p>
        </div>
      )}

      {type === "alertmanager" && (
        <div className="space-y-2">
          {checkboxRow(ALERTMANAGER_KINDS, amEvents, setAmEvents)}
          <div className="flex gap-2">
            <input
              type="text"
              value={amAlertnames}
              onChange={(e) => setAmAlertnames(e.target.value)}
              placeholder="alert names, e.g. HighErrorRate (optional)"
              className={cn(smallInput, "flex-1 font-mono")}
            />
            <input
              type="text"
              value={amSeverities}
              onChange={(e) => setAmSeverities(e.target.value)}
              placeholder="severities, e.g. critical (optional)"
              className={cn(smallInput, "flex-1")}
            />
            <input
              type="text"
              value={amReceivers}
              onChange={(e) => setAmReceivers(e.target.value)}
              placeholder="receivers (optional)"
              className={cn(smallInput, "w-40")}
            />
          </div>
          <p className="text-[11px] text-text-muted/80 leading-snug">
            Point an Alertmanager <code className="font-mono">webhook_config</code> (or a Grafana
            Webhook contact point) at{" "}
            <code className="font-mono break-all">{origin}/api/hooks/alertmanager/&lt;id&gt;</code>{" "}
            with <code className="font-mono">Authorization: Bearer &lt;secret&gt;</code> — or basic
            auth with any user and the secret as the password. The id and secret are made when the
            trigger is saved and shown once right after; the URL stays on the automation&apos;s
            page.
          </p>
        </div>
      )}

      {type === "datadog" && (
        <div className="space-y-2">
          {checkboxRow(DATADOG_KINDS, ddEvents, setDdEvents)}
          <div className="flex gap-2">
            <input
              type="text"
              value={ddPriorities}
              onChange={(e) => setDdPriorities(e.target.value)}
              placeholder="priorities, e.g. P1, P2 (optional)"
              className={cn(smallInput, "w-44 font-mono")}
            />
            <input
              type="text"
              value={ddTags}
              onChange={(e) => setDdTags(e.target.value)}
              placeholder="tags, e.g. service:checkout (optional)"
              className={cn(smallInput, "flex-1 font-mono")}
            />
            <input
              type="text"
              value={ddMonitors}
              onChange={(e) => setDdMonitors(e.target.value)}
              placeholder="monitors, by id or title (optional)"
              className={cn(smallInput, "flex-1")}
            />
          </div>
          <p className="text-[11px] text-text-muted/80 leading-snug flex items-start gap-1.5">
            <span>
              Datadog → Integrations → Webhooks: URL{" "}
              <code className="font-mono break-all">{origin}/api/hooks/datadog/&lt;id&gt;</code>, a
              custom header <code className="font-mono">{SECRET_HEADER}: &lt;secret&gt;</code>, and
              the payload template (copy it) so the transition, priority and tags reach the trigger;
              then <code className="font-mono">@webhook-&lt;name&gt;</code> in the monitor&apos;s
              message. The id and secret are made when the trigger is saved and shown once right
              after.
            </span>
            <CopyButton value={DATADOG_PAYLOAD_TEMPLATE} label="Payload template" />
          </p>
        </div>
      )}

      <div className="flex items-center gap-2">
        <Button size="sm" onClick={submit} disabled={saving}>
          {saving && <Loader2 className="animate-spin" />}
          {submitLabel}
        </Button>
        <Button variant="secondary" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Labelled row of the editor (hoisted so inputs keep focus across re-renders). */
function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-2 sm:grid-cols-[72px_1fr] items-start">
      <div className="text-[10px] uppercase tracking-wide text-text-muted/70 pt-2">{label}</div>
      <div className="space-y-2 min-w-0">{children}</div>
    </div>
  );
}

function AutomationEditor({
  hosts,
  templates,
  initial,
  pendingTrigger,
  existingTriggers = [],
  blueprintId,
  onCancel,
  onSaved,
}: {
  hosts: any[];
  /** Saved prompts from the Prompts library (all kinds). */
  templates: any[];
  initial: FormState;
  /** Create mode: a trigger to attach right after the automation is created. */
  pendingTrigger?: { type: TriggerType; config: Record<string, unknown> };
  /** Edit mode: the blueprint's already-saved triggers (drives the param hints). */
  existingTriggers?: any[];
  blueprintId?: string;
  onCancel: () => void;
  onSaved: (blueprint: any, trigger?: any) => void;
}) {
  const [form, setForm] = useState<FormState>(initial);
  const [trigger, setTrigger] = useState<
    { type: TriggerType; config: Record<string, unknown> } | null | undefined
  >(pendingTrigger);
  const [editingTrigger, setEditingTrigger] = useState(!!pendingTrigger);
  // A preset seeds a trigger with blank required fields (login / user /
  // channelId). Until the user confirms it through the trigger form it is only
  // a suggestion — cancelling the form drops it instead of persisting a
  // trigger that can never fire.
  const [triggerConfirmed, setTriggerConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const host = hosts.find((h) => h.id === form.hostId);
  const { features } = useFeatures();
  const hintSource: string =
    trigger?.type ??
    (existingTriggers[0]?.type as string | undefined) ??
    defaultEventSource(features);
  const hints = useMemo(() => PARAM_HINTS[hintSource] ?? [], [hintSource]);
  const usingTemplate = !!form.agent && !!form.promptTemplateId;
  const selectedTemplate = usingTemplate
    ? templates.find((t) => t.id === form.promptTemplateId)
    : undefined;

  const save = async () => {
    if (!form.name.trim() || (!usingTemplate && !form.commandTemplate.trim())) {
      toast.error(form.agent ? "Name and prompt are required" : "Name and command are required");
      return;
    }
    if (form.locationKind === "dir" && !form.dir.trim()) {
      toast.error("Pick a directory");
      return;
    }
    if (form.locationKind === "repoUrl" && !form.repoUrl.trim()) {
      toast.error("Repo URL is required");
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        description: form.description.trim() || null,
        hostId: form.hostId || null,
        dir: form.locationKind === "dir" ? form.dir.trim() : null,
        repoUrl: form.locationKind === "repoUrl" ? form.repoUrl.trim() : null,
        commandTemplate: form.commandTemplate.trim(),
        promptTemplateId: usingTemplate ? form.promptTemplateId : null,
        agent: form.agent || null,
        spawnMode: form.spawnMode,
        sessionMode: form.sessionMode,
      };
      let bp: any;
      if (blueprintId) {
        bp = (await api.updateLocalBlueprint(blueprintId, payload)).blueprint;
      } else {
        const create = {
          ...payload,
          description: payload.description ?? undefined,
          hostId: payload.hostId ?? undefined,
          dir: payload.dir ?? undefined,
          repoUrl: payload.repoUrl ?? undefined,
        };
        bp = (await api.createLocalBlueprint(create)).blueprint;
      }
      let created: any;
      if (!blueprintId && trigger) {
        try {
          created = (await api.createLocalBlueprintTrigger(bp.id, trigger)).trigger;
        } catch (err) {
          toast.error(
            `Automation saved, but the trigger wasn't: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      toast.success(blueprintId ? "Automation updated" : "Automation created");
      onSaved(bp, created);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save automation");
    }
    setSaving(false);
  };

  return (
    <div className="rounded-lg border border-primary/30 bg-bg-card p-4 space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="block text-xs text-text-muted mb-1">Name</label>
          <input
            type="text"
            value={form.name}
            onChange={(e) => set("name", e.target.value)}
            placeholder="e.g. PR review requested"
            className={input}
          />
        </div>
        <div>
          <label className="block text-xs text-text-muted mb-1">
            Notes <span className="text-text-muted/60">(optional)</span>
          </label>
          <input
            type="text"
            value={form.description}
            onChange={(e) => set("description", e.target.value)}
            placeholder="what this is for"
            className={input}
          />
        </div>
      </div>

      <Section label="Who">
        <div className="flex flex-wrap gap-1">
          {automationChoices(features).agents.map((a) => (
            <button
              key={a}
              type="button"
              onClick={() => set("agent", a)}
              className={cn(
                "px-2.5 py-1 rounded-md text-xs border transition-colors",
                form.agent === a
                  ? "border-primary/40 bg-primary/10 text-primary"
                  : "border-border text-text-muted hover:text-text",
              )}
            >
              {AGENT_LABELS[a]}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setForm((f) => ({ ...f, agent: "", promptTemplateId: null }))}
            className={cn(
              "px-2.5 py-1 rounded-md text-xs border transition-colors",
              form.agent === ""
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border text-text-muted hover:text-text",
            )}
          >
            Shell command
          </button>
        </div>
      </Section>

      <Section label="What">
        {form.agent && (
          <select
            value={form.promptTemplateId ?? ""}
            onChange={(e) => set("promptTemplateId", e.target.value || null)}
            aria-label="Use a saved prompt"
            className={input}
          >
            <option value="">Write it here</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
                {t.kind ? ` (${t.kind})` : ""}
              </option>
            ))}
          </select>
        )}
        {usingTemplate ? (
          <div className="rounded-lg border border-border bg-bg px-3 py-2">
            <pre className="font-mono text-xs text-text-muted whitespace-pre-wrap break-words max-h-32 overflow-hidden">
              {selectedTemplate
                ? previewLines(String(selectedTemplate.template ?? ""))
                : "This saved prompt is no longer in the library."}
            </pre>
            <p className="text-[11px] text-text-muted/70 mt-1.5">
              Rendered from the saved prompt; trigger params still substitute.{" "}
              <a href="/templates" className="text-primary hover:underline">
                Edit it in Prompts
              </a>
            </p>
          </div>
        ) : (
          <textarea
            value={form.commandTemplate}
            onChange={(e) => set("commandTemplate", e.target.value)}
            rows={form.agent ? 6 : 2}
            placeholder={
              form.agent
                ? "Review {{url}} and post your findings as a PR comment…"
                : "claude {{prompt}}"
            }
            className={cn(input, "font-mono resize-y")}
          />
        )}
        {!usingTemplate && hints.length > 0 && (
          <div className="flex flex-wrap gap-1 items-center">
            <span className="text-[10px] text-text-muted/70 mr-1">
              {TRIGGER_META[hintSource as TriggerType]?.label ?? hintSource} params:
            </span>
            {hints.map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => set("commandTemplate", `${form.commandTemplate}{{${h}}}`)}
                className="px-1.5 py-0.5 rounded border border-border bg-bg text-[10px] font-mono text-text-muted hover:text-text"
                title="Append to the prompt"
              >
                {`{{${h}}}`}
              </button>
            ))}
          </div>
        )}
        {!usingTemplate && (
          <p className="text-[11px] text-text-muted/70">
            {form.agent
              ? "Rendered as the agent's prompt. Params are substituted as-is."
              : 'Runs as a shell command. Params are shell-quoted before substitution — write claude {{prompt}}, not claude "{{prompt}}".'}
          </p>
        )}
      </Section>

      <Section label="Where">
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <select
            value={form.hostId}
            onChange={(e) => {
              set("hostId", e.target.value);
              set("dir", "");
            }}
            className={input}
          >
            <option value="">Any online host</option>
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </select>
          <div className="space-y-1.5">
            <div className="flex items-center gap-3 flex-wrap">
              {(
                [
                  ["event", "The event's repo"],
                  ["dir", "A directory"],
                  ["repoUrl", "A repo URL"],
                ] as Array<[FormState["locationKind"], string]>
              ).map(([k, label]) => (
                <label key={k} className="flex items-center gap-1.5 text-xs text-text-muted">
                  <input
                    type="radio"
                    name="automation-location"
                    checked={form.locationKind === k}
                    onChange={() => set("locationKind", k)}
                    className="accent-[#6d28d9]"
                  />
                  {label}
                </label>
              ))}
            </div>
            {form.locationKind === "event" && (
              <p className="text-[11px] text-text-muted/70">
                Uses the folder whose git remote matches the PR / issue&apos;s repo; otherwise the
                host&apos;s first folder.
              </p>
            )}
            {form.locationKind === "dir" &&
              (host && host.dirs?.length > 0 ? (
                <select
                  value={form.dir}
                  onChange={(e) => set("dir", e.target.value)}
                  className={cn(input, "font-mono")}
                >
                  <option value="">Pick a directory…</option>
                  {host.dirs.map((d: any) => (
                    <option key={d.path} value={d.path}>
                      {d.path}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={form.dir}
                  onChange={(e) => set("dir", e.target.value)}
                  placeholder="/absolute/path/on/the/host"
                  className={cn(input, "font-mono")}
                />
              ))}
            {form.locationKind === "repoUrl" && (
              <input
                type="text"
                value={form.repoUrl}
                onChange={(e) => set("repoUrl", e.target.value)}
                placeholder="https://github.com/owner/repo — matched against the host's folders"
                className={cn(input, "font-mono")}
              />
            )}
          </div>
        </div>
      </Section>

      <Section label="Then">
        {form.agent ? (
          <div className="grid gap-2 sm:grid-cols-2">
            {(
              [
                [
                  "interactive",
                  "Keep the session open",
                  "The agent halts at its prompt when the turn is done and waits in Needs you — come chat with it when you're ready.",
                ],
                [
                  "headless",
                  "Exit when done",
                  "Runs one turn and exits. The result lands in Needs you for review, and you can resume the session as a chat later.",
                ],
              ] as Array<[SessionMode, string, string]>
            ).map(([mode, title, blurb]) => (
              <button
                key={mode}
                type="button"
                onClick={() => set("sessionMode", mode)}
                className={cn(
                  "text-left rounded-lg border p-2.5 transition-colors",
                  form.sessionMode === mode
                    ? "border-primary/50 bg-primary/5"
                    : "border-border hover:border-primary/30",
                )}
              >
                <div className="text-xs font-medium">{title}</div>
                <p className="text-[11px] text-text-muted mt-0.5 leading-snug">{blurb}</p>
              </button>
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-text-muted/70">
            Shell commands exit when they finish; the result lands in Needs you.
          </p>
        )}
        <label className="flex items-center gap-2 text-xs text-text-muted">
          <input
            type="checkbox"
            checked={form.spawnMode === "hold"}
            onChange={(e) => set("spawnMode", e.target.checked ? "hold" : "auto")}
            className="accent-[#6d28d9]"
          />
          Don&apos;t start automatically — create the session and wait for me to press Start
        </label>
      </Section>

      {!blueprintId && (
        <Section label="When">
          {trigger && !editingTrigger ? (
            <div className="flex items-center gap-2 text-xs">
              {(() => {
                const Icon = triggerTypeIcon(trigger.type, trigger.config?.source as string);
                return <Icon className="w-3.5 h-3.5 text-text-muted" />;
              })()}
              <span className="font-mono text-text-muted truncate flex-1">
                {TRIGGER_META[trigger.type as TriggerType]?.label ?? triggerLabel(trigger.type)}:{" "}
                {triggerSummary(trigger)}
              </span>
              <button
                type="button"
                onClick={() => setEditingTrigger(true)}
                className="text-[11px] text-text-muted hover:text-text"
              >
                edit
              </button>
              <button
                type="button"
                onClick={() => {
                  setTrigger(null);
                  setTriggerConfirmed(false);
                }}
                className="text-[11px] text-text-muted hover:text-error"
              >
                remove
              </button>
            </div>
          ) : editingTrigger ? (
            <AddTriggerForm
              initialType={trigger?.type}
              initialConfig={trigger?.config}
              submitLabel="Use this trigger"
              onCancel={() => {
                setEditingTrigger(false);
                if (!triggerConfirmed) setTrigger(null);
              }}
              onSubmit={async (type, config) => {
                setTrigger({ type, config });
                setTriggerConfirmed(true);
                setEditingTrigger(false);
              }}
            />
          ) : (
            <button
              type="button"
              onClick={() => setEditingTrigger(true)}
              className="flex items-center gap-1 text-[11px] text-text-muted hover:text-text transition-colors"
            >
              <Plus className="w-3 h-3" />
              Add a trigger (or run it by hand)
            </button>
          )}
        </Section>
      )}

      <div className="flex items-center gap-2 pt-1">
        <Button size="sm" onClick={save} disabled={saving}>
          {saving ? <Loader2 className="animate-spin" /> : <Plus />}
          {blueprintId ? "Save changes" : "Create automation"}
        </Button>
        <Button variant="secondary" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
