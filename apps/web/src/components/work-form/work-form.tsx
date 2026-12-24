"use client";
import { Combobox } from "@/components/ui/combobox";

import { workHref } from "@/lib/work-href";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  DATADOG_PAYLOAD_TEMPLATE,
  GITHUB_REVIEW_STATES,
  getProviderCatalog,
  isSelfSecretTriggerType,
  promptDeliveryFor,
  promptSkills,
  providerForAgentType,
  type AgentCredential,
  type AgentCredentialMethodOption,
  type KeywordContext,
  type ModelProvider,
  type PickableSecret,
  type SelfSecretTriggerType,
  type WorkEnvironmentOptions,
  type WorkFormDefaults,
} from "@optio/shared";
import {
  ChevronDown,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  Circle,
  Clock,
  FolderOpen,
  GitBranch as GitBranchIcon,
  GitMerge,
  GitPullRequest,
  History,
  Link2,
  Loader2,
  Columns2,
  Rows3,
  LogOut,
  MessageSquare,
  Play,
  Save,
  Sparkles,
  Terminal,
  Ticket,
  Webhook,
} from "lucide-react";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { ModeCard } from "@/components/mode-card";
import { NumberInput } from "@/components/number-input";
import { useWorkLayout, type WorkLayout } from "./use-work-layout";
import { WorkSection as Section } from "./work-section";
import { Button, ButtonLink } from "@/components/ui/button";
import { inputClass } from "@/components/ui/input";
import { PageHeader } from "@/components/page-header";
import { Segmented } from "@/components/ui/segmented";
import { Disclosure } from "@/components/ui/disclosure";
import { OwnerChip } from "@/components/ui/owner-chip";
import { ManagedBanner } from "@/components/ui/managed-banner";
import { AgentChoice, DefaultsHint } from "@/components/agent-choice";
import { RunLocationPicker } from "@/components/run-location-picker";
import { PrIcon, TriggerIcon } from "@/components/brand-icon";
import {
  CopyButton,
  SECRET_HEADER,
  TriggerSecretDialog,
} from "@/components/triggers/pylon-secret-dialog";
import {
  EVENT_KINDS,
  GITHUB_ACTOR_KINDS,
  GITHUB_ALERT_KINDS,
  GITHUB_COMMENT_KINDS,
  PAGERDUTY_KINDS,
  type EventKind,
} from "@/components/triggers/event-trigger-details";
import { TriggerSelector, TriggerTypeButton, cronIsValid } from "@/components/trigger-selector";
import { useLocalHosts } from "@/hooks/use-local-hosts";
import { useFeatures } from "@/hooks/use-features";
import { useCurrentUser } from "@/hooks/use-current-user";
import {
  DEFAULT_EVENT_CONFIG,
  EMPTY_DRAFT,
  IDENTITY_KEY,
  KIND_NOUN,
  KIND_WORD,
  PRESETS,
  SLACK_CHANNEL_ID,
  offersMotePost,
  TERMINAL,
  TRIGGER_PARAMS,
  draftForFeatures,
  draftAvailable,
  presetsFor,
  whenTypesFor,
  describe,
  deriveKind,
  followThrough,
  fullOptionsApply,
  isEventWhen,
  isTriggered,
  isLocal,
  remoteWorkspaceDisabled,
  isOneShot,
  kindLock,
  missingFields,
  normalize,
  withMergeConfirmation,
  optionsFromRepo,
  runtimeLabel,
  runtimeOptions,
  slugify,
  thenOptions,
  whereOptions,
  isPodWork,
  pickedProvider,
  providerDisabled,
  providerModelsFor,
  pickedCredential,
  signInValue,
  usableCredentials,
  withCredential,
  withOwner,
  withEntry,
  entryOn,
  applyPreset as applyPresetTo,
  applyWorkDefaults,
  sameOptions,
  savedOptionsFor,
  startWith,
  withRepoDefaults,
  repoDefaultsApply,
  matchesRepoDefaults,
  resetToRepoDefaults,
  type EventTriggerType,
  type SentenceField,
  type WorkDraft,
  type Then,
  type WhenType,
  prSettingsApply,
  asksForPrompt,
  isCommand,
} from "./model";
import { createWork, rememberWorkDefaults, updateWork } from "./submit";
import { detailHref, type EditTarget } from "./load";
import { OwnerRow, SignInRow } from "./who-extras";
import { AddCredentialDialog } from "./add-credential-dialog";
import { MotePostPicker } from "./motepost-picker";
import { EnvironmentPanel } from "./environment-panel";
import { PromptEditor } from "@/components/prompt-editor/prompt-editor";
import { AutoMergeConfirmedNote, useAutoMergeConfirm } from "@/components/ui/auto-merge-confirm";
import { useMergeConfirmation } from "@/hooks/use-merge-confirmation";

/**
 * The one creation form. Configure When, Where, Who, What, Then, and Name
 * in dependency order. A review panel describes the work and links back to
 * the answers and any missing fields. There is no "type" to pick: the
 * row it becomes is derived from the answers (`deriveKind`).
 *
 * Built from the pieces the dedicated forms already use: the mode cards,
 * the run-location picker, the trigger selector, the agent options picker,
 * the number input.
 */

const INPUT = inputClass();
// Every control sits inside a card now, so inputs use the page background throughout.
const INPUT_INNER = INPUT;

const FIELD_IDS: Record<SentenceField, string> = {
  checkout: "session-where",
  repo: "session-where",
  machine: "session-where",
  prompt: "session-prompt",
  cron: "session-when",
  webhook: "session-when",
  identity: "session-when",
  channel: "session-when",
  events: "session-when",
};

const PRESET_ICONS: Record<string, ReactNode> = {
  pr: <PrIcon colored={false} />,
  assign: <Ticket className="w-3.5 h-3.5" />,
  chat: <MessageSquare className="w-3.5 h-3.5" />,
  terminal: <Terminal className="w-3.5 h-3.5" />,
  schedule: <Clock className="w-3.5 h-3.5" />,
  agent: <Bot className="w-3.5 h-3.5" />,
};

const WHEN_META: Record<WhenType, { label: string; icon: ReactNode }> = {
  manual: { label: "Now", icon: <Play className="w-3.5 h-3.5" /> },
  schedule: { label: "Schedule", icon: <Clock className="w-3.5 h-3.5" /> },
  webhook: { label: "Webhook", icon: <Webhook className="w-3.5 h-3.5" /> },
  ticket: { label: "Ticket", icon: <Ticket className="w-3.5 h-3.5" /> },
  github: { label: "GitHub", icon: <TriggerIcon type="github" /> },
  gitlab: { label: "GitLab", icon: <TriggerIcon type="gitlab" /> },
  slack: { label: "Slack", icon: <TriggerIcon type="slack" /> },
  linear: { label: "Linear", icon: <TriggerIcon type="linear" /> },
  jira: { label: "Jira", icon: <TriggerIcon type="jira" /> },
  pylon: { label: "Pylon", icon: <TriggerIcon type="pylon" /> },
  pagerduty: { label: "PagerDuty", icon: <TriggerIcon type="pagerduty" /> },
  sentry: { label: "Sentry", icon: <TriggerIcon type="sentry" /> },
  alertmanager: { label: "Alertmanager", icon: <TriggerIcon type="alertmanager" /> },
  datadog: { label: "Datadog", icon: <TriggerIcon type="datadog" /> },
  jenkins: { label: "Jenkins", icon: <TriggerIcon type="jenkins" /> },
};

/** What the identity field asks for, per event type that has one. */
const IDENTITY_FIELD: Partial<Record<EventTriggerType, { label: string; placeholder: string }>> = {
  github: { label: "GitHub username", placeholder: "octocat" },
  gitlab: { label: "GitLab username", placeholder: "octocat" },
  linear: { label: "Linear name or user id", placeholder: "Ada Lovelace" },
  jira: { label: "Jira account id, name, or email", placeholder: "ada@acme.test" },
};

/** An example prompt per triggered When, using that trigger's params. */
const PROMPT_PLACEHOLDER: Partial<Record<WhenType, string>> = {
  ticket: "{{ticketUrl}}, please triage this ticket.",
  linear: "{{ticketUrl}}, please triage this ticket.",
  jira: "{{ticketUrl}} ({{key}}, {{status}}): please triage this ticket.",
  github: "Review {{url}} and leave comments on anything risky.",
  gitlab: "Review {{url}} and leave comments on anything risky.",
  pagerduty:
    "Incident {{title}} ({{urgency}}) on {{service}}: {{url}}. Investigate and post what you find.",
  pylon: "Support issue {{title}} from {{account}}: {{url}}. Draft a reply.",
  sentry: "Sentry {{shortId}} in {{project}}: {{title}} ({{culprit}}). {{url}}. Find the cause.",
  alertmanager: "{{title}}: {{message}}. Alerts: {{alertnames}}. Investigate and report.",
  datadog: "Datadog monitor {{title}} is {{transition}} ({{priority}}): {{link}}. Investigate.",
  jenkins:
    "Jenkins build {{job}} #{{number}} {{event}} on {{branch}} ({{commit}}): {{url}}. Find why and fix it.\n\n{{log}}",
};

const THEN_CARDS: Record<
  Then,
  { icon: ReactNode; title: string; subtitle: string; description: string }
> = {
  exits: {
    icon: <LogOut className="w-5 h-5" />,
    title: "Exit when done",
    subtitle: "A one-shot run",
    description:
      "The agent does one turn of work and the run finishes. On a branch, it opens the PR first.",
  },
  "until-merged": {
    icon: <GitMerge className="w-5 h-5" />,
    title: "Work until merged",
    subtitle: "Follows the PR through",
    description:
      "Opens a PR, then comes back to fix failing CI, conflicts, and review feedback until it merges.",
  },
  "waits-for-me": {
    icon: <Terminal className="w-5 h-5" />,
    title: "Wait for me",
    subtitle: "An interactive session",
    description:
      "Stops at its prompt after each turn and lands in your “needs you” queue until you type.",
  },
  "waits-for-messages": {
    icon: <Bot className="w-5 h-5" />,
    title: "Persistent agent",
    subtitle: "Stays reachable",
    description:
      "Named and addressable. Keeps its memory between turns and wakes when a person or another agent messages it.",
  },
};

/**
 * With `edit`, the same form reopens saved recurring work — a scheduled
 * Task, a Job, or a Local automation — prefilled from its row. The kind is
 * fixed for the edit (`kindLock`); everything inside it is fair game, and
 * Save patches the row and its trigger in place.
 */
export function WorkForm({ edit }: { edit?: EditTarget } = {}) {
  const router = useRouter();
  const locked = edit?.kind ?? null;
  const { features, loaded: featuresLoaded } = useFeatures();
  const examples = useMemo(() => presetsFor(features), [features]);
  // Apply the deployment's choices to all new drafts, including presets and
  // asynchronously restored defaults. An edit keeps the saved definition.
  const [draft, setDraftRaw] = useReducer(
    (current: WorkDraft, change: (d: WorkDraft) => WorkDraft) => {
      const next = change(current);
      return edit ? next : draftForFeatures(next, features);
    },
    edit,
    (initial) => (initial ? initial.draft : normalize(PRESETS[0].apply(EMPTY_DRAFT))),
  );
  const [preset, setPreset] = useState<string | null>(edit ? null : PRESETS[0].id);
  const [submitting, setSubmitting] = useState(false);
  // A new self-secret trigger's (Pylon, Alertmanager, Datadog, Jenkins) secret, shown
  // once before moving to the work's page.
  const [mintedSecret, setMintedSecret] = useState<{
    type: SelfSecretTriggerType;
    triggerId: string;
    secret: string;
    href: string;
  } | null>(null);
  const [more, setMore] = useState(false);
  const [showDeps, setShowDeps] = useState(false);

  const [repos, setRepos] = useState<any[]>([]);
  const [reposLoading, setReposLoading] = useState(true);
  const [templates, setTemplates] = useState<any[]>([]);
  const [existingTasks, setExistingTasks] = useState<any[]>([]);
  const [workCount, setWorkCount] = useState<number | null>(null);
  // The signed-in account: its provider handle (GitHub login) prefills "about
  // you" event triggers; an admin may make organization secrets.
  const { user: me, userId, authDisabled, loaded, canManageDeploymentSecrets } = useCurrentUser();
  const { layout, setLayout } = useWorkLayout(userId, authDisabled);
  const compact = !edit && layout === "compact";
  useEffect(() => {
    // Reconcile the initial draft and a fresh response from /api/features.
    if (!edit) setDraftRaw((current) => current);
  }, [features, edit]);

  // Model providers you can pick, and secret names a pod can get (never values).
  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [providersLoaded, setProvidersLoaded] = useState(false);
  // Your last-used runtime + per-runtime options (GET /api/me/work-defaults);
  // null until loaded, and never fetched for an edit.
  const [savedDefaults, setSavedDefaults] = useState<WorkFormDefaults | null>(null);
  // Runtimes whose options you've changed here: switching back to one starts
  // from scratch, not your saved settings, and drops the "last settings" hint.
  const touchedRuntimes = useRef(new Set<string>());
  const defaultsApplied = useRef(false);
  // Set once you click an example chip: the form is then yours, even when the
  // chip is the one it opened on, and your last settings only fill blanks.
  const presetClicked = useRef(false);
  const [pickable, setPickable] = useState<PickableSecret[]>([]);
  // One line under Owner after a private pick switched it to you.
  const [ownerNote, setOwnerNote] = useState<string | null>(null);
  // What the runtime can sign in with — its keys and tokens, Bedrock providers —
  // for the work's owner (never values), and what `+` can add.
  const [credentialResult, setCredentialResult] = useState<{
    runtime: string;
    owner: WorkDraft["owner"];
    credentials: AgentCredential[];
    addable: AgentCredentialMethodOption[];
    failed?: boolean;
  } | null>(null);
  const [credentialAttempt, setCredentialAttempt] = useState(0);
  // A previous runtime or owner may still have a result until the effect runs.
  const signIns =
    credentialResult?.runtime === draft.runtime && credentialResult.owner === draft.owner
      ? credentialResult
      : null;
  const credentials = signIns?.credentials ?? [];
  const [addCredential, setAddCredential] = useState(false);
  const { hosts, loading: hostsLoading } = useLocalHosts();
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const runNameRef = useRef<HTMLInputElement>(null);

  // On a machine the checkout's git remote is the repo (the picker reports it).
  const [localRepoUrl, setLocalRepoUrl] = useState<string | null>(null);

  const setDraft = useCallback((patch: Partial<WorkDraft> | ((d: WorkDraft) => WorkDraft)) => {
    setDraftRaw((d) => normalize(typeof patch === "function" ? patch(d) : { ...d, ...patch }));
    setPreset(null);
  }, []);
  // "Merge it for me": with the deployment's merge confirmation on (Settings →
  // Access), ticking opens "Merge automatically?" and only accepting it turns
  // it on; without it, the checkbox alone decides.
  const mergeConfirmation = useMergeConfirmation();
  const mergeConfirm = useAutoMergeConfirm((on, confirmed) =>
    setDraft({
      mergeWhenReady: on,
      autoMergeConfirmed: confirmed,
      ...(on ? {} : { autoMergeConfirmedAt: null }),
    }),
  );
  // With the confirmation on, "Merge it for me" stays off until someone
  // confirms it: an example's default, or saved work nobody confirmed.
  useEffect(() => {
    if (mergeConfirmation) setDraftRaw((d) => withMergeConfirmation(d, true));
  }, [mergeConfirmation, draft.mergeWhenReady]);

  useEffect(() => {
    api
      .listRepos()
      .then((res) => setRepos(res.repos))
      .catch(() => {})
      .finally(() => setReposLoading(false));
    api
      .listTemplates()
      .then((res) => setTemplates(res.templates))
      .catch(() => {});
    api
      .listTasks({ limit: 100 })
      .then((res) => setExistingTasks(res.tasks))
      .catch(() => {});
    api
      .listTasksUnified({ type: "all", limit: 1 })
      .then((res) => setWorkCount(res.total ?? null))
      .catch(() => setWorkCount(null));
    api
      .listModelProviders()
      .then((res) => setProviders(res.providers ?? []))
      .catch(() => setProviders([]))
      .finally(() => setProvidersLoaded(true));
    if (!edit) {
      api
        .getWorkDefaults()
        .then((res) => setSavedDefaults(res.defaults ?? {}))
        .catch(() => setSavedDefaults({}));
    }
    api
      .listPickableSecrets()
      .then((res) => setPickable(res.secrets ?? []))
      .catch(() => setPickable([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loads the lists once, on mount
  }, []);

  // The sign-ins follow the runtime and the owner (yours are offered for your work).
  const { runtime, owner } = draft;
  useEffect(() => {
    setCredentialResult(null);
    if (runtime === TERMINAL) return;
    let live = true;
    api
      .listAgentCredentials(runtime, owner)
      .then(({ credentials, addable }) => {
        if (live)
          setCredentialResult({
            runtime,
            owner,
            credentials: credentials ?? [],
            addable: addable ?? [],
          });
      })
      .catch(() => {
        if (live)
          setCredentialResult({ runtime, owner, credentials: [], addable: [], failed: true });
      });
    return () => {
      live = false;
    };
  }, [runtime, owner, credentialAttempt]);

  // Someone else's private work (an admin's view): read-only, named in the banner.
  const foreignOwnerId = edit?.foreignOwnerId ?? null;
  const foreignOwnerName = edit?.foreignOwnerName ?? null;
  const readOnly = !!foreignOwnerId;

  // Pre-select the saved repo (by url) or the first one once the list is
  // known, like the Task form did. A new draft starts its agent from the
  // repo's saved defaults when the repo has its own (`withRepoDefaults`).
  useEffect(() => {
    if (!draft.repoId && repos.length > 0) {
      const first = repos.find((r: any) => r.repoUrl === draft.repoUrl) ?? repos[0];
      setDraftRaw((d) => {
        if (d.repoId) return d;
        const next: WorkDraft = {
          ...d,
          repoId: first.id,
          repoUrl: first.repoUrl,
          // An edit keeps what the row saved; a new draft starts from the repo.
          repoBranch: edit ? d.repoBranch : (first.defaultBranch ?? "main"),
        };
        if (edit) return next;
        // (or keeps your saved settings, when those were applied first).
        const seeded = Object.keys(d.agentOptions).length
          ? next
          : { ...next, agentOptions: optionsFromRepo(d.runtime, first) };
        return withRepoDefaults(seeded, first);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- picks a repo once the list is known; the url is only a hint for which
  }, [repos, draft.repoId]);

  // A blank New work form starts from your last settings — once, and only
  // while it is still the untouched first example (not an edit, not another
  // example, not anything you've changed).
  // A repo with saved defaults of its own still wins for pod work with it.
  useEffect(() => {
    if (
      edit ||
      defaultsApplied.current ||
      !savedDefaults ||
      !providersLoaded ||
      reposLoading ||
      hostsLoading
    ) {
      return;
    }
    defaultsApplied.current = true;
    const repoOf = (d: WorkDraft) => repos.find((r: any) => r.id === d.repoId);
    if (preset === PRESETS[0].id && !presetClicked.current) {
      setDraftRaw((d) =>
        withRepoDefaults(applyWorkDefaults(d, savedDefaults, providers, hosts), repoOf(d)),
      );
    } else if (preset) {
      // A chip clicked before the settings loaded (the first one included):
      // fill its blank options, but keep the Where and Then it chose.
      const p = examples.find((x) => x.id === preset);
      if (p) {
        setDraftRaw((d) => applyPresetTo(d, p, savedDefaults, providers, new Set(), repoOf(d)));
      }
    }
  }, [
    edit,
    savedDefaults,
    providersLoaded,
    reposLoading,
    hostsLoading,
    preset,
    examples,
    providers,
    repos,
    hosts,
  ]);

  /** Where a runtime's parameters start: your saved ones unless you've changed them here. */
  // (A repo with saved defaults of its own wins for pod work with it.)
  const startOptions = (d: WorkDraft, runtime: string): WorkDraft => {
    const saved = touchedRuntimes.current.has(runtime)
      ? null
      : savedOptionsFor(savedDefaults, runtime, providers);
    const repo = repos.find((r: any) => r.id === d.repoId);
    return startWith(d, runtime, repo, saved, providers);
  };

  // If GitHub was picked before the account loaded, fill the login in now.
  useEffect(() => {
    if (!me?.username || me.provider !== "github") return;
    setDraftRaw((d) =>
      d.when === "github" && !String(d.event.config.login ?? "").trim()
        ? { ...d, event: { ...d.event, config: { ...d.event.config, login: me.username } } }
        : d,
    );
  }, [me]);

  // A pod Task starts from the repo's configured parameters for the picked
  // runtime, so the picker shows what will actually run.
  const seedFromRepo = fullOptionsApply(draft) && draft.withRepo;
  const seedRuntime = draft.runtime;
  const seedRepoId = draft.repoId;
  useEffect(() => {
    if (!seedFromRepo) return;
    const repo = repos.find((r: any) => r.id === seedRepoId);
    if (!repo) return;
    setDraftRaw((d) =>
      Object.keys(d.agentOptions).length
        ? d
        : { ...d, agentOptions: optionsFromRepo(d.runtime, repo) },
    );
  }, [seedFromRepo, seedRuntime, seedRepoId, repos]);

  const local = isLocal(draft);
  // Landing on a saved machine no longer matches the "Open a PR" example.
  const activePreset = local && preset === PRESETS[0].id ? null : preset;
  const kind = deriveKind(draft);
  const effectiveRepoUrl = local ? (localRepoUrl ?? "") : draft.repoUrl;
  const repoRow = repos.find((r: any) => r.id === draft.repoId);
  const machineRepo = localRepoUrl ? repos.find((r: any) => r.repoUrl === localRepoUrl) : undefined;
  const machine = hosts.find((h) => h.id === draft.location.localHostId);
  // A Local branch uses its checkout's policy, even if the pod picker
  // remembers a different repo. An unregistered checkout has no policy.
  const policyRepo = local ? machineRepo : repoRow;
  const repoName = policyRepo?.fullName ?? null;
  const machineName = machine?.name ?? null;
  const sentenceCtx = useMemo(() => ({ repoName, machineName }), [repoName, machineName]);
  const sentence = useMemo(() => describe(draft, sentenceCtx), [draft, sentenceCtx]);
  const gaps = missingFields(draft, sentenceCtx);
  const prPlan = followThrough(draft, policyRepo, mergeConfirmation);
  const available = !!edit || draftAvailable(draft, features);
  // Named for what it is ("Job 12", "Terminal 12"), numbered after everything
  // the unified list counts; while the count is unknown (or the API predates
  // `total`) fall back to a timestamp so two unnamed rows never collide.
  const autoName = `${KIND_WORD[kind]} ${
    workCount == null ? new Date().toISOString().slice(0, 16).replace("T", " ") : workCount + 1
  }`;
  const params = TRIGGER_PARAMS[draft.when];
  const isTerminal = draft.runtime === TERMINAL;

  const applyPreset = (id: string) => {
    const p = examples.find((x) => x.id === id);
    if (!p) return;
    presetClicked.current = true;
    // A chip that leaves the options blank starts from your saved settings.
    setDraftRaw((d) =>
      applyPresetTo(
        d,
        p,
        savedDefaults,
        providers,
        touchedRuntimes.current,
        repos.find((r: any) => r.id === d.repoId),
      ),
    );
    setPreset(id);
  };

  const handleRepoChange = (repoId: string) => {
    const repo = repos.find((r: any) => r.id === repoId);
    if (!repo) return;
    // The agent and its parameters start from the repo's saved defaults.
    setDraft((d) =>
      withRepoDefaults(
        startOptions(
          {
            ...d,
            repoId: repo.id,
            repoUrl: repo.repoUrl,
            repoBranch: repo.defaultBranch ?? "main",
          },
          d.runtime,
        ),
        repo,
      ),
    );
  };

  const setWhen = (w: WhenType) => {
    setDraft((d) => {
      if (isEventWhen(w)) {
        // Prefill "you" from the signed-in account when the provider matches.
        const config = { ...DEFAULT_EVENT_CONFIG[w] };
        if (w === "github" && me?.provider === "github" && me.username) config.login = me.username;
        return {
          ...d,
          when: w,
          trigger: { type: "manual" },
          event: d.event.type === w ? d.event : { type: w, config },
        };
      }
      return { ...d, when: w };
    });
  };

  const setWhere = (location: WorkDraft["location"]) => {
    const runTarget = location.runTarget;
    // A pod defaults to one of your repos; a machine to the directory as it
    // is. An edit keeps the saved answer, since it is part of the kind.
    setDraft((d) =>
      startOptions(
        {
          ...d,
          location: {
            ...d.location,
            runTarget,
            remoteWorkspace: location.remoteWorkspace ?? null,
          },
          withRepo: edit ? d.withRepo : runTarget === "cluster",
        },
        d.runtime,
      ),
    );
  };

  // The picker starts from the repo's defaults only while there is a repo;
  // switching it off (or on) starts the parameters over.
  const setWithRepo = (withRepo: boolean) =>
    setDraft((d) => startOptions({ ...d, withRepo }, d.runtime));

  // Recurring work names each run; a one-off run just takes the name.
  const namesRuns =
    kind === "repo-blueprint" ||
    kind === "local-blueprint" ||
    (kind === "standalone" && isTriggered(draft));

  const insertParam = (name: string, field: "prompt" | "runName" = "prompt") => {
    const token = `{{${name}}}`;
    const el = field === "prompt" ? promptRef.current : runNameRef.current;
    setDraft((d) => {
      const text = d[field];
      if (!el) {
        const sep = text && !text.endsWith(" ") ? " " : "";
        return { ...d, [field]: `${text}${sep}${token}` };
      }
      const start = el.selectionStart ?? text.length;
      const end = el.selectionEnd ?? text.length;
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + token.length, start + token.length);
      });
      return { ...d, [field]: text.slice(0, start) + token + text.slice(end) };
    });
  };

  const jumpTo = (id: string) => {
    const section = document.getElementById(id);
    if (!section) return;
    section.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
      block: "start",
    });
    const target =
      id === "session-prompt"
        ? promptRef.current
        : (section.querySelector<HTMLElement>(
            'textarea:not([disabled]), input:not([type="hidden"]):not([disabled]), select:not([disabled])',
          ) ?? section.querySelector<HTMLElement>("button:not([disabled])"));
    target?.focus({ preventScroll: true });
  };
  const scrollTo = (field: SentenceField) => jumpTo(FIELD_IDS[field]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    if (draft.when === "schedule" && !cronIsValid(draft.trigger.cronExpression)) {
      toast.error("Invalid cron expression", {
        description: "Expected five space-separated fields.",
      });
      return;
    }
    setSubmitting(true);
    try {
      const created = edit
        ? await updateWork(edit, draft, { repoUrl: effectiveRepoUrl })
        : await createWork(draft, { repoUrl: effectiveRepoUrl, autoName });
      // Remember what you picked for next time (never blocks the submit).
      if (!edit) rememberWorkDefaults(draft);
      toast.success(created.toast);
      if (created.trigger?.secret && isSelfSecretTriggerType(draft.when)) {
        setMintedSecret({
          type: draft.when,
          triggerId: created.trigger.id,
          secret: created.trigger.secret,
          href: created.href,
        });
        return;
      }
      router.push(workHref(created.href));
    } catch (err) {
      toast.error(edit ? "Couldn't save it" : "Couldn't create it", {
        description: err instanceof Error ? err.message : "Unknown error",
      });
      setSubmitting(false);
    }
  };

  const submitLabel = edit
    ? "Save changes"
    : kind === "persistent-agent"
      ? "Create agent"
      : draft.when === "manual"
        ? draft.then === "until-merged"
          ? "Start work (until merged)"
          : draft.then === "exits"
            ? draft.withRepo
              ? "Start work (opens a PR)"
              : "Start work"
            : "Open session"
        : "Save";

  // The kind's own rules first, then (editing) the lock on the saved kind.
  const lock = (patch: Partial<WorkDraft>) => kindLock(draft, locked, patch);
  const wheres = whereOptions(draft);
  const runtimes = runtimeOptions(draft).map((r) => ({
    ...r,
    disabled: r.disabled ?? lock({ runtime: r.value, agentOptions: {} }),
  }));
  const thens = thenOptions(draft).map((c) => ({
    ...c,
    disabled: c.disabled ?? lock({ then: c.value }),
  }));
  const podDisabled =
    wheres.find((w) => w.value === "cluster")?.disabled ??
    lock({ location: { ...draft.location, runTarget: "cluster" } });
  const machineDisabled = lock({ location: { ...draft.location, runTarget: "local" } });
  const remoteWhereDisabled = remoteWorkspaceDisabled(draft, !!edit) ?? machineDisabled;
  const whenDisabled = Object.fromEntries(
    whenTypesFor(features).map((w) => [
      w,
      lock(
        isEventWhen(w)
          ? { when: w, trigger: { type: "manual" } }
          : { when: w, trigger: { type: w } },
      ),
    ]),
  ) as Record<WhenType, string | undefined>;
  const withRepoDisabled = (withRepo: boolean) => lock({ withRepo, agentOptions: {} });
  const detail = edit ? detailHref(edit) : null;

  // One line per card header — the answer so far, readable when scrolled past.
  const catalog = isTerminal ? null : getProviderCatalog(providerForAgentType(draft.runtime));
  const rawModel = catalog ? String(draft.agentOptions[catalog.modelField] ?? "") : "";
  const modelId = catalog?.aliases[rawModel] ?? rawModel; // "opus" → the latest Opus
  // Model providers: offered only when one serves this runtime.
  const provider = pickedProvider(draft, providers);
  const providerModels = providerModelsFor(draft, provider);
  const podWork = isPodWork(draft);
  // What the What section checks the prompt's keywords against: the agent
  // harness, how Optio hands it the prompt, and the skills its pod will have
  // (from the Environment panel; unknown on a machine, which has its own).
  const [envOptions, setEnvOptions] = useState<WorkEnvironmentOptions | null>(null);
  const keywordContext = useMemo<KeywordContext>(
    () => ({
      harness: isCommand(draft) ? "" : draft.runtime,
      delivery: promptDeliveryFor(kind, local),
      skills:
        podWork && envOptions ? promptSkills(envOptions, draft.runtime, draft.settings) : null,
    }),
    [draft, kind, local, podWork, envOptions],
  );
  // Every piece of pod work has an Owner: the organization's or yours. A
  // private provider or secret picked below switches it to you (`withOwner`
  // and friends in the model), with `ownerNote` saying why. The Owner row
  // sits in Where, above the environment it governs.
  // "Your last settings" while the parameters are still the saved ones.
  const savedForRuntime =
    !edit && !touchedRuntimes.current.has(draft.runtime)
      ? savedOptionsFor(savedDefaults, draft.runtime, providers)
      : null;
  const lastSettingsShown = !!savedForRuntime && sameOptions(draft.agentOptions, savedForRuntime);
  const resetLastSettings = () => {
    touchedRuntimes.current.add(draft.runtime);
    setDraft((d) => ({
      ...d,
      agentOptions: fullOptionsApply(d) && d.withRepo ? optionsFromRepo(d.runtime, repoRow) : {},
    }));
  };
  // Otherwise, for pod work with a repo: are these still the repo's defaults?
  const repoHint =
    !edit && !lastSettingsShown && repoDefaultsApply(draft) && repoRow
      ? matchesRepoDefaults(draft, repoRow)
        ? "same"
        : "changed"
      : null;
  const resetRepoDefaults = () => {
    touchedRuntimes.current.add(draft.runtime);
    setDraft((d) => resetToRepoDefaults(d, repoRow));
  };
  const modelLabel = modelId
    ? (providerModels?.find((m) => m.id === modelId)?.label ??
      catalog?.models.find((m) => m.id === modelId)?.label ??
      modelId)
    : "";
  // The "Signed in with" row: the agent's credentials and its usable
  // providers in one list. On a machine only providers apply (the machine's
  // own CLI login otherwise), so the row is there only when one does.
  const credential = pickedCredential(draft, credentials);
  const signInOptions = usableCredentials(draft, credentials, providers).map((c) => {
    const p = c.kind === "provider" ? providers.find((x) => x.id === c.providerId) : undefined;
    return { credential: c, disabled: p ? providerDisabled(draft, p, machine) : undefined };
  });
  // A selected sign-in must have a matching, usable option. Never run
  // under a saved identity the picker can't show. Default stays selectable.
  const signInId = isTerminal ? null : signInValue(draft);
  const selected = signInOptions.find((o) => o.credential.id === signInId);
  const loadingSignIn = !signIns || (signInId?.startsWith("provider:") && !providersLoaded);
  const signInProblem = !signInId
    ? null
    : loadingSignIn
      ? "Loading saved credential…"
      : signIns.failed
        ? "Could not load the saved credential."
        : !selected
          ? "The saved credential is unavailable."
          : selected.disabled
            ? `${selected.disabled}.`
            : null;
  const canSubmit =
    !readOnly &&
    !submitting &&
    available &&
    !signInProblem &&
    (!!edit || featuresLoaded) &&
    gaps.length === 0 &&
    (!draft.withRepo || !!effectiveRepoUrl);
  const defaultCredential = credentials.find((c) => c.default);
  const signInHint =
    signInProblem ??
    (credential
      ? `Signs in with ${credential.label}.`
      : provider
        ? `Reaches its models through ${provider.name} (${provider.region}).`
        : `Default uses the agent's usual sign-in${
            defaultCredential ? ` (${defaultCredential.label})` : ""
          }.`);
  const showSignIn = !isTerminal && (!local || signInOptions.length > 0 || !!signInId);
  const summaries = {
    when: WHEN_META[draft.when].label,
    where: local
      ? `${machine?.name ?? "My machine"}${draft.withRepo ? " · new branch" : ""}`
      : `Optio pod · ${draft.withRepo ? (repoRow?.fullName ?? "a repo") : "no repo"}`,
    who: isTerminal
      ? "Terminal"
      : `${runtimeLabel(draft.runtime)}${modelLabel ? ` · ${modelLabel}` : ""}${
          provider ? ` · ${provider.name}` : credential ? ` · ${credential.label}` : ""
        }`,
    then: THEN_CARDS[draft.then].title,
    name: draft.name.trim() || autoName,
  };

  return (
    <div
      className={cn(
        "page-column",
        compact
          ? "compact-work grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-(--work-panel-gap) py-(--work-panel-gap)"
          : "py-6 sm:py-8",
      )}
    >
      {addCredential && !isTerminal && (
        <AddCredentialDialog
          agentType={draft.runtime}
          agentLabel={runtimeLabel(draft.runtime)}
          addable={signIns?.addable ?? []}
          isAdmin={canManageDeploymentSecrets}
          initialOwner={draft.owner}
          onClose={() => setAddCredential(false)}
          onAdded={(c) => {
            setCredentialResult(
              (current) =>
                current && {
                  ...current,
                  credentials: [c, ...current.credentials.filter((x) => x.id !== c.id)],
                },
            );
            if (c.owner === "me" && draft.owner !== "me") {
              setOwnerNote(`${c.label} is yours, so this work now runs as you.`);
            }
            touchedRuntimes.current.add(draft.runtime);
            setDraft((d) => withCredential(d, c, providers));
            setAddCredential(false);
          }}
        />
      )}
      {mintedSecret && (
        <TriggerSecretDialog
          type={mintedSecret.type}
          triggerId={mintedSecret.triggerId}
          secret={mintedSecret.secret}
          onDone={() => router.push(workHref(mintedSecret.href))}
        />
      )}
      <Link
        href="/work"
        className={cn(
          "inline-flex items-center gap-1.5 text-xs text-text-muted hover:text-text",
          compact
            ? "h-9 w-9 justify-center rounded-lg border border-border bg-bg-card hover:bg-bg-hover"
            : "mb-5",
        )}
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        <span className={compact ? "sr-only" : undefined}>All work</span>
      </Link>
      {edit ? (
        <PageHeader
          icon={Terminal}
          title="Edit work"
          description={
            <>
              The same five answers you gave when you made it. It stays {KIND_NOUN[edit.kind]}; to
              turn it into something else,{" "}
              <Link href="/work/new" className="text-primary hover:underline">
                start new work
              </Link>
              .
            </>
          }
          actions={
            detail && (
              <ButtonLink href={detail} variant="secondary">
                <History />
                Runs & history
              </ButtonLink>
            )
          }
        />
      ) : (
        <PageHeader
          icon={compact ? undefined : Terminal}
          title="New work"
          compact={compact}
          description={!compact && "Choose when and where it runs, then describe the work."}
          actions={
            loaded && (
              <>
                {compact && examples.length > 0 && (
                  <select
                    aria-label="Use an example"
                    className={inputClass({ size: "sm", className: "w-40" })}
                    value=""
                    onChange={(event) => applyPreset(event.target.value)}
                  >
                    <option value="" disabled>
                      Use an example…
                    </option>
                    {examples.map((p) => (
                      <option key={p.id} value={p.id} title={p.hint}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                )}
                <Segmented<WorkLayout>
                  aria-label="New work layout"
                  surface="card"
                  value={layout}
                  onChange={setLayout}
                  options={[
                    { value: "standard", label: "Standard", icon: <Rows3 className="size-3.5" /> },
                    { value: "compact", label: "Compact", icon: <Columns2 className="size-3.5" /> },
                  ]}
                />
              </>
            )
          }
        />
      )}
      <div className={compact ? "col-span-2 min-w-0" : undefined}>
        {!edit && !compact && examples.length > 0 && (
          <section aria-label="Starting points" className="mb-4">
            <details className="group/examples">
              <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-md py-1 text-xs text-text-muted hover:text-text [&::-webkit-details-marker]:hidden">
                <ChevronDown
                  className="h-3.5 w-3.5 transition-transform group-open/examples:rotate-180"
                  aria-hidden
                />
                Use an example <span className="text-text-muted/70">(optional)</span>
              </summary>
              <div className="mt-2 flex flex-wrap gap-2 pb-1">
                {examples.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    aria-label={p.label}
                    aria-pressed={activePreset === p.id}
                    title={p.hint}
                    onClick={() => applyPreset(p.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs transition-colors",
                      activePreset === p.id
                        ? "border-primary/40 bg-primary/5 text-text"
                        : "border-border/70 text-text-muted hover:bg-bg-card hover:text-text",
                    )}
                  >
                    {PRESET_ICONS[p.id]}
                    {p.label}
                  </button>
                ))}
              </div>
            </details>
          </section>
        )}

        {edit?.managedBy && (
          <ManagedBanner managedBy={edit.managedBy} resourceId={edit.id} className="mb-4" />
        )}

        {readOnly && (
          <div className="flex flex-wrap items-center gap-2 mb-4 px-3 py-2.5 rounded-md border border-warning/30 bg-warning/5 text-sm text-warning">
            <OwnerChip
              size="sm"
              row={{ ownerUserId: foreignOwnerId, ownerName: foreignOwnerName }}
              viewerId={userId}
            />
            <p>— read-only. It runs with their credentials.</p>
          </div>
        )}

        <form onSubmit={handleSubmit}>
          <fieldset
            disabled={readOnly}
            className={cn(
              "grid min-w-0 items-start",
              compact
                ? "gap-x-3 gap-y-(--work-panel-gap) lg:grid-cols-2 lg:grid-rows-[auto_1fr]"
                : "gap-y-5 gap-x-6 xl:grid-cols-[minmax(0,1fr)_17rem]",
            )}
          >
            {/* Compact reads down each column. In Standard both groups stack beside the review panel. */}
            <div
              className={
                compact ? "min-w-0 space-y-(--work-panel-gap) lg:row-span-2" : "min-w-0 space-y-5"
              }
            >
              {/* ── When ────────────────────────────────────────────────────── */}
              <Section
                compact={compact && draft.when === "manual" ? "inline" : compact}
                step={1}
                label="When"
                hint="What starts it?"
                id="session-when"
              >
                <TriggerSelector
                  value={draft.trigger}
                  savedWebhook={edit?.draft.trigger}
                  onChange={(trigger) => setDraft({ trigger, when: trigger.type })}
                  manualLabel="Now"
                  typePicker={
                    compact
                      ? (pick) => (
                          <select
                            aria-label="Trigger"
                            value={draft.when}
                            className={inputClass({ size: "sm" })}
                            onChange={(event) => {
                              const when = event.target.value as WhenType;
                              if (isEventWhen(when)) setWhen(when);
                              else pick(when);
                            }}
                          >
                            {whenTypesFor(features).map((w) => (
                              <option key={w} value={w} disabled={!!whenDisabled[w]}>
                                {WHEN_META[w].label}
                              </option>
                            ))}
                          </select>
                        )
                      : undefined
                  }
                  inset
                  disabledTypes={whenDisabled}
                  extraActive={isEventWhen(draft.when)}
                  extra={whenTypesFor(features)
                    .filter(isEventWhen)
                    .map((w) => (
                      <TriggerTypeButton
                        key={w}
                        icon={WHEN_META[w].icon}
                        label={WHEN_META[w].label}
                        active={draft.when === w}
                        onClick={() => setWhen(w)}
                        disabled={whenDisabled[w]}
                      />
                    ))}
                />
                {isEventWhen(draft.when) && (
                  <EventConfig
                    type={draft.when}
                    config={draft.event.config}
                    onChange={(config) =>
                      setDraft((d) => ({
                        ...d,
                        event: { type: d.when as EventTriggerType, config },
                      }))
                    }
                  />
                )}
              </Section>

              {/* ── Where ───────────────────────────────────────────────────── */}
              <Section
                compact={compact}
                step={2}
                label="Where"
                hint="A pod, or your machine?"
                id="session-where"
              >
                <div className={compact ? "space-y-(--work-field-gap)" : "space-y-3"}>
                  <RunLocationPicker
                    compact={compact}
                    value={draft.location}
                    onChange={(location) =>
                      location.runTarget !== draft.location.runTarget
                        ? setWhere(location)
                        : setDraft({ location })
                    }
                    kind={draft.withRepo ? "task" : "job"}
                    agentType={draft.runtime || undefined}
                    onRepoUrlChange={setLocalRepoUrl}
                    hideSessionMode
                    inset
                    clusterDisabled={podDisabled}
                    localDisabled={machineDisabled}
                    remoteWorkspaceDisabled={remoteWhereDisabled}
                  />

                  <div
                    className={
                      compact
                        ? "space-y-(--work-field-gap)"
                        : "pt-3 border-t border-border space-y-3"
                    }
                  >
                    {local ? (
                      <>
                        <Segmented
                          value={draft.withRepo ? "branch" : "current"}
                          onChange={(v) => setWithRepo(v === "branch")}
                          options={[
                            {
                              value: "current",
                              label: "Current directory",
                              icon: <FolderOpen className="w-3 h-3" />,
                              disabled: withRepoDisabled(false),
                            },
                            {
                              value: "branch",
                              label: "New branch",
                              icon: <GitBranchIcon className="w-3 h-3" />,
                              disabled: withRepoDisabled(true),
                            },
                          ]}
                        />
                        {draft.withRepo ? (
                          <div className="grid grid-cols-1 sm:grid-cols-[auto_1fr] sm:items-end gap-3">
                            <div className={compact ? "sm:w-32" : "sm:w-56"}>
                              <label className="block text-sm text-text-muted mb-1.5">
                                Base branch
                              </label>
                              <BranchPicker
                                repoId={machineRepo?.id ?? null}
                                value={draft.repoBranch}
                                onChange={(repoBranch) => setDraft({ repoBranch })}
                              />
                            </div>
                            <p className="text-[11px] text-text-muted/80 sm:pb-2.5">
                              The agent branches off this in the checkout and opens a{" "}
                              {prNoun(machineRepo?.gitPlatform)} against it.
                            </p>
                          </div>
                        ) : (
                          <p className="text-[11px] text-text-muted/80">
                            {compact
                              ? "Works on the current branch. You or the agent can push."
                              : "Works in the directory as it is, on whatever branch is checked out. Nothing is pushed unless you or the agent do it."}
                          </p>
                        )}
                      </>
                    ) : (
                      <>
                        <Segmented
                          value={draft.withRepo ? "repo" : "none"}
                          onChange={(v) => setWithRepo(v === "repo")}
                          options={[
                            {
                              value: "repo",
                              label: "A repository",
                              icon: <GitPullRequest className="w-3 h-3" />,
                              disabled: withRepoDisabled(true),
                            },
                            {
                              value: "none",
                              label: "No repo",
                              icon: <Terminal className="w-3 h-3" />,
                              disabled: withRepoDisabled(false),
                            },
                          ]}
                        />
                        {draft.withRepo ? (
                          reposLoading ? (
                            <div className="flex items-center gap-2 text-text-muted text-sm py-1">
                              <Loader2 className="w-4 h-4 animate-spin" /> Loading repos...
                            </div>
                          ) : repos.length > 0 ? (
                            <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-3">
                              <div>
                                <label className="block text-sm text-text-muted mb-1.5">
                                  Repository
                                </label>
                                <select
                                  aria-label="Repository"
                                  value={draft.repoId}
                                  onChange={(e) => handleRepoChange(e.target.value)}
                                  className={INPUT_INNER}
                                >
                                  {repos.map((repo: any) => (
                                    <option key={repo.id} value={repo.id}>
                                      {repo.fullName} ({repo.defaultBranch})
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div className={compact ? "sm:w-32" : "sm:w-40"}>
                                <label className="block text-sm text-text-muted mb-1.5">
                                  Branch
                                </label>
                                <BranchPicker
                                  repoId={draft.repoId || null}
                                  value={draft.repoBranch}
                                  onChange={(repoBranch) => setDraft({ repoBranch })}
                                />
                              </div>
                            </div>
                          ) : (
                            <div className="text-sm text-text-muted py-1">
                              No repos configured.{" "}
                              <a href="/repos" className="text-primary hover:underline">
                                Add a repo
                              </a>{" "}
                              first, or pick My machine above.
                            </div>
                          )
                        ) : (
                          <p className="text-[11px] text-text-muted/80">
                            No checkout — results are logs and side effects through Connections.
                          </p>
                        )}
                      </>
                    )}
                  </div>

                  {offersMotePost(draft) && (
                    <MotePostPicker
                      value={draft.motePost ?? []}
                      onChange={(motePost) => setDraft((d) => ({ ...d, motePost }))}
                    />
                  )}
                  {podWork && (
                    <div
                      className={
                        compact
                          ? "space-y-(--work-field-gap)"
                          : "pt-3 border-t border-border space-y-3"
                      }
                    >
                      {/* Owner first: it decides which private secrets, connections,
                      MCP servers and skills the environment below can offer. */}
                      <OwnerRow
                        compact={compact}
                        owner={draft.owner}
                        note={ownerNote}
                        onChange={(owner) => {
                          setOwnerNote(null);
                          setDraft((d) => withOwner(d, owner, providers, pickable, credentials));
                        }}
                      />
                      <EnvironmentPanel
                        settings={draft.settings}
                        repoUrl={draft.withRepo ? effectiveRepoUrl || null : null}
                        agentType={draft.runtime}
                        owner={draft.owner}
                        prApplies={prSettingsApply(draft)}
                        command={isCommand(draft)}
                        podSecrets={draft.podSecrets ?? []}
                        entryOn={(entry) => entryOn(draft, entry)}
                        onToggleEntry={(entry, on) => {
                          const { draft: next, note } = withEntry(draft, entry, on);
                          if (note) setOwnerNote(note);
                          setDraft(next);
                        }}
                        onChange={(settings) => setDraft((d) => ({ ...d, settings }))}
                        onOptions={setEnvOptions}
                      />
                    </div>
                  )}
                </div>
              </Section>

              {/* ── Who ─────────────────────────────────────────────────────── */}
              <Section
                compact={compact}
                step={3}
                label="Who"
                hint="A terminal, or an agent?"
                id="session-who"
              >
                <div className="space-y-3">
                  <AgentChoice
                    compact={compact}
                    runtime={draft.runtime}
                    agentOptions={draft.agentOptions}
                    runtimes={runtimes}
                    onRuntimeChange={(runtime) => setDraft((d) => startOptions(d, runtime))}
                    onOptionsChange={(agentOptions) => {
                      touchedRuntimes.current.add(draft.runtime);
                      setDraft({ agentOptions });
                    }}
                    note={
                      isTerminal
                        ? "Just you at a shell prompt — no agent, no prompt."
                        : kind === "pod-session"
                          ? "A pod session opens a terminal and a Claude Code chat side by side — you type the first message there."
                          : local
                            ? "Uses the CLI and login already on the machine."
                            : "Runs with the server's agent credentials."
                    }
                    paramsHint={
                      local
                        ? "What the machine's CLI takes — the rest comes from its own config"
                        : draft.withRepo
                          ? "Starts from the repo's defaults; applies to this run only"
                          : "Blank means the runtime's default"
                    }
                    signIn={
                      showSignIn ? (
                        <SignInRow
                          compact={compact}
                          options={signInOptions}
                          value={signInId}
                          loading={!!loadingSignIn}
                          hint={signInHint}
                          onPick={(c) => {
                            if (c && c.owner === "me" && !local && draft.owner !== "me") {
                              setOwnerNote(`${c.label} is yours, so this work now runs as you.`);
                            }
                            touchedRuntimes.current.add(draft.runtime);
                            setDraft((d) => withCredential(d, c, providers));
                          }}
                          onAdd={local ? undefined : () => setAddCredential(true)}
                        />
                      ) : null
                    }
                    providerModels={providerModels}
                    runsOn={fullOptionsApply(draft) ? "pod" : "local"}
                    hostId={local ? draft.location.localHostId || undefined : undefined}
                    footer={
                      lastSettingsShown ? (
                        <DefaultsHint testId="work-last-settings" onReset={resetLastSettings}>
                          Your last settings
                        </DefaultsHint>
                      ) : repoHint ? (
                        <DefaultsHint testId="work-repo-defaults" onReset={resetRepoDefaults}>
                          {repoHint === "same"
                            ? "Repo defaults"
                            : "Changed from the repo's defaults"}
                        </DefaultsHint>
                      ) : null
                    }
                  />
                </div>
              </Section>
            </div>
            <div className={compact ? "min-w-0 space-y-(--work-panel-gap)" : "min-w-0 space-y-5"}>
              {/* ── What ────────────────────────────────────────────────────── */}
              {asksForPrompt(draft) && (
                <Section
                  compact={compact}
                  step={4}
                  label="What"
                  hint={
                    isCommand(draft)
                      ? "What should the shell run?"
                      : "What would you like to accomplish?"
                  }
                  id="session-prompt"
                >
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                      <label htmlFor="work-prompt" className="block text-sm text-text-muted">
                        {isCommand(draft)
                          ? "Command"
                          : draft.then === "waits-for-messages"
                            ? "Initial prompt"
                            : "Prompt"}
                        {kind === "local-terminal" && (
                          <span className="text-text-muted/60"> (optional)</span>
                        )}
                      </label>
                      {templates.length > 0 && !isCommand(draft) && (
                        <select
                          aria-label="Use a saved prompt"
                          value=""
                          onChange={(e) => {
                            const t = templates.find((x) => x.id === e.target.value);
                            if (t) setDraft({ prompt: t.template ?? "" });
                          }}
                          className={inputClass({
                            size: "sm",
                            className: "w-auto max-w-full text-text-muted",
                          })}
                        >
                          <option value="">Use a saved prompt…</option>
                          {templates.map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                    {isCommand(draft) ? (
                      <textarea
                        ref={promptRef}
                        id="work-prompt"
                        rows={5}
                        value={draft.prompt}
                        onChange={(e) => setDraft({ prompt: e.target.value })}
                        placeholder="./scripts/nightly-report.sh --since yesterday"
                        className={cn(INPUT, "resize-y min-h-36 leading-relaxed font-mono")}
                      />
                    ) : (
                      <PromptEditor
                        textareaRef={promptRef}
                        id="work-prompt"
                        value={draft.prompt}
                        onChange={(prompt) => setDraft({ prompt })}
                        context={keywordContext}
                        placeholder={
                          PROMPT_PLACEHOLDER[draft.when] ??
                          (draft.then === "waits-for-messages"
                            ? "Who this agent is and what it should do on its first turn."
                            : draft.withRepo
                              ? "Describe the change. Be specific about files to modify and expected behavior."
                              : "Describe what the agent should do. Reference Connections for external systems.")
                        }
                        className="min-h-36"
                      />
                    )}
                    {draft.when !== "manual" && (
                      <div className="mt-2">
                        <p className="text-xs text-text-muted/60 mb-1.5">
                          {params.length > 0 ? (
                            <>
                              From the {WHEN_META[draft.when].label} trigger — click to insert
                              {isCommand(draft) ? " (each value is shell-quoted)" : ""}:
                            </>
                          ) : draft.when === "webhook" ? (
                            <>
                              Each top-level field of the POSTed JSON is available as{" "}
                              <code className="font-mono">{"{{field}}"}</code> (nested values arrive
                              as JSON text).
                            </>
                          ) : (
                            "A schedule carries no parameters."
                          )}
                        </p>
                        {params.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {params.map((name) => (
                              <button
                                key={name}
                                type="button"
                                onClick={() => insertParam(name)}
                                className="px-1.5 py-0.5 rounded bg-bg border border-border font-mono text-[11px] text-text-muted hover:text-text hover:border-primary/50 transition-colors"
                              >
                                {`{{${name}}}`}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </Section>
              )}

              {/* ── Then ─────────────────────────────────────────── */}
              <Section
                compact={compact}
                step={asksForPrompt(draft) ? 5 : 4}
                label="Then"
                hint="What happens when a turn ends?"
                id="session-then"
              >
                {compact ? (
                  <select
                    aria-label="After a turn"
                    value={draft.then}
                    className={inputClass({ size: "sm" })}
                    title={THEN_CARDS[draft.then].description}
                    onChange={(event) => setDraft({ then: event.target.value as Then })}
                  >
                    {thens.map((c) => (
                      <option key={c.value} value={c.value} disabled={!!c.disabled}>
                        {THEN_CARDS[c.value].title}
                        {c.disabled && ` — ${c.disabled}`}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {thens.map((c) => (
                      <ModeCard
                        key={c.value}
                        active={draft.then === c.value}
                        onClick={() => setDraft({ then: c.value })}
                        icon={THEN_CARDS[c.value].icon}
                        title={THEN_CARDS[c.value].title}
                        subtitle={THEN_CARDS[c.value].subtitle}
                        description={THEN_CARDS[c.value].description}
                        disabled={!!c.disabled}
                        disabledHint={c.disabled}
                      />
                    ))}
                  </div>
                )}

                {prPlan && (
                  <div
                    className={
                      compact ? "mt-2 space-y-2" : "mt-3 pt-3 border-t border-border space-y-3"
                    }
                  >
                    {draft.then === "until-merged" && (
                      <label className="flex items-start gap-2 text-sm cursor-pointer">
                        <input
                          type="checkbox"
                          checked={draft.mergeWhenReady}
                          onChange={(e) => mergeConfirm.request(e.target.checked)}
                          className="mt-0.5"
                        />
                        <span>
                          Merge it for me when it&apos;s ready
                          <span className="block text-xs text-text-muted">
                            Off: the agent keeps the PR green and addresses feedback, and you merge
                            it.
                          </span>
                          {draft.mergeWhenReady && !draft.autoMergeConfirmed && (
                            <AutoMergeConfirmedNote
                              at={draft.autoMergeConfirmedAt}
                              className="block text-xs text-text-muted"
                            />
                          )}
                        </span>
                      </label>
                    )}
                    {mergeConfirm.dialog}
                    <PrPlanDetails
                      compact={compact}
                      autoMerge={prPlan.steps.some((step) => step.key === "merge" && step.on)}
                    >
                      <ol className="space-y-1.5">
                        {prPlan.steps.map((step) => (
                          <li key={step.key} className="flex items-start gap-2 text-sm">
                            {step.on ? (
                              <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0 text-success" />
                            ) : (
                              <Circle className="w-4 h-4 mt-0.5 shrink-0 text-text-muted/50" />
                            )}
                            <span className={cn(!step.on && "text-text-muted")}>
                              {step.label}
                              {step.detail && (
                                <span className="block text-xs text-text-muted">{step.detail}</span>
                              )}
                            </span>
                          </li>
                        ))}
                      </ol>
                      <p className="text-[11px] text-text-muted/80 mt-2">
                        {prPlan.fromRepo ? (
                          <>
                            Following{" "}
                            {policyRepo ? (policyRepo.fullName ?? "the repo") : "the repo"}
                            &apos;s settings
                            {policyRepo?.id && (
                              <>
                                {" "}
                                (
                                <Link
                                  href={`/repos/${policyRepo.id}`}
                                  className="text-primary hover:underline"
                                >
                                  change them
                                </Link>
                                )
                              </>
                            )}
                            . Pick <span className="font-medium">Work until merged</span> to follow
                            this PR through whatever they say.
                          </>
                        ) : (
                          <>
                            This work&apos;s own setting, over the repo&apos;s. Review and cautious
                            mode still come from the repo.
                          </>
                        )}
                      </p>
                    </PrPlanDetails>
                  </div>
                )}

                {draft.then === "waits-for-messages" && (
                  <div className="mt-3 pt-3 border-t border-border space-y-3">
                    <div>
                      <label className="block text-sm text-text-muted mb-1.5">Pod lifecycle</label>
                      <Segmented
                        value={draft.agent.podLifecycle}
                        onChange={(v) =>
                          setDraft((d) => ({ ...d, agent: { ...d.agent, podLifecycle: v } }))
                        }
                        options={[
                          { value: "sticky", label: "Sticky" },
                          { value: "always-on", label: "Always on" },
                          { value: "on-demand", label: "On demand" },
                        ]}
                      />
                      <p className="text-[11px] text-text-muted/80 mt-1.5">
                        {draft.agent.podLifecycle === "sticky"
                          ? "The pod stays warm for a while after each turn, then goes away until the next wake."
                          : draft.agent.podLifecycle === "always-on"
                            ? "The pod never goes away — fastest wake, highest cost."
                            : "A fresh pod for every turn — slowest wake, nothing idle."}
                      </p>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-sm text-text-muted mb-1.5">
                          System prompt <span className="text-text-muted/60">(optional)</span>
                        </label>
                        <textarea
                          rows={3}
                          value={draft.agent.systemPrompt}
                          onChange={(e) =>
                            setDraft((d) => ({
                              ...d,
                              agent: { ...d.agent, systemPrompt: e.target.value },
                            }))
                          }
                          className={cn(INPUT_INNER, "resize-y")}
                        />
                      </div>
                      <div>
                        <label className="block text-sm text-text-muted mb-1.5">
                          Operator manual{" "}
                          <span className="text-text-muted/60">(agents.md, optional)</span>
                        </label>
                        <textarea
                          rows={3}
                          value={draft.agent.agentsMd}
                          onChange={(e) =>
                            setDraft((d) => ({
                              ...d,
                              agent: { ...d.agent, agentsMd: e.target.value },
                            }))
                          }
                          placeholder="Blank = Optio's standard manual (messaging other agents, reading the inbox, finishing a turn)."
                          className={cn(INPUT_INNER, "font-mono resize-y")}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </Section>

              {/* ── Name ────────────────────────────────────────────────────── */}
              <Section
                compact={
                  compact && !namesRuns && draft.then !== "waits-for-messages" && !more
                    ? "inline"
                    : compact
                }
                step={asksForPrompt(draft) ? 6 : 5}
                label="Name"
                id="session-name"
              >
                <div className="space-y-3">
                  <div
                    className={cn(
                      "grid gap-3",
                      draft.then === "waits-for-messages" && "sm:grid-cols-2",
                    )}
                  >
                    <div>
                      <input
                        type="text"
                        aria-label="Work name"
                        value={draft.name}
                        onChange={(e) => setDraft({ name: e.target.value })}
                        placeholder={edit ? String(edit.row.name ?? "") : autoName}
                        className={INPUT}
                      />
                      <p className="text-xs text-text-muted/60 mt-1">
                        {draft.name.trim()
                          ? kind === "repo-task" ||
                            (kind === "repo-blueprint" && !draft.runName.trim())
                            ? "Also the title of the task that opens the PR."
                            : " "
                          : edit
                            ? "Leave blank to keep the current name."
                            : `Leave blank to call it “${autoName}”.`}
                      </p>
                    </div>
                    {namesRuns && (
                      <div>
                        <label className="block text-sm text-text-muted mb-1.5">
                          Each run is named <span className="text-text-muted/60">(optional)</span>
                        </label>
                        <input
                          ref={runNameRef}
                          type="text"
                          value={draft.runName}
                          onChange={(e) => setDraft({ runName: e.target.value })}
                          placeholder={
                            params.includes("ticketTitle")
                              ? "Triage: {{ticketTitle}}"
                              : params.includes("title")
                                ? "Review: {{title}}"
                                : draft.name.trim() || autoName
                          }
                          className={cn(INPUT, "font-mono")}
                        />
                        <p className="text-xs text-text-muted/60 mt-1">
                          {params.length > 0
                            ? "Filled in from the trigger each time it fires. Blank = the name above."
                            : draft.when === "webhook"
                              ? "Use {{field}} for any top-level field of the POSTed JSON. Blank = the name above."
                              : "Blank = the name above."}
                        </p>
                        {params.length > 0 && (
                          <div className="flex flex-wrap gap-1 mt-1.5">
                            {params.map((name) => (
                              <button
                                key={name}
                                type="button"
                                onClick={() => insertParam(name, "runName")}
                                className="px-1.5 py-0.5 rounded bg-bg border border-border font-mono text-[11px] text-text-muted hover:text-text hover:border-primary/50 transition-colors"
                              >
                                {`{{${name}}}`}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    {draft.then === "waits-for-messages" && (
                      <div>
                        <input
                          type="text"
                          value={draft.agent.slug}
                          onChange={(e) =>
                            setDraft((d) => ({
                              ...d,
                              agent: { ...d.agent, slug: slugify(e.target.value) },
                            }))
                          }
                          placeholder={slugify(draft.name.trim() || autoName)}
                          className={cn(INPUT, "font-mono")}
                        />
                        <p className="text-xs text-text-muted/60 mt-1">
                          Address — how other agents message it.
                        </p>
                      </div>
                    )}
                  </div>

                  <Disclosure open={more} onToggle={() => setMore(!more)} label="More">
                    <div className="space-y-4">
                      <div>
                        <label className="block text-sm text-text-muted mb-1.5">
                          Description <span className="text-text-muted/60">(optional)</span>
                        </label>
                        <input
                          type="text"
                          value={draft.description}
                          onChange={(e) => setDraft({ description: e.target.value })}
                          placeholder="Why does this exist? Who asked for it?"
                          className={INPUT}
                        />
                      </div>
                      {isOneShot(draft.then) && (
                        <div className="flex flex-wrap gap-6">
                          {draft.withRepo && (
                            <div>
                              <label className="block text-sm text-text-muted mb-1.5">
                                Priority
                              </label>
                              <NumberInput
                                min={1}
                                max={1000}
                                value={draft.priority}
                                onChange={(v) => setDraft({ priority: v })}
                                fallback={100}
                                className={inputClass({ className: "w-24" })}
                              />
                              <p className="text-xs text-text-muted/60 mt-1">
                                Lower = sooner. Default 100.
                              </p>
                            </div>
                          )}
                          {/* A Local automation's runs are terminals; they don't retry. */}
                          {locked !== "local-blueprint" && (
                            <div>
                              <label className="block text-sm text-text-muted mb-1.5">
                                Max retries
                              </label>
                              <NumberInput
                                min={0}
                                max={10}
                                value={draft.maxRetries}
                                onChange={(v) => setDraft({ maxRetries: v })}
                                fallback={3}
                                className={inputClass({ className: "w-24" })}
                              />
                            </div>
                          )}
                        </div>
                      )}
                      {kind === "repo-task" && (
                        <div>
                          <button
                            type="button"
                            onClick={() => setShowDeps(!showDeps)}
                            className="flex items-center gap-1.5 text-sm text-text-muted hover:text-text transition-colors"
                          >
                            <Link2 className="w-3.5 h-3.5" />
                            Dependencies{" "}
                            {draft.dependsOn.length > 0 && `(${draft.dependsOn.length})`}
                          </button>
                          {showDeps && (
                            <div className="mt-2 p-3 rounded-lg bg-bg border border-border">
                              <p className="text-xs text-text-muted/60 mb-2">
                                Wait for these to complete first.
                              </p>
                              {existingTasks.filter(
                                (t) => !["completed", "cancelled"].includes(t.state),
                              ).length === 0 ? (
                                <p className="text-xs text-text-muted">Nothing to wait on.</p>
                              ) : (
                                <div className="max-h-40 overflow-y-auto space-y-1">
                                  {existingTasks
                                    .filter((t) => !["completed", "cancelled"].includes(t.state))
                                    .map((t) => (
                                      <label
                                        key={t.id}
                                        className="flex items-center gap-2 text-xs py-0.5 cursor-pointer hover:bg-bg-hover rounded px-1"
                                      >
                                        <input
                                          type="checkbox"
                                          checked={draft.dependsOn.includes(t.id)}
                                          onChange={(e) =>
                                            setDraft((d) => ({
                                              ...d,
                                              dependsOn: e.target.checked
                                                ? [...d.dependsOn, t.id]
                                                : d.dependsOn.filter((id) => id !== t.id),
                                            }))
                                          }
                                        />
                                        <span className="truncate flex-1">{t.title}</span>
                                        <span className="text-text-muted shrink-0">{t.state}</span>
                                      </label>
                                    ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </Disclosure>
                </div>
              </Section>
            </div>
            <aside
              aria-label="Work summary"
              className={
                compact
                  ? "min-w-0 space-y-(--work-panel-gap)"
                  : "min-w-0 rounded-xl border border-border bg-bg-card/60 p-4 xl:sticky xl:top-6 xl:col-start-2 xl:row-start-1 xl:row-span-2 xl:max-h-[calc(100dvh-3rem)] xl:overflow-y-auto"
              }
            >
              <div className={compact ? "hidden" : "mb-4 flex items-center justify-between gap-2"}>
                <h2 className="text-sm font-semibold text-text-heading">Your work</h2>
                <span className="rounded-md bg-bg-hover px-2 py-1 text-[10px] text-text-muted">
                  {edit ? "Editing" : "Draft"}
                </span>
              </div>
              <div
                className={cn(
                  "flex items-start gap-2 rounded-lg border p-3 text-xs leading-relaxed",
                  gaps.length === 0
                    ? "border-border/70 bg-bg-subtle/60 text-text-muted"
                    : "border-border/70 bg-bg-subtle/60 text-text-muted",
                )}
              >
                <Sparkles className="w-3.5 h-3.5 shrink-0 mt-1" />
                <p>
                  {sentence.map((part, i) => {
                    const punct = "text" in part && /^[,.]/.test(part.text);
                    const sep = i > 0 && !punct ? " " : "";
                    return "missing" in part ? (
                      <span key={i}>
                        {sep}
                        <button
                          type="button"
                          onClick={() => scrollTo(part.field)}
                          className="px-1.5 rounded border border-dashed border-warning text-warning hover:bg-warning/10"
                        >
                          {part.missing}
                        </button>
                      </span>
                    ) : (
                      <span key={i}>
                        {sep}
                        {part.text}
                      </span>
                    );
                  })}
                </p>
              </div>

              <dl hidden={compact} className="my-4 divide-y divide-border/60">
                {[
                  ["When", summaries.when, "session-when"],
                  ["Where", summaries.where, "session-where"],
                  ["Who", summaries.who, "session-who"],
                  ...(asksForPrompt(draft)
                    ? [
                        [
                          "What",
                          draft.prompt.trim() ||
                            (kind === "local-terminal"
                              ? "Add a prompt (optional)"
                              : isCommand(draft)
                                ? "Add a command"
                                : "Add a prompt"),
                          "session-prompt",
                        ],
                      ]
                    : []),
                  ["Then", summaries.then, "session-then"],
                  ["Name", summaries.name, "session-name"],
                ].map(([label, value, id]) => (
                  <div key={label} className="py-2.5">
                    <dt className="mb-1 text-[10px] text-text-muted">{label}</dt>
                    <dd>
                      <a
                        href={`#${id}`}
                        onClick={(event) => {
                          event.preventDefault();
                          jumpTo(id);
                        }}
                        className="group flex items-start justify-between gap-2 text-xs text-text hover:text-text-heading"
                        title={value}
                      >
                        <span className="min-w-0 line-clamp-2 break-words">{value}</span>
                        <ArrowUpRight
                          aria-hidden
                          className="mt-0.5 h-3 w-3 shrink-0 text-text-muted group-hover:text-text"
                        />
                      </a>
                    </dd>
                  </div>
                ))}
              </dl>
              <div
                className={
                  compact
                    ? "flex flex-wrap items-center justify-between gap-2"
                    : "border-t border-border pt-4"
                }
              >
                {signInProblem ? (
                  <p role="status" className="text-xs text-warning">
                    {signInProblem}{" "}
                    {loadingSignIn
                      ? "Wait or choose Default."
                      : "Choose another sign-in or Default."}
                    {signIns?.failed && (
                      <button
                        type="button"
                        className="ml-1 underline"
                        onClick={() => setCredentialAttempt((n) => n + 1)}
                      >
                        Retry
                      </button>
                    )}
                  </p>
                ) : !available ? (
                  <p role="alert" className="text-xs text-warning">
                    This combination is unavailable. Choose another runtime or run location.
                  </p>
                ) : gaps.length > 0 ? (
                  <div className={compact ? "" : "mb-3"}>
                    <p hidden={compact} className="mb-2 text-xs text-text-muted">
                      Before you {edit ? "save" : "start"}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {[...new Set(gaps)].map((gap) => (
                        <button
                          key={gap}
                          type="button"
                          onClick={() => scrollTo(gap)}
                          className="rounded-md border border-warning/30 bg-warning/5 px-2 py-1 text-xs text-warning hover:bg-warning/10"
                        >
                          {gap === "prompt"
                            ? isCommand(draft)
                              ? "Add a command"
                              : "Add a prompt"
                            : `Choose ${gap === "cron" ? "a schedule" : gap === "repo" ? "a repository" : gap === "machine" ? "a machine" : gap === "checkout" ? "a directory" : gap}`}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p
                    role="status"
                    className={cn(
                      "flex items-center gap-1.5 text-xs text-text-muted",
                      !compact && "mb-3",
                    )}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 text-success" />{" "}
                    {readOnly ? "Read-only work" : "All required fields filled"}
                  </p>
                )}
                <Button
                  type="submit"
                  disabled={!canSubmit}
                  className={cn("whitespace-normal", !compact && "w-full")}
                >
                  {submitting ? (
                    <Loader2 className="animate-spin" />
                  ) : edit ? (
                    <Save />
                  ) : draft.when !== "manual" ? (
                    <Clock />
                  ) : draft.then === "waits-for-messages" ? (
                    <Bot />
                  ) : draft.then === "waits-for-me" ? (
                    <Terminal />
                  ) : draft.then === "until-merged" ? (
                    <GitMerge />
                  ) : draft.withRepo ? (
                    <GitPullRequest />
                  ) : (
                    <Sparkles />
                  )}
                  {submitting ? (edit ? "Saving..." : "Creating...") : submitLabel}
                </Button>
                {edit && (
                  <ButtonLink href={detail!} variant="ghost" className="mt-2 w-full">
                    Cancel
                  </ButtonLink>
                )}
              </div>
            </aside>
          </fieldset>
        </form>
      </div>
    </div>
  );
}

function PrPlanDetails({
  compact,
  autoMerge,
  children,
}: {
  compact: boolean;
  autoMerge: boolean;
  children: ReactNode;
}) {
  return compact ? (
    <details className="text-xs text-text-muted">
      <summary className="cursor-pointer hover:text-text">
        What happens to the PR <span className="ml-1">· Auto-merge {autoMerge ? "on" : "off"}</span>
      </summary>
      <div className="pt-2">{children}</div>
    </details>
  ) : (
    <div>
      <div className="text-sm text-text-muted mb-1.5">What happens to the PR</div>
      {children}
    </div>
  );
}

/** Comma-separated list ⇄ string[] for the filter fields. */
function listValue(v: unknown): string {
  return Array.isArray(v) ? (v as string[]).join(", ") : "";
}
function parseList(text: string): string[] {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The event-trigger config for a Local automation, in the shape the
 * `/api/local/blueprints/:id/triggers` route stores — the same fields the
 * editor in `local/automations-section.tsx` offers, with the identity
 * prefilled from the signed-in account where the provider matches.
 */
function EventConfig({
  type,
  config,
  onChange,
}: {
  type: EventTriggerType;
  config: Record<string, unknown>;
  onChange: (config: Record<string, unknown>) => void;
}) {
  const events = Array.isArray(config.events) ? (config.events as string[]) : [];
  const toggleEvent = (v: string) => {
    const nextEvents = events.includes(v) ? events.filter((e) => e !== v) : [...events, v];
    const next: Record<string, unknown> = { ...config, events: nextEvents };
    // A GitHub filter whose kinds are all unchecked would linger unseen; drop it.
    if (type === "github") {
      const has = (kinds: readonly string[]) => nextEvents.some((e) => kinds.includes(e));
      if (!has(GITHUB_COMMENT_KINDS)) delete next.bodyMatches;
      if (!has(GITHUB_ACTOR_KINDS)) {
        delete next.postedBy;
        delete next.authorOnly;
      }
      if (!nextEvents.includes("pr_review_submitted")) delete next.reviewStates;
      if (!has(GITHUB_ALERT_KINDS)) delete next.severities;
    }
    onChange(next);
  };
  const kinds = EVENT_KINDS[type] ?? [];
  // "Only tickets from someone else" needs to know who you are, whatever the events.
  const othersOnly = type === "linear" && config.othersOnly === true;
  const personal = kinds.some((k) => k.personal && events.includes(k.value)) || othersOnly;
  const identityKey = IDENTITY_KEY[type] ?? "user";
  const identity = String(config[identityKey] ?? "");
  const postedBy = String(config.postedBy ?? "people");
  const listField = (key: string, label: string, placeholder: string) => (
    <div key={key}>
      <label className="block text-xs text-text-muted mb-1">
        {label} <span className="text-text-muted/60">(optional)</span>
      </label>
      <input
        type="text"
        value={listValue(config[key])}
        onChange={(e) => onChange({ ...config, [key]: parseList(e.target.value) })}
        placeholder={placeholder}
        className={INPUT_INNER}
        data-testid={`${type}-${key}`}
      />
    </div>
  );
  /** One kind's checkbox: `<type>-kind-<value>` test ids. */
  const kindBox = (k: EventKind) => (
    <label key={k.value} className="flex items-center gap-1.5 text-xs text-text-muted">
      <input
        type="checkbox"
        checked={events.includes(k.value)}
        onChange={() => toggleEvent(k.value)}
        data-testid={`${type}-kind-${k.value}`}
      />
      {k.label}
    </label>
  );
  // A long checklist (GitHub's) is shown under its groups' headings.
  const groups = [...new Set(kinds.map((k) => k.group).filter((g): g is string => !!g))];
  const kindsRow =
    groups.length > 1 ? (
      <div className="space-y-2">
        {groups.map((group) => (
          <div key={group}>
            <p className="text-[11px] font-medium text-text-muted/70 mb-1">{group}</p>
            <div className="flex flex-wrap gap-x-4 gap-y-1.5">
              {kinds.filter((k) => k.group === group).map(kindBox)}
            </div>
          </div>
        ))}
      </div>
    ) : (
      <div className="flex flex-wrap gap-x-4 gap-y-1.5">{kinds.map(kindBox)}</div>
    );
  // GitHub: which of its who / what filters the checked kinds take.
  const ghActor = type === "github" && events.some((e) => GITHUB_ACTOR_KINDS.includes(e));
  const ghComment = type === "github" && events.some((e) => GITHUB_COMMENT_KINDS.includes(e));
  const ghReview = type === "github" && events.includes("pr_review_submitted");
  const ghAlert = type === "github" && events.some((e) => GITHUB_ALERT_KINDS.includes(e));
  const ghReviewStates = Array.isArray(config.reviewStates)
    ? (config.reviewStates as string[])
    : [];
  const setFlag = (key: string, on: boolean) => {
    const next: Record<string, unknown> = { ...config };
    if (on) next[key] = true;
    else delete next[key];
    onChange(next);
  };
  /** A self-secret trigger's URL and secret are made when the work is saved. */
  const mintedNote = (
    <>
      The id and the secret are made when you save: they appear once right after, and the URL stays
      on the work&apos;s page.
    </>
  );

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const urgency = config.urgency === "high" || config.urgency === "low" ? config.urgency : "any";

  return (
    <div className="mt-3 pt-3 border-t border-border space-y-3">
      {type === "pagerduty" ? (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {PAGERDUTY_KINDS.map((k) => (
              <label key={k.value} className="flex items-center gap-1.5 text-xs text-text-muted">
                <input
                  type="checkbox"
                  checked={events.includes(k.value)}
                  onChange={() => toggleEvent(k.value)}
                  data-testid={`pagerduty-kind-${k.value}`}
                />
                {k.label}
              </label>
            ))}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {listField("services", "Services", "Checkout API, PROD1")}
            <div>
              <label className="block text-xs text-text-muted mb-1">Urgency</label>
              <Segmented
                aria-label="Urgency"
                value={urgency as "any" | "high" | "low"}
                onChange={(v) => {
                  const next: Record<string, unknown> = { ...config };
                  if (v === "any") delete next.urgency;
                  else next.urgency = v;
                  onChange(next);
                }}
                options={[
                  { value: "any", label: "Any" },
                  { value: "high", label: "High" },
                  { value: "low", label: "Low" },
                ]}
              />
            </div>
          </div>
          <p className="text-[11px] text-text-muted/80 leading-snug flex items-start gap-1.5">
            <span>
              PagerDuty → Integrations → Generic Webhooks (v3) → URL{" "}
              <code className="font-mono break-all">{origin}/api/webhooks/pagerduty</code>; the
              signing secret goes in the deployment&apos;s{" "}
              <code className="font-mono">PAGERDUTY_WEBHOOK_SECRET</code>.
            </span>
            <CopyButton value={`${origin}/api/webhooks/pagerduty`} label="Webhook URL" />
          </p>
        </>
      ) : type === "sentry" ? (
        <>
          {kindsRow}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {listField("projects", "Only these projects", "backend, web")}
            {listField("environments", "Only these environments", "production, staging")}
            {listField("levels", "Only these levels", "fatal, error, warning")}
          </div>
          <p className="text-[11px] text-text-muted/80 leading-snug flex items-start gap-1.5">
            <span>
              Sentry → Settings → Developer Settings → Internal Integrations → Webhook URL{" "}
              <code className="font-mono break-all">{origin}/api/webhooks/sentry</code>; enable the
              issue, alert rule and metric alert webhooks;{" "}
              <code className="font-mono">SENTRY_WEBHOOK_SECRET</code> = the integration&apos;s
              Client Secret.
            </span>
            <CopyButton value={`${origin}/api/webhooks/sentry`} label="Webhook URL" />
          </p>
        </>
      ) : type === "alertmanager" ? (
        <>
          {kindsRow}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {listField("alertnames", "Only these alerts", "HighErrorRate, PodCrashLooping")}
            {listField("severities", "Only these severities", "critical, warning")}
            {listField("receivers", "Only these receivers", "optio")}
          </div>
          <div className="rounded-md border border-border bg-bg px-3 py-2 text-[11px] text-text-muted/80 leading-snug">
            Point an Alertmanager <code className="font-mono">webhook_config</code> (or a Grafana
            Webhook contact point) at{" "}
            <code className="font-mono break-all">{origin}/api/hooks/alertmanager/&lt;id&gt;</code>{" "}
            with <code className="font-mono">Authorization: Bearer &lt;secret&gt;</code> — or basic
            auth with any user and the secret as the password. {mintedNote}
          </div>
        </>
      ) : type === "datadog" ? (
        <>
          {kindsRow}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {listField("priorities", "Only these priorities", "P1, P2")}
            {listField("tags", "Only with a tag", "service:checkout, env:prod")}
            {listField("monitors", "Only these monitors", "12345, Checkout latency")}
          </div>
          <div className="rounded-md border border-border bg-bg px-3 py-2 text-[11px] text-text-muted/80 leading-snug space-y-1.5">
            <p>
              Datadog → Integrations → Webhooks: URL{" "}
              <code className="font-mono break-all">{origin}/api/hooks/datadog/&lt;id&gt;</code>, a
              custom header <code className="font-mono">{SECRET_HEADER}: &lt;secret&gt;</code>, and
              this payload template so the transition, priority and tags reach the trigger; then{" "}
              <code className="font-mono">@webhook-&lt;name&gt;</code> in the monitor&apos;s
              message. {mintedNote}
            </p>
            <div className="flex items-start gap-1.5">
              <code
                className="flex-1 min-w-0 font-mono text-[10px] bg-bg-card border border-border rounded px-2 py-1 break-all"
                data-testid="datadog-payload-template"
              >
                {DATADOG_PAYLOAD_TEMPLATE}
              </code>
              <CopyButton value={DATADOG_PAYLOAD_TEMPLATE} label="Payload template" />
            </div>
          </div>
        </>
      ) : type === "jenkins" ? (
        <>
          {kindsRow}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {listField("jobs", "Only these jobs", "platform/api/*, nightly")}
            {listField("branches", "Only these branches", "main, release/*")}
          </div>
          <div className="rounded-md border border-border bg-bg px-3 py-2 text-[11px] text-text-muted/80 leading-snug">
            Point the Jenkins Notification plugin (JSON, Job Completed) at{" "}
            <code className="font-mono break-all">{origin}/api/hooks/jenkins/&lt;id&gt;</code>, or
            post the build from the Jenkinsfile&apos;s <code className="font-mono">post</code> step
            (docs/jenkins.md), with{" "}
            <code className="font-mono">{SECRET_HEADER}: &lt;secret&gt;</code> kept in a Jenkins
            credential. {mintedNote}
          </div>
        </>
      ) : type === "pylon" ? (
        <>
          <div>
            <label className="block text-xs text-text-muted mb-1">
              Event kinds <span className="text-text-muted/60">(optional)</span>
            </label>
            <input
              type="text"
              value={listValue(config.events)}
              onChange={(e) => onChange({ ...config, events: parseList(e.target.value) })}
              placeholder="issue.created, issue.updated"
              className={cn(INPUT_INNER, "font-mono")}
              data-testid="pylon-events"
            />
            <p className="text-[11px] text-text-muted/60 mt-1">
              Whatever your Pylon trigger sends as its event, e.g. issue.created — leave empty for
              any.
            </p>
          </div>
          <div className="rounded-md border border-border bg-bg px-3 py-2 text-[11px] text-text-muted/80 leading-snug">
            In Pylon → Settings → Triggers, add a webhook to{" "}
            <code className="font-mono break-all">{origin}/api/hooks/pylon/&lt;id&gt;</code> with
            the header <code className="font-mono">{SECRET_HEADER}</code>. {mintedNote}
          </div>
        </>
      ) : type === "slack" ? (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-text-muted mb-1">Channel id</label>
              <input
                type="text"
                value={String(config.channelId ?? "")}
                onChange={(e) => onChange({ ...config, channelId: e.target.value.trim() })}
                placeholder="C0123ABCD"
                aria-invalid={!SLACK_CHANNEL_ID.test(String(config.channelId ?? ""))}
                className={cn(INPUT_INNER, "font-mono")}
              />
              <p className="text-[11px] text-text-muted/60 mt-1">
                From the channel's details in Slack — the id, not the name.
              </p>
            </div>
            <div>
              <label className="block text-xs text-text-muted mb-1">
                Keyword <span className="text-text-muted/60">(optional)</span>
              </label>
              <input
                type="text"
                value={String(config.keyword ?? "")}
                onChange={(e) => onChange({ ...config, keyword: e.target.value })}
                placeholder="Only messages containing this"
                className={INPUT_INNER}
              />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-text-muted mb-1">Posted by</label>
              <select
                value={postedBy}
                onChange={(e) => {
                  const next: Record<string, unknown> = { ...config, postedBy: e.target.value };
                  // People only: a bot to match would be left over, unseen.
                  if (e.target.value === "people") delete next.bot;
                  onChange(next);
                }}
                className={INPUT_INNER}
              >
                <option value="people">People</option>
                <option value="bots">Bots (apps, integrations, alerts)</option>
                <option value="anyone">Anyone</option>
              </select>
              <p className="text-[11px] text-text-muted/60 mt-1">
                {postedBy === "people"
                  ? "Bots' posts don't start it."
                  : "Posts by Optio's own Slack app never do."}
              </p>
            </div>
            {postedBy !== "people" && (
              <div>
                <label className="block text-xs text-text-muted mb-1">
                  Bot <span className="text-text-muted/60">(optional)</span>
                </label>
                <input
                  type="text"
                  value={String(config.bot ?? "")}
                  onChange={(e) => onChange({ ...config, bot: e.target.value })}
                  placeholder="Any bot"
                  className={INPUT_INNER}
                />
                <p className="text-[11px] text-text-muted/60 mt-1">
                  The name on its posts, or its bot id (B0123…) or app id (A0123…).
                </p>
              </div>
            )}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            <label className="flex items-center gap-1.5 text-xs text-text-muted">
              <input
                type="checkbox"
                checked={!!config.mentionOnly}
                onChange={(e) => onChange({ ...config, mentionOnly: e.target.checked })}
              />
              Only when the app is @-mentioned
            </label>
            <label className="flex items-center gap-1.5 text-xs text-text-muted">
              <input
                type="checkbox"
                checked={!!config.includeThreads}
                onChange={(e) => onChange({ ...config, includeThreads: e.target.checked })}
              />
              Include thread replies
            </label>
          </div>
        </>
      ) : (
        <>
          {kindsRow}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {personal && (
              <div>
                <label className="block text-xs text-text-muted mb-1">
                  {IDENTITY_FIELD[type]?.label ?? "Your name or id"}
                </label>
                <input
                  type="text"
                  value={identity}
                  onChange={(e) =>
                    onChange({ ...config, [identityKey]: e.target.value.replace(/^@/, "") })
                  }
                  placeholder={IDENTITY_FIELD[type]?.placeholder ?? ""}
                  aria-invalid={!identity.trim()}
                  className={INPUT_INNER}
                  data-testid={`${type}-${identityKey}`}
                />
                <p className="text-[11px] text-text-muted/60 mt-1">
                  Whose review requests, assignments, and mentions count as “about you”.
                </p>
              </div>
            )}
            {type === "github" && listField("repos", "Only these repos", "owner/name, owner/other")}
            {type === "gitlab" &&
              listField("projects", "Only these projects", "group/project, group/other")}
            {type === "linear" && listField("teams", "Only these teams", "ENG, OPS")}
            {type === "jira" && listField("projects", "Only these projects", "ENG, OPS")}
            {(type === "github" || type === "gitlab") &&
              listField("branches", "Only these branches", "main, release/*")}
            {type === "github" && listField("workflows", "Only these workflows", "CI, Deploy")}
            {listField("labels", "Only with a label", "bug, triage")}
            {type === "jira" && listField("issueTypes", "Only these issue types", "Bug, Task")}
            {type === "jira" && listField("statuses", "Into these statuses", "In Progress, Done")}
            {ghComment && (
              <div>
                <label className="block text-xs text-text-muted mb-1">
                  Comment starts with <span className="text-text-muted/60">(optional)</span>
                </label>
                <input
                  type="text"
                  value={String(config.bodyMatches ?? "")}
                  onChange={(e) => {
                    const next: Record<string, unknown> = { ...config };
                    if (e.target.value) next.bodyMatches = e.target.value;
                    else delete next.bodyMatches;
                    onChange(next);
                  }}
                  placeholder="/optio retry"
                  className={cn(INPUT_INNER, "font-mono")}
                  data-testid="github-bodyMatches"
                />
                <p className="text-[11px] text-text-muted/60 mt-1">
                  A slash command, say. Written <code className="font-mono">/pattern/i</code> (flags
                  i, m, s, u), a regex matched anywhere in the comment; nested repetition like{" "}
                  <code className="font-mono">(a+)+</code> is refused.
                </p>
              </div>
            )}
            {ghActor && (
              <div>
                <label className="block text-xs text-text-muted mb-1">Written by</label>
                <select
                  value={String(config.postedBy ?? "people")}
                  onChange={(e) => {
                    const next: Record<string, unknown> = { ...config };
                    if (e.target.value === "people") delete next.postedBy;
                    else next.postedBy = e.target.value;
                    onChange(next);
                  }}
                  className={INPUT_INNER}
                  data-testid="github-postedBy"
                >
                  <option value="people">People</option>
                  <option value="bots">Bots (GitHub Apps, [bot] accounts)</option>
                  <option value="anyone">Anyone</option>
                </select>
                <p className="text-[11px] text-text-muted/60 mt-1">
                  {String(config.postedBy ?? "people") === "people"
                    ? "GitHub Apps and [bot] accounts don't start it. An agent working with a personal token is a person to GitHub: name its account below."
                    : "Accounts named below, and the username above, never start it."}
                </p>
              </div>
            )}
            {type === "github" &&
              listField("ignoreLogins", "Never from these users", "optio-bot, dependabot[bot]")}
            {ghAlert && listField("severities", "Only these severities", "critical, high")}
          </div>
          {ghReview && (
            <div>
              <p className="text-xs text-text-muted mb-1">
                Only reviews that <span className="text-text-muted/60">(any = all)</span>
              </p>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                {GITHUB_REVIEW_STATES.map((state) => (
                  <label key={state} className="flex items-center gap-1.5 text-xs text-text-muted">
                    <input
                      type="checkbox"
                      checked={ghReviewStates.includes(state)}
                      onChange={() => {
                        const next = ghReviewStates.includes(state)
                          ? ghReviewStates.filter((x) => x !== state)
                          : [...ghReviewStates, state];
                        const cfg: Record<string, unknown> = { ...config };
                        if (next.length) cfg.reviewStates = next;
                        else delete cfg.reviewStates;
                        onChange(cfg);
                      }}
                      data-testid={`github-reviewState-${state}`}
                    />
                    {state === "approved"
                      ? "Approve"
                      : state === "changes_requested"
                        ? "Request changes"
                        : "Comment"}
                  </label>
                ))}
              </div>
            </div>
          )}
          {ghActor && (
            <div>
              <label className="flex items-center gap-1.5 text-xs text-text-muted">
                <input
                  type="checkbox"
                  checked={config.authorOnly === true}
                  onChange={(e) => setFlag("authorOnly", e.target.checked)}
                  data-testid="github-authorOnly"
                />
                Only when the author replies
              </label>
              <p className="text-[11px] text-text-muted/60 mt-1 ml-5">
                Fires only when whoever opened the issue, PR or discussion is the one commenting or
                editing — the reporter answering a question, not a bystander.
              </p>
            </div>
          )}
          {type === "github" && (
            <p className="text-[11px] text-text-muted/80 leading-snug flex items-start gap-1.5">
              <span>
                GitHub → repo (or org) → Settings → Webhooks → URL{" "}
                <code className="font-mono break-all">{origin}/api/webhooks/github</code>, secret =
                the deployment&apos;s <code className="font-mono">GITHUB_WEBHOOK_SECRET</code>;
                subscribe to the events the kinds above need (pull requests, issues, issue comments,
                reviews, pushes, branch / tag creation and deletion, releases, workflow runs, check
                suites, deployment statuses, repository dispatches, discussions, and the Dependabot
                / code scanning / secret scanning alerts).
              </span>
              <CopyButton value={`${origin}/api/webhooks/github`} label="Webhook URL" />
            </p>
          )}
          {type === "gitlab" && (
            <p className="text-[11px] text-text-muted/80 leading-snug flex items-start gap-1.5">
              <span>
                GitLab → project (or group) → Settings → Webhooks → URL{" "}
                <code className="font-mono break-all">{origin}/api/webhooks/gitlab</code>, secret
                token = the deployment&apos;s{" "}
                <code className="font-mono">GITLAB_WEBHOOK_SECRET</code>; enable push, merge
                request, issue, comment, pipeline and release events.
              </span>
              <CopyButton value={`${origin}/api/webhooks/gitlab`} label="Webhook URL" />
            </p>
          )}
          {type === "jira" && (
            <p className="text-[11px] text-text-muted/80 leading-snug flex items-start gap-1.5">
              <span>
                Jira → Settings → System → WebHooks → URL{" "}
                <code className="font-mono break-all">{origin}/api/webhooks/jira</code> with a
                secret; set <code className="font-mono">JIRA_WEBHOOK_SECRET</code> on the server to
                it. Events: issue created / updated, comment created.
              </span>
              <CopyButton value={`${origin}/api/webhooks/jira`} label="Webhook URL" />
            </p>
          )}
          {type === "linear" && (
            <div>
              <label className="flex items-center gap-1.5 text-xs text-text-muted">
                <input
                  type="checkbox"
                  checked={othersOnly}
                  onChange={(e) => {
                    const next: Record<string, unknown> = { ...config };
                    if (e.target.checked) next.othersOnly = true;
                    else delete next.othersOnly;
                    onChange(next);
                  }}
                />
                Only tickets from someone else
              </label>
              <p className="text-[11px] text-text-muted/60 mt-1 ml-5">
                Skips tickets you created and changes you made yourself, like assigning a ticket to
                yourself.
              </p>
            </div>
          )}
        </>
      )}
      <p className="text-[11px] text-text-muted/80">
        Each firing starts one run — in a pod or on your machine, whichever you pick below — with
        the event's fields available as {"{{param}}"}s.
      </p>
    </div>
  );
}

const BRANCH_LIMIT = 30;

export function BranchPicker({
  id,
  repoId,
  value,
  onChange,
}: {
  id?: string;
  repoId: string | null;
  value: string;
  onChange: (name: string) => void;
}) {
  const [branches, setBranches] = useState<
    Awaited<ReturnType<typeof api.listRepoBranches>>["branches"]
  >([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // Drop answers to a search the user has already typed past (or another repo's).
  const requestId = useRef(0);

  useEffect(() => {
    requestId.current++;
    setBranches([]);
    setError("");
    setLoading(false);
  }, [repoId]);

  const search = useCallback(
    async (q: string) => {
      const current = ++requestId.current;
      if (!repoId) return;
      setLoading(true);
      try {
        const res = await api.listRepoBranches(repoId, {
          q: q.trim() || undefined,
          limit: BRANCH_LIMIT,
        });
        if (current !== requestId.current) return;
        setBranches(res.branches);
        setError(res.error ?? "");
      } catch (err) {
        if (current !== requestId.current) return;
        setBranches([]);
        setError(err instanceof Error ? err.message : "Could not list branches");
      } finally {
        if (current === requestId.current) setLoading(false);
      }
    },
    [repoId],
  );

  return (
    <Combobox
      freeText
      mono
      id={id}
      label="Branch"
      value={value}
      placeholder="Branch name"
      icon={<GitBranchIcon />}
      options={branches.map((b) => ({
        id: b.name,
        label: b.name,
        badge: b.default ? "default" : b.protected ? "protected" : undefined,
      }))}
      onSearch={search}
      onPick={(o) => onChange(o.id)}
      onCommit={onChange}
      loading={loading}
      error={error}
      emptyMessage={(q) => {
        const typed = q.trim();
        if (!typed) return repoId ? "No branches" : "Type a branch name";
        return repoId
          ? `No branch matches “${typed}” — press Enter to use it as typed`
          : `“${typed}” will be used as typed`;
      }}
    />
  );
}

function prNoun(platform?: string | null): string {
  if (platform === "gitlab") return "merge request";
  return platform ? "pull request" : "PR / merge request";
}
