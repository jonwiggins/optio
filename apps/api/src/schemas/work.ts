import { WorkOriginSchema } from "./work-origin.js";
import { z } from "zod";
import {
  REMOTE_WORKSPACE_PROVIDERS,
  TRIGGER_TYPES,
  WORK_SOURCES,
  WORK_STATUSES,
  WORK_THENS,
  WORK_VIEWS,
  type TriggerType,
  type WorkCreated,
  type WorkEnvironmentOptions,
  type WorkSpec,
} from "@optio/shared";
import { AgentTypeSchema } from "./task.js";
import { WorkflowTriggerSchema } from "./workflow.js";
import { ManagedBySchema } from "./config.js";

/** One entry of the Work list — see `WorkRow` in @optio/shared. */
const WorkRowSchema = z
  .object({
    key: z.string().describe("Unique across kinds: `task-<id>`, `terminal-<id>`, …"),
    source: z.enum(WORK_SOURCES),
    id: z.string().describe("Id of the underlying row"),
    href: z.string().describe("Web route the row opens"),
    name: z.string(),
    when: z.string().describe('What starts it ("now", "on a trigger", "messages", …)'),
    where: z.object({
      target: z.enum(["pod", "machine"]),
      detail: z.string().nullable(),
      hostId: z.string().nullable().optional().describe("On a machine: the local host it runs on"),
      hostName: z
        .string()
        .nullable()
        .optional()
        .describe("On a machine: its name, when it is one of the caller's machines"),
      dir: z.string().nullable().optional().describe("On a machine: the directory it runs in"),
    }),
    who: z.string().describe('Agent runtime id, or "terminal"'),
    origin: WorkOriginSchema.nullable().optional(),
    then: z.enum(WORK_THENS),
    status: z.enum(WORK_STATUSES),
    statusLabel: z.string(),
    note: z.string().nullable(),
    prUrl: z.string().nullable(),
    links: z
      .array(
        z.object({
          url: z.string(),
          kind: z.enum(["pr", "issue", "ref"]),
          provider: z.enum(["github", "gitlab", "linear", "jira"]),
          label: z.string(),
        }),
      )
      .optional(),
    prState: z.string().nullable().optional().describe("open | merged | closed, when known"),
    triggers: z
      .array(z.object({ type: z.string(), source: z.string().nullable().optional() }))
      .optional()
      .describe("What starts it (a definition) or started it (a run), one per type"),
    lastActivity: z.string().nullable().describe("ISO-8601"),
    orderAt: z
      .string()
      .nullable()
      .optional()
      .describe("What the list orders the row by when it isn't lastActivity (ISO-8601)"),
    recurring: z.boolean().describe("A definition that spawns runs"),
    editHref: z.string().nullable(),
    spawned: z.boolean().describe("A run spawned from a definition"),
    startedBy: z
      .object({
        name: z.string(),
        href: z.string(),
        role: z.string().nullable(),
        changedUntil: z
          .string()
          .optional()
          .describe(
            "Set when an agent only changed a person's work: until then (ISO-8601) its team's limits hold for it, unless a person saves it",
          ),
      })
      .optional()
      .describe("The conversation, agent or run whose agent started this (agent teams)"),
    ownerUserId: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Null = the organization's; set = one person's private work (visible to them and, read-only, to admins)",
      ),
    ownerName: z
      .string()
      .nullable()
      .optional()
      .describe("The owner's display name, for private work in an admin's list"),
    managedBy: ManagedBySchema.nullable().optional(),
  })
  .describe("A piece of work projected onto When / Where / Who / Then + a status");

export const WorkListQuerySchema = z.object({
  view: z
    .enum(WORK_VIEWS)
    .optional()
    .describe("Filter to one view of the Work list (default: all)"),
});

export const WorkListResponseSchema = z
  .object({ rows: z.array(WorkRowSchema) })
  .describe("Every piece of work the caller can see, needs-you first");

export const WorkDetailResponseSchema = z
  .object({
    source: WorkRowSchema.shape.source,
    row: WorkRowSchema,
    work: z
      .record(z.unknown())
      .describe(
        "The stored row: a work_definitions row (with `kind`) for scheduled Tasks, Jobs, and " +
          "Local automations; the task, terminal, session, or agent row otherwise",
      ),
  })
  .describe("A piece of work resolved by id across every kind");

// ── Writing work ────────────────────────────────────────────────────────────

const branch = z.string().regex(/^[a-zA-Z0-9._/-]+$/, "Invalid branch name");

const IdOverridesSchema = z
  .object({
    add: z.array(z.string().uuid()).max(200).optional(),
    remove: z.array(z.string().uuid()).max(200).optional(),
  })
  .describe("Ids added to the default set, and ids taken out of it");

/** What a piece of pod work changes about its agent environment — `WorkSettings`. */
const WorkSettingsSchema = z
  .object({
    motePost: z
      .array(
        z
          .object({ id: z.string().regex(/^[a-f0-9]{64}$/), access: z.enum(["read", "post"]) })
          .strict(),
      )
      .max(32)
      .optional(),
    controllerAccess: z
      .enum(["off", "read", "manage"])
      .optional()
      .describe(
        "Optio controller MCP: off (default), read work/results, or manage work/schedules and message agents",
      ),
    connections: IdOverridesSchema.optional().describe(
      "Connections beyond the ones the repo's assignments give, or left out",
    ),
    mcpServers: IdOverridesSchema.optional().describe(
      "MCP servers beyond the workspace's and the repo's, or left out",
    ),
    skills: IdOverridesSchema.optional().describe(
      "Custom and marketplace skills beyond the workspace's and the repo's, or left out",
    ),
    setupCommands: z
      .string()
      .max(20_000)
      .nullable()
      .optional()
      .describe("Shell commands run in the work's directory before the agent starts"),
    review: z
      .object({
        enabled: z.boolean(),
        trigger: z.enum(["on_pr", "on_ci_pass"]).optional(),
        depth: z
          .enum(["thorough", "light"])
          .optional()
          .describe("How deep the review goes; a repo that reviews thoroughly stays thorough"),
      })
      .nullable()
      .optional()
      .describe("Repo work: a review even when the repo has none (work can't turn the repo's off)"),
    cautiousMode: z
      .boolean()
      .nullable()
      .optional()
      .describe("Repo work: draft PRs a person merges (true only; work can't turn the repo's off)"),
    maxAutoResumes: z
      .number()
      .int()
      .min(0)
      .max(100)
      .nullable()
      .optional()
      .describe("Repo work: resume the agent at most this many times (at most the repo's cap)"),
  })
  .describe("Changes to the repo's / workspace's agent environment; unset = the default");

type TriggeredWhenType = Exclude<TriggerType, "manual">;

/** Every trigger type a When can be, other than "now". */
const TRIGGERED_WHEN_TYPES = TRIGGER_TYPES.filter(
  (t): t is TriggeredWhenType => t !== "manual",
) as [TriggeredWhenType, ...TriggeredWhenType[]];

/** Work described by its five attributes — mirrors `WorkSpec` in @optio/shared. */
/** Which remote workspace work starts in (`where.remoteWorkspace`; RemoteWorkspaceLaunch). */
const remoteWorkspaceLaunch = z.object({
  connectionId: z.string().uuid().nullable().optional(),
  workspaceId: z.string().min(1).max(200).nullable().optional(),
  templateVersionId: z.string().min(1).max(200).nullable().optional(),
  templateId: z.string().min(1).max(200).nullable().optional(),
  parameters: z.record(z.string().max(4000)).nullable().optional(),
  name: z.string().min(1).max(48).nullable().optional(),
  checkoutDir: z.string().min(1).max(1000).nullable().optional(),
});

export const WorkSpecSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().max(2000).nullable().optional(),
    when: z
      .discriminatedUnion("type", [
        z.object({ type: z.literal("manual") }),
        z.object({
          type: z.enum(TRIGGERED_WHEN_TYPES),
          config: z.record(z.unknown()),
        }),
      ])
      .describe("What starts it: `manual` (now / on demand) or a trigger and its config"),
    where: z
      .object({
        runTarget: z.enum(["cluster", "local"]),
        repoUrl: z.string().url().nullable().optional(),
        repoBranch: branch.nullable().optional(),
        localHostId: z.string().uuid().nullable().optional(),
        localDir: z.string().min(1).max(1000).nullable().optional(),
        remoteWorkspace: remoteWorkspaceLaunch
          .extend({ provider: z.enum(REMOTE_WORKSPACE_PROVIDERS).nullable().optional() })
          .nullable()
          .optional()
          .describe(
            "In a remote workspace (runTarget local; docs/remote-workspaces.md): an existing " +
              "workspace of yours, or a new one from a template, at a provider (Coder, GitHub " +
              "Codespaces, Daytona, E2B; unset = the connection's). Optio fills localHostId " +
              "(and localDir, the workspace's checkout) and starts the workspace; the run waits " +
              "for it to pair.",
          ),
        coder: remoteWorkspaceLaunch
          .nullable()
          .optional()
          .describe("Deprecated: `remoteWorkspace` with provider coder."),
      })
      .describe(
        "An Optio pod, one of your machines or a remote workspace, and the repo it works in, if any",
      ),
    who: z
      .object({
        runtime: AgentTypeSchema.nullable().describe("Agent runtime; null = a plain terminal"),
        agentOptions: z
          .record(z.union([z.string(), z.boolean()]))
          .nullable()
          .optional(),
        model: z.string().max(200).nullable().optional(),
      })
      .describe("The agent and its parameters"),
    what: z
      .object({
        prompt: z.string().max(100_000),
        runTitle: z.string().max(200).nullable().optional(),
      })
      .describe("The prompt (a terminal's command) and what each run is called"),
    then: z
      .enum(WORK_THENS)
      .describe(
        "waits-for-me: interactive session with saved conversation; exits: finite assignment; until-merged: follow a repo PR through merge; waits-for-messages: explicitly requested long-lived named persistent agent. Scheduling is When, not persistence.",
      ),
    mergeWhenReady: z
      .boolean()
      .optional()
      .describe(
        "until-merged: merge the PR by itself once checks pass (default true; with the " +
          "deployment's merge confirmation on, default false and true needs `autoMergeConfirmed`)",
      ),
    autoMergeConfirmed: z
      .boolean()
      .optional()
      .describe("The person ticked the checkbox AND accepted the confirmation dialog"),
    maxRetries: z.number().int().min(0).max(10).optional(),
    priority: z.number().int().min(1).max(1000).optional(),
    dependsOn: z.array(z.string().uuid()).optional(),
    agent: z
      .object({
        slug: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and hyphens only")
          .optional(),
        systemPrompt: z.string().nullable().optional(),
        agentsMd: z.string().nullable().optional(),
        podLifecycle: z.enum(["always-on", "sticky", "on-demand"]).optional(),
      })
      .optional()
      .describe(
        "Only for then=waits-for-messages: a persistent agent's identity and pod. Omit for ordinary interactive sessions.",
      ),
    owner: z
      .enum(["workspace", "me"])
      .optional()
      .describe("The organization's, or yours (runs with your credentials)"),
    podSecrets: z
      .array(z.string().min(1).max(200))
      .max(100)
      .nullable()
      .optional()
      .describe("Pod work: the secrets its pod gets, by name"),
    settings: WorkSettingsSchema.nullable().optional(),
  })
  .describe("Work described by When / Where / Who / What / Then");

export const WorkEnvironmentQuerySchema = z
  .object({
    repoUrl: z.string().optional().describe("The repo the work runs in; unset = no repo"),
    agentType: z.string().optional().describe("The agent runtime (default claude-code)"),
    owner: z
      .enum(["workspace", "me"])
      .optional()
      .describe("Whose the work is: personal connections only reach their owner's work"),
  })
  .describe("The work the environment is for");

const WorkEnvironmentItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  detail: z.string().nullable().optional(),
  scope: z.string().describe('Where it comes from: "global", "repo", "assigned", …'),
  default: z.boolean().describe("On without any override"),
  private: z.boolean().optional().describe("The work owner's own private item"),
  ownerName: z.string().nullable().optional(),
});

export const WorkEnvironmentEntrySchema = WorkEnvironmentItemSchema.extend({
  kind: z
    .enum(["connection", "mcpServer", "secret"])
    .describe("Which setting a toggle changes: connections, mcpServers, or podSecrets"),
  icon: z.string().nullable().optional().describe("The provider's icon key"),
  parts: z
    .array(z.enum(["credentials", "tools", "env", "note"]))
    .describe("What it gives the agent"),
  providerSlug: z.string().nullable().optional(),
  providerName: z.string().nullable().optional(),
  status: z.enum(["healthy", "error", "unknown"]).optional(),
  enabled: z.boolean(),
  ownerUserId: z.string().nullable().optional(),
  managedBy: ManagedBySchema.nullable().optional(),
});

export const WorkEnvironmentResponseSchema = z
  .object({
    connections: z.array(WorkEnvironmentItemSchema),
    mcpServers: z.array(WorkEnvironmentItemSchema),
    skills: z.array(WorkEnvironmentItemSchema),
    catalog: z
      .array(WorkEnvironmentEntrySchema)
      .describe("Every connection, secret, and MCP server the work could be connected to"),
    repo: z
      .object({
        setupCommands: z.string().nullable(),
        reviewEnabled: z.boolean(),
        reviewTrigger: z.string().nullable(),
        cautiousMode: z.boolean(),
        maxAutoResumes: z.number().nullable(),
      })
      .nullable()
      .describe("The repo's own values the overrides start from"),
  })
  .describe("What a piece of pod work's agent could get, with the defaults marked");

export const WorkCreatedSchema = z
  .object({
    kind: WorkRowSchema.shape.source,
    id: z.string(),
    href: z.string().describe("The page about it"),
    run: z
      .object({ id: z.string(), href: z.string() })
      .optional()
      .describe("A Job started now: its first run"),
    trigger: z
      .object({
        id: z.string(),
        secret: z
          .string()
          .optional()
          .describe(
            "A Pylon / Alertmanager / Datadog / Jenkins trigger's shared secret, returned this once; later reads say `hasSecret`",
          ),
      })
      .optional()
      .describe("The trigger it was given, when the When is one"),
  })
  .describe("What was made");

export const WorkTriggersResponseSchema = z
  .object({ triggers: z.array(WorkflowTriggerSchema) })
  .describe("The triggers that start a piece of work");

export const WorkTriggerResponseSchema = z
  .object({ trigger: WorkflowTriggerSchema })
  .describe("One trigger");

export const WorkRunsResponseSchema = z
  .object({ runs: z.array(WorkRowSchema) })
  .describe("What a definition has started, newest first, as Work list rows");

// What the schema accepts is a `WorkSpec`, and what the route answers is a
// `WorkCreated` — fail the build if the shared types and the schemas drift.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _spec: WorkSpec = {} as z.infer<typeof WorkSpecSchema>;
const _created: Same<z.infer<typeof WorkCreatedSchema>, WorkCreated> = true;
const _environment: WorkEnvironmentOptions = {} as z.infer<typeof WorkEnvironmentResponseSchema>;
void _spec;
void _created;
void _environment;
