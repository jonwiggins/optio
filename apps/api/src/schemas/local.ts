import { z } from "zod";
import { REMOTE_WORKSPACE_PROVIDERS } from "@optio/shared";

export const LocalHostDirSchema = z
  .object({
    path: z.string().describe("Absolute path on the host"),
    repoUrl: z.string().optional().describe("Detected git remote URL, when the dir is a repo"),
  })
  .describe("Allowlisted directory on a local host");

const AgentLimitWindowSchema = z.object({
  usedPercent: z.number(),
  windowMinutes: z.number().nullable(),
  resetsAt: z.string().nullable(),
});

export const LocalHostSchema = z
  .object({
    id: z.string(),
    userId: z.string().nullable(),
    workspaceId: z.string().nullable(),
    name: z.string(),
    hostname: z.string(),
    platform: z.string(),
    arch: z.string().nullable(),
    daemonVersion: z.string().nullable(),
    dirs: z.array(LocalHostDirSchema),
    agentLimits: z
      .object({
        codex: z
          .object({
            primary: AgentLimitWindowSchema.nullable(),
            secondary: AgentLimitWindowSchema.nullable(),
            planType: z.string().nullable(),
            observedAt: z.string(),
          })
          .optional(),
      })
      .nullable()
      .describe("Agent subscription limits the daemon read off the machine"),
    maxConcurrentAgents: z
      .number()
      .int()
      .describe(
        "Agent terminals the machine runs at once; automation spawns past it wait in pending/capacity",
      ),
    claudeCredentials: z
      .boolean()
      .optional()
      .describe(
        "The connected daemon can hand Optio a fresh Claude OAuth token from the machine's own Claude Code login (false while offline)",
      ),
    manageDirs: z
      .boolean()
      .optional()
      .describe(
        "The connected daemon adds / removes allowlisted directories when asked from Optio (false while offline)",
      ),
    modelProviders: z
      .boolean()
      .optional()
      .describe(
        "The connected daemon runs agents through a model provider such as Amazon Bedrock (false while offline)",
      ),
    refreshLimits: z
      .boolean()
      .optional()
      .describe("The connected daemon refreshes agent limits on request (false while offline)"),
    claimSessions: z
      .boolean()
      .optional()
      .describe(
        "The connected daemon can find a Claude Code or Codex session started outside Optio, to claim it (false while offline)",
      ),
    exportSessions: z
      .boolean()
      .optional()
      .describe(
        "The connected daemon can hand over a closed session, to move it to a pod (false while offline)",
      ),
    listSessions: z
      .boolean()
      .optional()
      .describe(
        "The connected daemon can list the Claude Code and Codex sessions on the machine (false while offline)",
      ),
    awsProfiles: z
      .array(z.string())
      .nullable()
      .optional()
      .describe("AWS profile names on the machine, as its daemon last reported them"),
    origin: z
      .enum(["machine", ...REMOTE_WORKSPACE_PROVIDERS])
      .optional()
      .describe(
        "A provider's id: a remote workspace Optio started for a piece of work " +
          "(docs/remote-workspaces.md); machine: one a person paired",
      ),
    remoteWorkspaceId: z
      .string()
      .nullable()
      .optional()
      .describe("A remote workspace's id at its provider"),
    remoteWorkspaceName: z
      .string()
      .nullable()
      .optional()
      .describe("A remote workspace's name at its provider"),
    remoteWorkspaceConnectionId: z
      .string()
      .uuid()
      .nullable()
      .optional()
      .describe(
        "The connection that started the workspace (POST /api/remote-workspaces/connections/:id/workspaces/:wsId/stop)",
      ),
    state: z.enum(["online", "offline"]),
    lastSeenAt: z.date().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .describe("A paired local machine running the Optio Local daemon");

export const LocalTerminalSpecSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("shell") }),
    z.object({ kind: z.literal("command"), command: z.string().min(1).max(4000) }),
    z.object({
      kind: z.literal("agent"),
      agent: z.enum(["claude-code", "codex", "cursor", "gemini", "opencode"]),
      prompt: z.string().max(100_000).optional(),
      mode: z
        .enum(["interactive", "headless"])
        .optional()
        .describe(
          "interactive (default): stay open for chat; headless: exit when the turn is done",
        ),
      resumeSessionId: z
        .string()
        .max(128)
        .optional()
        .describe("Resume this agent session (its own session id) instead of starting fresh"),
      model: z
        .string()
        .max(100)
        .optional()
        .describe("Model override passed to the agent CLI (--model / -m)"),
      effort: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,32}$/)
        .optional()
        .describe(
          "Reasoning effort passed to the agent CLI (Claude Code --effort, Codex model_reasoning_effort)",
        ),
      permissionMode: z
        .enum(["auto", "bypassPermissions", "default"])
        .optional()
        .describe(
          "Permission checks: bypassPermissions (the default — Claude Code --dangerously-skip-permissions, Codex --yolo), auto (Claude's classifier approves routine actions and blocks risky ones; Codex keeps its workspace-write sandbox), default (Claude Code asks first; Codex keeps the machine's own config)",
        ),
      baseBranch: z
        .string()
        .max(200)
        .optional()
        .describe(
          "Work on a new branch off this base and open a PR: the prompt is wrapped with the instructions",
        ),
      provider: z
        .object({
          kind: z.literal("bedrock"),
          providerId: z.string().uuid(),
          name: z.string().max(100),
          region: z.string().max(40),
          awsProfile: z.string().max(64).optional(),
        })
        .optional()
        .describe(
          "Reach the models through this model provider (Amazon Bedrock) with the machine's own AWS credentials. On create only `providerId` counts: the rest is filled in from the provider",
        ),
    }),
  ])
  .describe("What the daemon runs in the PTY");

export const LocalTranscriptEntrySchema = z
  .object({
    seq: z.number().int(),
    role: z
      .enum(["user", "assistant", "tool", "system"])
      .describe(
        "`user` is the person typing in the session; `system` is a turn the agent CLI or another agent put there (see `source`)",
      ),
    kind: z.enum(["text", "thinking", "tool_use", "tool_result"]),
    source: z
      .enum(["prompt", "task", "agent", "compact", "interrupt", "rewind", "other"])
      .nullable()
      .optional()
      .describe(
        "Where the entry came from when it isn't what it looks like: the session's launch prompt, a background task's report, another agent's message, a compaction summary, an interruption, a rollback",
      ),
    text: z.string(),
    detail: z.string().nullable().describe("tool_use: the full input as JSON (bounded)"),
    toolName: z.string().nullable(),
    toolUseId: z.string().nullable().describe("Pairs a tool_use with its tool_result"),
    isError: z.boolean(),
    at: z.string().nullable(),
  })
  .describe("One entry of an agent session's conversation, distilled from the agent's transcript");

export const LocalTerminalSchema = z
  .object({
    subagentCount: z.number().int().nonnegative().optional(),
    id: z.string(),
    hostId: z.string(),
    userId: z.string().nullable(),
    workspaceId: z.string().nullable(),
    title: z.string(),
    dir: z.string(),
    command: z.string().nullable(),
    spec: z.record(z.unknown()),
    state: z.enum(["pending", "launching", "running", "exited", "error"]),
    pendingReason: z.string().nullable(),
    queuePosition: z
      .number()
      .nullable()
      .optional()
      .describe(
        "Place in the machine's queue for an agent slot (1 = next to start); null unless queued",
      ),
    exitCode: z.number().nullable(),
    errorMessage: z.string().nullable(),
    attentionState: z.enum(["working", "needs_you", "idle"]),
    attentionReason: z.string().nullable(),
    spawnedBy: z.string(),
    blueprintId: z.string().nullable(),
    triggerId: z.string().nullable(),
    triggerType: z
      .string()
      .nullable()
      .optional()
      .describe("Type of the trigger that started it (github, slack, schedule, …), when one did"),
    ticketSource: z.string().nullable(),
    ticketExternalId: z.string().nullable(),
    ticketUrl: z.string().nullable(),
    agentSessionId: z
      .string()
      .nullable()
      .describe("The agent CLI's own session id, once its hooks reported it (resumable)"),
    resumedFromTerminalId: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The session this one resumed, when it is a resume (it keeps that session's spawnedBy)",
      ),
    resumedByTerminalId: z
      .string()
      .nullable()
      .optional()
      .describe("The resume that continues this session; lists show it in this one's place"),
    workflowRunId: z
      .string()
      .nullable()
      .optional()
      .describe("Job run this terminal executes (spawnedBy = job), if any"),
    taskId: z
      .string()
      .nullable()
      .optional()
      .describe("Repo Task this terminal executes (spawnedBy = task), if any"),
    preview: z.string().nullable(),
    links: z
      .array(
        z.object({
          url: z.string(),
          kind: z.enum(["pr", "issue", "ref"]),
          provider: z.enum(["github", "gitlab", "linear", "jira"]),
          label: z.string(),
        }),
      )
      .describe("PR / ticket links seen in the output"),
    usage: z
      .object({
        inputTokens: z.number(),
        outputTokens: z.number(),
        cacheReadTokens: z.number(),
        cacheWriteTokens: z.number(),
        turns: z.number(),
        model: z.string().nullable(),
        costUsd: z.number().nullable(),
        updatedAt: z.string(),
      })
      .nullable()
      .describe("Token / cost totals summed from the agent's transcript (agent spawns only)"),
    costUsd: z.string().nullable(),
    lastActivityAt: z.date().nullable(),
    lastInteractedAt: z
      .date()
      .nullable()
      .optional()
      .describe("When a person last typed into it (throttled); null = never"),
    snoozedUntil: z
      .date()
      .nullable()
      .describe('"Later": out of the needs-you queue until this time'),
    pinnedAt: z
      .date()
      .nullable()
      .optional()
      .describe("Pinned to the top of every session list since; null = not pinned"),
    createdAt: z.date(),
    updatedAt: z.date(),
    startedAt: z.date().nullable(),
    endedAt: z.date().nullable(),
  })
  .describe("A terminal session on a local host");

export const LocalBlueprintSchema = z
  .object({
    id: z.string(),
    userId: z.string().nullable(),
    workspaceId: z.string().nullable(),
    name: z.string(),
    description: z.string().nullable(),
    hostId: z.string().nullable(),
    dir: z.string().nullable(),
    repoUrl: z.string().nullable(),
    baseBranch: z
      .string()
      .nullable()
      .describe("Agent spawns work on a new branch off this base and open a PR; null = as-is"),
    commandTemplate: z.string(),
    runTitle: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Name each run gets: a {{param}} template rendered with the trigger's params; null = the definition's name",
      ),
    promptTemplateId: z
      .string()
      .nullable()
      .describe(
        "Saved prompt (Prompts library) used as the agent prompt instead of commandTemplate",
      ),
    agent: z.enum(["claude-code", "codex", "cursor", "gemini", "opencode"]).nullable(),
    spawnMode: z.enum(["auto", "hold"]),
    sessionMode: z
      .enum(["interactive", "headless"])
      .describe("Agent spawns: stay open for chat, or exit when the turn is done"),
    agentOptions: z
      .record(z.union([z.string(), z.boolean()]))
      .nullable()
      .optional()
      .describe(
        "Agent spawns: per-run agent parameters keyed like the provider catalog (model, effort, Claude Code permission mode); null = the machine's own",
      ),
    enabled: z.boolean(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .describe("Local automation: a reusable terminal / agent spec spawned by triggers");

export const LocalTriggerSchema = z
  .object({
    id: z.string(),
    targetType: z.string(),
    targetId: z.string(),
    type: z.string(),
    config: z.record(z.unknown()).nullable(),
    paramMapping: z.record(z.unknown()).nullable(),
    enabled: z.boolean(),
    lastFiredAt: z.date().nullable(),
    nextFireAt: z.date().nullable(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .describe("Trigger attached to a local blueprint");

export const SessionMovePreviewSchema = z.object({
  agent: z.enum(["claude-code", "codex"]),
  sessionId: z.string(),
  hostName: z.string(),
  dir: z.string(),
  size: z.number().describe("The transcript's size in bytes"),
  live: z.string().nullable().describe("Why it still looks open on the machine"),
  remoteUrl: z.string().nullable().describe("The folder's git remote"),
  repoUrl: z.string().nullable().describe("The workspace's repo for it"),
  branch: z.string().nullable().describe("The branch the pod checks out"),
  machineBranch: z.string().nullable(),
  commit: z.string().nullable(),
  dirty: z.boolean().nullable().describe("Uncommitted changes; null when unknown"),
  unpushedCommits: z.number().nullable(),
  repos: z.array(z.string()).describe("The repos to pick from when none matched"),
  signIn: z
    .enum(["own", "organization", "machine"])
    .nullable()
    .describe("Whose sign-in the pod's agent uses; null when unknown"),
  signInMachine: z.string().optional().describe("With `machine`: the machine whose sign-in it is"),
  existing: z
    .object({
      sessionId: z.string(),
      lost: z.boolean().describe("Its pod lost the conversation: moving copies it there again"),
      turns: z.number().describe("Messages answered in the pod, which the machine doesn't have"),
      machineChanged: z.boolean().describe("The machine's conversation changed since the copy"),
    })
    .nullable()
    .describe("The open pod session it was moved to"),
});
