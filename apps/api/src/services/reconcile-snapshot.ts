import { errorText } from "../utils/log-errors.js";
import { getDefaultWorkspaceId } from "./repo-service.js";
import { readPrReviews } from "./pr-review-state.js";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { repoMaySubmit } from "./pr-review-submit.js";
import {
  tasks,
  workflowRuns,
  workDefinitions,
  repos,
  taskEvents,
  prReviews,
  prReviewRuns,
  prReviewEvents,
  persistentAgents,
  persistentAgentMessages,
  agentPods,
  persistentAgentTurns,
} from "../db/schema.js";
import {
  TaskState,
  WorkflowRunState,
  type PrReviewState,
  PrReviewRunState,
  PersistentAgentState,
  type PersistentAgentPodLifecycle,
  assessStall,
  effectiveAutoMerge,
  effectivePrSettings,
  type AutoMergeSetting,
  getOffPeakInfo,
  parseIntEnv,
  parsePrUrl,
  parseRepoUrl,
} from "@optio/shared";
import type {
  RunRef,
  Run,
  WorldSnapshot,
  WorldReadError,
  PrStatus,
  PodStatus,
  DependencyObservation,
  RepoRunSpec,
  RepoRunStatus,
  StandaloneRunSpec,
  StandaloneRunStatus,
  PrReviewRunSpec,
  PrReviewRunStatus,
  PrReviewRunKind,
  PersistentAgentRunSpec,
  PersistentAgentRunStatus,
  RunExecution,
  StallLimits,
} from "@optio/shared";
import { classifyGitHubFailure, GitHubApiError } from "./git-platform/github.js";
import { classifyGitLabFailure, GitLabApiError } from "./git-platform/gitlab.js";
import { getGitPlatformForRepo } from "./git-token-service.js";
import { determineCheckStatus, determineReviewStatus } from "../workers/pr-watcher-worker.js";
import { hasHeadApproval, matchesGitHubTarget, policyRepoUrl } from "./auto-merge-guard.js";
import { getPod } from "./agent-pod-pool.js";
import { jobRunCapacity } from "./workflow-service.js";
import { stallLimits } from "./stall-settings.js";
import { logger } from "../logger.js";
import { mergeConfirmationRequired } from "./deployment-settings.js";

/**
 * Build a WorldSnapshot for a given run.
 *
 * All reads happen up-front; the snapshot is then frozen and passed into the
 * pure decision function. Any read failure is recorded in readErrors so the
 * decision function can choose to defer rather than act on stale truth.
 */
export async function buildWorldSnapshot(ref: RunRef): Promise<WorldSnapshot | null> {
  if (ref.kind === "repo") return buildRepoSnapshot(ref);
  if (ref.kind === "pr-review") return buildPrReviewSnapshot(ref);
  if (ref.kind === "persistent-agent") return buildPersistentAgentSnapshot(ref);
  return buildStandaloneSnapshot(ref);
}

// ── Repo snapshot ───────────────────────────────────────────────────────────

async function buildRepoSnapshot(ref: RunRef): Promise<WorldSnapshot | null> {
  const readErrors: WorldReadError[] = [];
  const now = new Date();

  const [row] = await db.select().from(tasks).where(eq(tasks.id, ref.id));
  if (!row) return null;

  const run = loadRepoRun(row, ref);

  // Fetch dependents, blocking subtasks, capacity, and PR status in parallel.
  const [
    deps,
    subtaskCounts,
    globalCap,
    repoCap,
    prResult,
    podResult,
    repoConfig,
    recentAutoResumeCount,
  ] = await Promise.all([
    loadDependencies(ref.id).catch((err) => {
      readErrors.push({ source: "deps", message: errorText(err) });
      return [] as DependencyObservation[];
    }),
    loadBlockingSubtasks(ref.id).catch((err) => {
      readErrors.push({ source: "deps", message: errorText(err) });
      return [] as DependencyObservation[];
    }),
    loadGlobalRepoCapacity().catch((err) => {
      readErrors.push({ source: "capacity", message: errorText(err) });
      return null;
    }),
    countRepoRuns(row.repoUrl).catch((err) => {
      readErrors.push({ source: "capacity", message: errorText(err) });
      return null;
    }),
    // Only coding tasks own a PR. "review" subtasks and external "pr_review"
    // tasks reference PRs through other tables (parent task / review_drafts),
    // so never load PR status for them — that's what keeps them out of the
    // PR-reactive state machine (auto-merge, auto-resume, launch-review).
    row.taskType !== "coding" && row.taskType !== null
      ? Promise.resolve(null)
      : loadPrStatus(run, row.createdBy ?? null).catch((err) => {
          readErrors.push(prReadError(err));
          return null;
        }),
    loadPodStatus(row.lastPodId ?? null).catch((err) => {
      readErrors.push({ source: "pod", message: errorText(err) });
      return null;
    }),
    loadRepoSettings(row.repoUrl, row.workspaceId ?? null).catch((err) => {
      readErrors.push({ source: "capacity", message: errorText(err) });
      // A failed policy read, distinct from an unregistered repo.
      return undefined;
    }),
    countRecentAutoResumes(ref.id).catch(() => 0),
  ]);

  // The repo's own threshold over the deployment's (issue #1014: only the
  // deployment's used to reach here, so a repo's longer one never applied).
  const limits = stallLimits(repoConfig);
  // Local tasks have no server-side activity feed; the daemon owns liveness.
  // A failed policy read cannot say which threshold applies: this pass
  // decides no stall, the next one reads again.
  const heartbeat = computeHeartbeat(
    row.lastActivityAt ?? null,
    row.state === TaskState.RUNNING && row.runTarget !== "local" && repoConfig !== undefined,
    limits.thresholdMs,
    now,
    { lastProgressAt: row.lastProgressAt ?? null, limitMs: limits.quietWorkLimitMs },
  );

  const offPeak = getOffPeakInfo(now);
  const prSettings = effectivePrSettings(
    row.settings,
    repoConfig,
    parseIntEnv("OPTIO_MAX_AUTO_RESUMES", 10),
  );
  const hasReviewSubtask = subtaskCounts.some(
    (s) => s.isReview && s.state !== TaskState.FAILED && s.blocksParent,
  );

  const snapshot: WorldSnapshot = {
    now,
    run,
    pod: podResult,
    pr: prResult,
    dependencies: deps,
    blockingSubtasks: subtaskCounts,
    capacity: {
      global: globalCap ?? { running: 0, max: parseIntEnv("OPTIO_MAX_CONCURRENT", 5) },
      repo:
        repoCap === null
          ? undefined
          : { running: repoCap, max: repoConfig?.maxConcurrentTasks ?? 2 },
    },
    heartbeat,
    settings: {
      stallThresholdMs: limits.thresholdMs,
      stallQuietWorkLimitMs: limits.quietWorkLimitMs,
      // A task's own PR follow-through ("Works until merged") wins over the
      // repo's; null on the task means the repo decides. Cautious mode still
      // holds back the merge either way (reconcile-repo).
      autoMerge:
        repoConfig !== undefined &&
        !repoConfig?.ambiguous &&
        (row.autoMerge ?? repoConfig?.autoMerge ?? false),
      // With the deployment's merge confirmation on, only a setting a person
      // confirmed (the checkbox AND the dialog) merges (work/auto-merge.ts).
      ...(await mergeConfirmationSettings(row, repoConfig)),
      // The task's own settings (WorkSettings) win over the repo's the same way.
      ...prSettings,
      autoResume: row.autoResume ?? repoConfig?.autoResume ?? false,
      offPeakOnly: repoConfig?.offPeakOnly ?? false,
      offPeakActive: offPeak.isOffPeak,
      hasReviewSubtask,
      recentAutoResumeCount,
    },
    readErrors,
    // A run on a machine has no execution here: its daemon owns the agent.
    execution: row.runTarget === "local" ? null : executionOf(row, row.updatedAt),
  };

  return Object.freeze(snapshot);
}

/**
 * The attachment columns of a run row as the reconciler reads them
 * (docs/plans/scale-out.md §2). `touchedAt` is the row's last write.
 */
function executionOf(
  row: {
    id: string;
    execState: "started" | "exited" | null;
    attachedBy: string | null;
    attachLeaseUntil: Date | null;
  },
  touchedAt: Date | null,
): RunExecution {
  return {
    runId: row.id,
    execState: row.execState ?? null,
    attachedBy: row.attachedBy ?? null,
    attachLeaseUntil: row.attachLeaseUntil ?? null,
    touchedAt,
  };
}

/** The later of two times (either may be missing). */
function latest(a: Date | null | undefined, b: Date | null | undefined): Date | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

/**
 * Count auto_resume_* events for this task since the last manual action
 * (force_restart, user_resume, etc.). Used by decideFromPrStatus to cap
 * resumeAgent firing.
 */
async function countRecentAutoResumes(taskId: string): Promise<number> {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(taskEvents)
    .where(
      sql`${taskEvents.taskId} = ${taskId}
        AND ${taskEvents.trigger} LIKE 'auto_resume_%'
        AND ${taskEvents.createdAt} > COALESCE(
          (SELECT MAX(te2.created_at) FROM task_events te2
           WHERE te2.task_id = ${taskId}
           AND te2.trigger IN ('force_restart', 'user_resume', 'force_redo', 'user_retry', 'issue_assigned')),
          '1970-01-01'::timestamptz
        )`,
    );
  return Number(count);
}

function loadRepoRun(row: typeof tasks.$inferSelect, ref: RunRef): Run {
  const spec: RepoRunSpec = {
    repoUrl: row.repoUrl,
    repoBranch: row.repoBranch,
    agentType: row.agentType,
    prompt: row.prompt,
    title: row.title,
    taskType: (row.taskType as "coding" | "review") ?? "coding",
    maxRetries: row.maxRetries,
    priority: row.priority,
    ignoreOffPeak: row.ignoreOffPeak,
    parentTaskId: row.parentTaskId ?? null,
    blocksParent: row.blocksParent,
    workspaceId: row.workspaceId ?? null,
    runTarget: row.runTarget === "local" ? "local" : "cluster",
  };
  const status: RepoRunStatus = {
    state: row.state as TaskState,
    prUrl: row.prUrl ?? null,
    prNumber: row.prNumber ?? null,
    prState: (row.prState as RepoRunStatus["prState"]) ?? null,
    prChecksStatus: (row.prChecksStatus as RepoRunStatus["prChecksStatus"]) ?? null,
    prReviewStatus: (row.prReviewStatus as RepoRunStatus["prReviewStatus"]) ?? null,
    prReviewComments: row.prReviewComments ?? null,
    prReviewSeenId: row.prReviewSeenId ?? null,
    containerId: row.containerId ?? null,
    sessionId: row.sessionId ?? null,
    worktreeState: row.worktreeState ?? null,
    lastPodId: row.lastPodId ?? null,
    lastActivityAt: row.lastActivityAt ?? null,
    retryCount: row.retryCount,
    errorMessage: row.errorMessage ?? null,
    costUsd: row.costUsd ?? null,
    startedAt: row.startedAt ?? null,
    completedAt: row.completedAt ?? null,
    controlIntent:
      row.controlIntent === "cancel" ||
      row.controlIntent === "retry" ||
      row.controlIntent === "resume" ||
      row.controlIntent === "restart"
        ? row.controlIntent
        : null,
    reconcileBackoffUntil: row.reconcileBackoffUntil ?? null,
    reconcileAttempts: row.reconcileAttempts ?? 0,
    updatedAt: row.updatedAt,
  };
  return { kind: "repo", ref, spec, status };
}

async function loadDependencies(taskId: string): Promise<DependencyObservation[]> {
  // Lazy import to avoid circular references.
  const { getDependencies } = await import("./dependency-service.js");
  const deps = await getDependencies(taskId).catch(() => [] as unknown[]);
  return (deps as { id?: string; state?: TaskState }[])
    .filter((d) => typeof d.id === "string" && typeof d.state === "string")
    .map((d) => ({
      taskId: d.id as string,
      state: d.state as TaskState,
      blocksParent: false,
    }));
}

async function loadBlockingSubtasks(parentTaskId: string): Promise<DependencyObservation[]> {
  const rows = await db
    .select({
      id: tasks.id,
      state: tasks.state,
      blocksParent: tasks.blocksParent,
      taskType: tasks.taskType,
    })
    .from(tasks)
    .where(and(eq(tasks.parentTaskId, parentTaskId), eq(tasks.blocksParent, true)));
  return rows.map((r) => ({
    taskId: r.id,
    state: r.state as TaskState,
    blocksParent: r.blocksParent,
    isReview: r.taskType === "review",
  }));
}

// Capacity counts cover cluster runs only: local runs execute on their
// owner's machine and hold no pod slot.
async function loadGlobalRepoCapacity() {
  const max = parseIntEnv("OPTIO_MAX_CONCURRENT", 5);
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(tasks)
    .where(sql`${tasks.state} IN ('running', 'provisioning') AND ${tasks.runTarget} <> 'local'`);
  return { running: Number(count), max };
}

async function countRepoRuns(repoUrl: string) {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(tasks)
    .where(
      sql`${tasks.state} IN ('running', 'provisioning') AND ${tasks.repoUrl} = ${repoUrl} AND ${tasks.runTarget} <> 'local'`,
    );
  return Number(count);
}

/** Only verified provider metadata crosses into the API and task logs. */
function prReadError(err: unknown): WorldReadError {
  const error: WorldReadError = { source: "pr", message: errorText(err) };
  if (!(err instanceof GitHubApiError || err instanceof GitLabApiError)) return error;

  const provider = err instanceof GitHubApiError ? "GitHub" : "GitLab";
  const failure = classifyGitHubFailure(err) ?? classifyGitLabFailure(err);
  const status = `${provider} HTTP ${err.status}`;
  switch (failure?.kind) {
    case "auth":
      error.summary = `${status}. Check the token.`;
      break;
    case "permission":
      error.summary =
        provider === "GitHub"
          ? `${status}. Check repository permissions, including Actions read access for fine-grained tokens.`
          : `${status}. Check the token scope and project role.`;
      break;
    case "primary_rate_limit":
    case "secondary_rate_limit":
      error.summary = `${status}. API rate limit reached.`;
      break;
    default:
      error.summary = `${status}.`;
  }
  return error;
}

/**
 * The snapshot's merge-confirmation fields: nothing while the deployment
 * doesn't ask for one (autoMerge alone decides), else whether the setting
 * the run merges by was confirmed.
 */
async function mergeConfirmationSettings(
  run: AutoMergeSetting,
  repo: AutoMergeSetting | null | undefined,
): Promise<{ mergeConfirmationRequired?: true; autoMergeConfirmed?: boolean }> {
  if (!(await mergeConfirmationRequired())) return {};
  return {
    mergeConfirmationRequired: true,
    autoMergeConfirmed: effectiveAutoMerge(run, repo, true).autoMergeConfirmed,
  };
}

async function loadPrStatus(run: Run, userId: string | null): Promise<PrStatus | null> {
  if (run.kind !== "repo") return null;
  const { status, spec } = run;
  if (!status.prUrl) return null;
  const parsed = parsePrUrl(status.prUrl);
  if (!parsed) return null;

  const platformResult = await getGitPlatformForRepo(spec.repoUrl, {
    userId: userId ?? undefined,
    workspaceId: spec.workspaceId ?? null,
  }).catch(() => null);
  if (!platformResult) return null;
  const { platform, ri } = platformResult;

  const prData = await platform.getPullRequest(ri, parsed.prNumber).catch(() => null);
  if (!prData) return null;

  const [checkRuns, reviews] = await Promise.all([
    platform.getCIChecks(ri, prData.headSha).catch((err) => {
      // An open PR with unreadable CI must defer, not look like a repo
      // without CI. Keep completing/closing settled PRs as before.
      if (prData.merged || prData.state === "closed") return [];
      throw err;
    }),
    readPrReviews(platform, ri, parsed.prNumber, prData),
  ]);
  const checksStatus = determineCheckStatus(checkRuns);
  const reviewResult = determineReviewStatus(reviews);
  let reviewComments = reviewResult.comments;

  // If changes requested, also fetch inline comments for context.
  if (reviewResult.status === "changes_requested") {
    try {
      const inlineComments = await platform.getInlineComments(ri, parsed.prNumber);
      const recent = inlineComments.slice(-5);
      if (recent.length > 0) {
        reviewComments +=
          "\n\nInline comments:\n" +
          recent.map((c) => `${c.path}:${c.line ?? ""} — ${c.body}`).join("\n");
      }
    } catch {}
  }

  return {
    url: status.prUrl,
    number: parsed.prNumber,
    state: prData.merged ? "merged" : prData.state,
    merged: !!prData.merged,
    mergeable: prData.mergeable ?? null,
    draft: !!prData.draft,
    checksStatus,
    targetMismatch:
      platform.type === "github" &&
      !matchesGitHubTarget(ri, spec.repoUrl, status.prUrl, parsed.prNumber, prData),
    baseRepoId: prData.baseRepoId,
    headApproved: await hasHeadApproval(platform, ri, reviews, prData.headSha),
    reviewStatus: reviewResult.status as PrStatus["reviewStatus"],
    latestReviewComments: reviewComments || null,
    changesRequestedReviewId: reviewResult.changesRequestedReviewId,
    headSha: prData.headSha ?? null,
  };
}

/** A pod's observed status, from its `agent_pods` row. */
async function loadPodStatus(podId: string | null): Promise<PodStatus | null> {
  if (!podId) return null;
  const pod = await getPod(podId);
  if (!pod) return null;
  return {
    podName: pod.podName ?? pod.id,
    phase: mapPodPhase(pod.state),
    lastError: pod.errorMessage ?? null,
  };
}

function mapPodPhase(state: string): PodStatus["phase"] {
  switch (state) {
    case "provisioning":
    // A released pod comes back when its task runs again: a resumed
    // task is provisioning before its pick has restored the pod, and must
    // not read it as dead.
    case "released":
      return "pending";
    case "ready":
      return "ready";
    case "error":
      return "error";
    case "terminating":
      return "terminated";
    default:
      return "unknown";
  }
}

/** Re-read policy after the remote CI/review calls. A stale action never loosens it. */
export async function currentMergePolicy(snapshot: WorldSnapshot) {
  if (snapshot.run.kind !== "repo") return null;
  const { ref, spec, status } = snapshot.run;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, ref.id));
  if (
    !task ||
    task.state !== status.state ||
    task.prUrl !== status.prUrl ||
    task.taskType !== "coding" ||
    task.repoUrl !== spec.repoUrl ||
    task.workspaceId !== spec.workspaceId ||
    task.controlIntent
  )
    return null;
  const [repo, children] = await Promise.all([
    loadRepoSettings(task.repoUrl, task.workspaceId),
    loadBlockingSubtasks(task.id),
  ]);
  const settings = effectivePrSettings(
    task.settings,
    repo,
    parseIntEnv("OPTIO_MAX_AUTO_RESUMES", 10),
  );
  if (
    repo?.ambiguous ||
    !(task.autoMerge ?? repo?.autoMerge) ||
    settings.cautiousMode ||
    children.some((child) => child.state !== TaskState.COMPLETED)
  )
    return null;
  return { reviewRequired: settings.reviewEnabled || children.some((child) => child.isReview) };
}

async function loadRepoSettings(repoUrl: string, workspaceId: string | null) {
  // Stored URLs predate the provider's URL normalization. In particular
  // the same GitHub repo can be registered with and without an HTTPS port.
  // Read only policy fields, scoped like getRepoByUrl (default before null).
  const scope = workspaceId ?? (await getDefaultWorkspaceId());
  const inWorkspace = workspaceId
    ? eq(repos.workspaceId, workspaceId)
    : or(isNull(repos.workspaceId), scope ? eq(repos.workspaceId, scope) : undefined);
  // Narrow large workspaces before transferring rows. The literal GitHub
  // repo name is common to every accepted path, including :443 and .git.
  // Only the provider identity comparison below can select the policy.
  const task = parseRepoUrl(repoUrl);
  const name = task?.platform === "github" ? task.repo.toLowerCase() : undefined;
  const hasName =
    name && /^[a-z0-9_.-]+$/.test(name)
      ? sql`strpos(lower(${repos.repoUrl}), ${name}) > 0`
      : undefined;
  const candidates = await db
    .select({
      workspaceId: repos.workspaceId,
      repoUrl: repos.repoUrl,
      gitPlatform: repos.gitPlatform,
      autoMerge: repos.autoMerge,
      autoMergeConfirmedAt: repos.autoMergeConfirmedAt,
      cautiousMode: repos.cautiousMode,
      autoResume: repos.autoResume,
      reviewEnabled: repos.reviewEnabled,
      reviewTrigger: repos.reviewTrigger,
      offPeakOnly: repos.offPeakOnly,
      maxConcurrentTasks: repos.maxConcurrentTasks,
      maxAutoResumes: repos.maxAutoResumes,
      stallThresholdMs: repos.stallThresholdMs,
    })
    .from(repos)
    .where(and(inWorkspace, hasName));
  const matches = candidates.filter(
    (row) =>
      policyRepoUrl(row.repoUrl, row.gitPlatform) === policyRepoUrl(repoUrl, row.gitPlatform),
  );
  if (!matches.length) return null;
  const preferred = matches.filter((row) => row.workspaceId === scope);
  const registrations = preferred.length ? preferred : matches;
  // Never choose an arbitrary registration or let a task override ambiguity.
  const row = registrations.length === 1 ? registrations[0] : null;
  return {
    autoMergeConfirmedAt: row?.autoMergeConfirmedAt ?? null,
    ambiguous: !row,
    autoMerge: row?.autoMerge ?? false,
    cautiousMode: registrations.some((r) => r.cautiousMode),
    autoResume: row?.autoResume ?? false,
    reviewEnabled: registrations.some((r) => r.reviewEnabled),
    reviewTrigger: row?.reviewTrigger ?? null,
    offPeakOnly: row?.offPeakOnly ?? false,
    maxConcurrentTasks: row?.maxConcurrentTasks ?? 2,
    maxAutoResumes: row?.maxAutoResumes ?? null,
    // Failing a run as stalled gives up its work, so registrations that
    // disagree get the most patient of their thresholds.
    stallThresholdMs: registrations.reduce<number | null>(
      (longest, r) =>
        r.stallThresholdMs != null && r.stallThresholdMs > (longest ?? 0)
          ? r.stallThresholdMs
          : longest,
      null,
    ),
  };
}

/**
 * What a repo run is judged stalled by: its repo's threshold as registered
 * in its workspace, and the deployment's quiet-work limit. The worker that
 * watches the run's processes reads the same numbers the snapshot does.
 */
export async function loadStallLimits(
  repoUrl: string,
  workspaceId: string | null,
): Promise<StallLimits> {
  return stallLimits(await loadRepoSettings(repoUrl, workspaceId));
}

// ── Standalone snapshot ─────────────────────────────────────────────────────

async function buildStandaloneSnapshot(ref: RunRef): Promise<WorldSnapshot | null> {
  const readErrors: WorldReadError[] = [];
  const now = new Date();

  const [row] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, ref.id));
  if (!row) return null;

  const [workflowRow] = await db
    .select()
    .from(workDefinitions)
    .where(eq(workDefinitions.id, row.workflowId));
  if (!workflowRow) {
    logger.warn({ runId: ref.id, workflowId: row.workflowId }, "workflow not found for run");
    return null;
  }

  const run = loadStandaloneRun(row, workflowRow, ref);

  const [capacity, podResult] = await Promise.all([
    // Cluster runs only — local runs don't occupy job pods.
    jobRunCapacity(row.workflowId, workflowRow.maxConcurrent).catch((err) => {
      readErrors.push({ source: "capacity", message: errorText(err) });
      return null;
    }),
    // Runs share pods across a workflow; the assigned pod is the run's
    // `pod_id`. Null when the run has been released (terminal) or hasn't
    // been scheduled onto a pod yet.
    loadPodStatus(row.podId ?? null).catch((err) => {
      readErrors.push({ source: "pod", message: errorText(err) });
      return null;
    }),
  ]);

  // A Job has no repo: the deployment's threshold.
  const limits = stallLimits();
  // The worker writes the attempt's last agent event (else the claim stands
  // in for it). Local runs are exempt: the daemon owns liveness and
  // interactive sessions idle by design.
  const heartbeat = computeHeartbeat(
    latest(row.lastActivityAt, row.startedAt),
    row.state === WorkflowRunState.RUNNING && workflowRow.runTarget !== "local",
    limits.thresholdMs,
    now,
    { lastProgressAt: row.lastProgressAt ?? null, limitMs: limits.quietWorkLimitMs },
  );

  const snapshot: WorldSnapshot = {
    now,
    run,
    pod: podResult,
    pr: null,
    dependencies: [],
    blockingSubtasks: [],
    capacity: {
      global: capacity?.global ?? {
        running: 0,
        max: parseIntEnv("OPTIO_MAX_WORKFLOW_CONCURRENT", 5),
      },
      repo: capacity?.job,
    },
    heartbeat,
    settings: {
      stallThresholdMs: limits.thresholdMs,
      stallQuietWorkLimitMs: limits.quietWorkLimitMs,
      autoMerge: false,
      cautiousMode: false,
      autoResume: false,
      reviewEnabled: false,
      reviewTrigger: null,
      offPeakOnly: false,
      offPeakActive: false,
      hasReviewSubtask: false,
      maxAutoResumes: 0,
      recentAutoResumeCount: 0,
    },
    readErrors,
    execution:
      workflowRow.runTarget === "local" || row.localTerminalId
        ? null
        : executionOf(row, row.updatedAt),
  };

  return Object.freeze(snapshot);
}

function loadStandaloneRun(
  row: typeof workflowRuns.$inferSelect,
  workflowRow: typeof workDefinitions.$inferSelect,
  ref: RunRef,
): Run {
  const spec: StandaloneRunSpec = {
    workflowId: workflowRow.id,
    workflowEnabled: workflowRow.enabled,
    agentRuntime: workflowRow.agentType ?? "claude-code",
    promptRendered: workflowRow.prompt,
    params: row.params ?? null,
    maxConcurrent: workflowRow.maxConcurrent,
    maxRetries: workflowRow.maxRetries,
    workspaceId: workflowRow.workspaceId ?? null,
    runTarget: workflowRow.runTarget === "local" ? "local" : "cluster",
  };
  const status: StandaloneRunStatus = {
    state: row.state as WorkflowRunState,
    costUsd: row.costUsd ?? null,
    errorMessage: row.errorMessage ?? null,
    recoveryRequired: row.recoveryRequired,
    sessionId: row.sessionId ?? null,
    podName: row.podName ?? null,
    retryCount: row.retryCount,
    startedAt: row.startedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    controlIntent:
      row.controlIntent === "cancel" ||
      row.controlIntent === "retry" ||
      row.controlIntent === "resume" ||
      row.controlIntent === "restart"
        ? row.controlIntent
        : null,
    reconcileBackoffUntil: row.reconcileBackoffUntil ?? null,
    reconcileAttempts: row.reconcileAttempts ?? 0,
    updatedAt: row.updatedAt,
  };
  return { kind: "standalone", ref, spec, status };
}

// ── Heartbeat helper ────────────────────────────────────────────────────────

/**
 * A run's heartbeat. With `quietWork` (repo tasks and Job runs, whose
 * workers watch their processes), a run silent past the threshold is not
 * stale while its processes were seen working, up to the limit
 * (`assessStall`); without it, silence alone decides.
 */
function computeHeartbeat(
  lastActivityAt: Date | null,
  isRunning: boolean,
  thresholdMs: number,
  now: Date,
  quietWork?: { lastProgressAt: Date | null; limitMs?: number },
): WorldSnapshot["heartbeat"] {
  const lastProgressAt = quietWork?.lastProgressAt ?? null;
  if (!isRunning || !lastActivityAt) {
    return {
      lastActivityAt,
      lastProgressAt,
      isStale: false,
      silentForMs: 0,
    };
  }
  const stall = assessStall({ lastActivityAt, lastProgressAt }, now, {
    thresholdMs,
    quietWorkLimitMs: quietWork?.limitMs,
  });
  return {
    lastActivityAt,
    lastProgressAt,
    isStale: stall.isStale,
    silentForMs: stall.silentForMs,
    staleReason: stall.staleReason,
  };
}

// ── PR Review snapshot ──────────────────────────────────────────────────────

async function buildPrReviewSnapshot(ref: RunRef): Promise<WorldSnapshot | null> {
  const readErrors: WorldReadError[] = [];
  const now = new Date();

  const [row] = await db.select().from(prReviews).where(eq(prReviews.id, ref.id));
  if (!row) return null;

  const repoConfig = await loadRepoSettings(row.repoUrl, row.workspaceId ?? null);
  const maxAutoRereviews = repoConfig?.maxAutoResumes ?? parseIntEnv("OPTIO_MAX_AUTO_RESUMES", 10);

  const run: Run = {
    kind: "pr-review",
    ref,
    spec: buildPrReviewSpec(row, {
      autoSubmitOnReady: false, // read below
      maxAutoRereviews,
    }),
    status: await buildPrReviewStatus(row),
  };

  // Auto-submit is encoded in repos.externalReviewMode === 'on_pr_post'.
  const repoRowFull = await db.select().from(repos).where(eq(repos.repoUrl, row.repoUrl)).limit(1);
  const autoSubmitOnReady =
    repoRowFull[0]?.externalReviewMode === "on_pr_post" &&
    // Not while it is being posted, nor a draft that may have been posted already.
    repoMaySubmit(row);
  const specWithAuto: PrReviewRunSpec = {
    ...run.spec,
    autoSubmitOnReady,
  };
  const runWithAuto: Run = { ...run, spec: specWithAuto };

  const [prResult, recentAutoRereviewCount, activeRun] = await Promise.all([
    loadPrStatusForReview(row).catch((err) => {
      readErrors.push(prReadError(err));
      return null;
    }),
    countRecentAutoRereviews(row.id).catch(() => 0),
    loadActiveReviewRun(row.id),
  ]);

  const snapshot: WorldSnapshot = {
    now,
    run: runWithAuto,
    pod: null,
    pr: prResult,
    dependencies: [],
    blockingSubtasks: [],
    capacity: {
      global: { running: 0, max: parseIntEnv("OPTIO_PR_REVIEW_CONCURRENCY", 4) },
    },
    heartbeat: { lastActivityAt: null, isStale: false, silentForMs: 0 },
    settings: {
      stallThresholdMs: stallLimits().thresholdMs,
      autoMerge: false,
      cautiousMode: false,
      autoResume: false,
      reviewEnabled: true,
      reviewTrigger: null,
      offPeakOnly: false,
      offPeakActive: false,
      hasReviewSubtask: false,
      maxAutoResumes: maxAutoRereviews,
      recentAutoResumeCount: recentAutoRereviewCount,
    },
    readErrors,
    execution: activeRun ? executionOf(activeRun, activeRun.updatedAt) : null,
  };

  return Object.freeze(snapshot);
}

/** The review's run that is being set up or runs now (the newest, if several). */
async function loadActiveReviewRun(prReviewId: string) {
  const [run] = await db
    .select()
    .from(prReviewRuns)
    .where(
      and(
        eq(prReviewRuns.prReviewId, prReviewId),
        inArray(prReviewRuns.state, [PrReviewRunState.PROVISIONING, PrReviewRunState.RUNNING]),
      ),
    )
    .orderBy(desc(prReviewRuns.createdAt))
    .limit(1);
  return run ?? null;
}

function buildPrReviewSpec(
  row: typeof prReviews.$inferSelect,
  extras: { autoSubmitOnReady: boolean; maxAutoRereviews: number },
): PrReviewRunSpec {
  return {
    prUrl: row.prUrl,
    prNumber: row.prNumber,
    repoOwner: row.repoOwner,
    repoName: row.repoName,
    repoUrl: row.repoUrl,
    workspaceId: row.workspaceId ?? null,
    origin: (row.origin as PrReviewRunSpec["origin"]) ?? "manual",
    userEngaged: row.userEngaged,
    autoSubmitted: row.autoSubmitted,
    headSha: row.headSha,
    autoSubmitOnReady: extras.autoSubmitOnReady,
    maxAutoRereviews: extras.maxAutoRereviews,
  };
}

async function buildPrReviewStatus(row: typeof prReviews.$inferSelect): Promise<PrReviewRunStatus> {
  const [latestRun] = await db
    .select()
    .from(prReviewRuns)
    .where(eq(prReviewRuns.prReviewId, row.id))
    .orderBy(desc(prReviewRuns.createdAt))
    .limit(1);

  return {
    state: row.state as PrReviewState,
    verdict: (row.verdict as PrReviewRunStatus["verdict"]) ?? null,
    summary: row.summary ?? null,
    fileComments: row.fileComments ?? null,
    submittedAt: row.submittedAt ?? null,
    errorMessage: row.errorMessage ?? null,
    controlIntent:
      row.controlIntent === "cancel" || row.controlIntent === "rereview" ? row.controlIntent : null,
    latestRunKind: (latestRun?.kind as PrReviewRunKind) ?? null,
    latestRunState: (latestRun?.state as PrReviewRunState) ?? null,
    // Seeded downstream via settings.recentAutoResumeCount.
    recentAutoRereviewCount: 0,
    reconcileBackoffUntil: row.reconcileBackoffUntil ?? null,
    reconcileAttempts: row.reconcileAttempts ?? 0,
    updatedAt: row.updatedAt,
  };
}

async function loadPrStatusForReview(row: typeof prReviews.$inferSelect): Promise<PrStatus | null> {
  const parsed = parsePrUrl(row.prUrl);
  if (!parsed) return null;
  const platformResult = await getGitPlatformForRepo(row.repoUrl, {
    server: true,
    workspaceId: row.workspaceId ?? null,
  }).catch(() => null);
  if (!platformResult) return null;
  const { platform, ri } = platformResult;

  const prData = await platform.getPullRequest(ri, parsed.prNumber).catch(() => null);
  if (!prData) return null;

  const [checkRuns, reviews] = await Promise.all([
    platform.getCIChecks(ri, prData.headSha).catch(() => []),
    readPrReviews(platform, ri, parsed.prNumber, prData),
  ]);
  const checksStatus = determineCheckStatus(checkRuns);
  const reviewResult = determineReviewStatus(reviews);

  return {
    url: row.prUrl,
    number: parsed.prNumber,
    state: prData.merged ? "merged" : prData.state,
    merged: !!prData.merged,
    mergeable: prData.mergeable ?? null,
    draft: !!prData.draft,
    checksStatus,
    reviewStatus: reviewResult.status as PrStatus["reviewStatus"],
    latestReviewComments: reviewResult.comments || null,
    changesRequestedReviewId: reviewResult.changesRequestedReviewId,
    headSha: prData.headSha ?? null,
  };
}

async function countRecentAutoRereviews(prReviewId: string): Promise<number> {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(prReviewEvents)
    .where(
      sql`${prReviewEvents.prReviewId} = ${prReviewId}
        AND ${prReviewEvents.trigger} LIKE 'auto_rereview_%'
        AND ${prReviewEvents.createdAt} > COALESCE(
          (SELECT MAX(e2.created_at) FROM pr_review_events e2
           WHERE e2.pr_review_id = ${prReviewId}
           AND e2.trigger IN ('user_rereview', 'user_submit', 'user_relaunch', 'user_cancel')),
          '1970-01-01'::timestamptz
        )`,
    );
  return Number(count);
}

// ── Persistent Agent snapshot ──────────────────────────────────────────────

async function buildPersistentAgentSnapshot(ref: RunRef): Promise<WorldSnapshot | null> {
  const readErrors: WorldReadError[] = [];
  const now = new Date();

  const [row] = await db.select().from(persistentAgents).where(eq(persistentAgents.id, ref.id));
  if (!row) return null;

  const [globalCap, podRow, inbox, lastTurn] = await Promise.all([
    loadGlobalPersistentAgentCapacity().catch((err) => {
      readErrors.push({ source: "capacity", message: errorText(err) });
      return null;
    }),
    loadActivePodForPersistentAgent(ref.id).catch((err) => {
      readErrors.push({ source: "pod", message: errorText(err) });
      return null;
    }),
    loadInboxSummary(ref.id).catch((err) => {
      readErrors.push({ source: "deps", message: errorText(err) });
      return { pending: 0, oldest: null as Date | null };
    }),
    // The open turn is the agent's execution: without it the reconciler
    // cannot tell an unattached turn from none, so a failed read defers.
    loadLastRunningTurn(ref.id).catch((err) => {
      readErrors.push({ source: "pod", message: errorText(err) });
      return null;
    }),
  ]);

  const spec: PersistentAgentRunSpec = {
    agentId: row.id,
    slug: row.slug,
    workspaceId: row.workspaceId ?? null,
    agentRuntime: row.agentRuntime,
    enabled: row.enabled,
    podLifecycle: row.podLifecycle as PersistentAgentPodLifecycle,
    idlePodTimeoutMs: row.idlePodTimeoutMs,
    consecutiveFailureLimit: row.consecutiveFailureLimit,
    maxTurnDurationMs: row.maxTurnDurationMs,
  };

  const status: PersistentAgentRunStatus = {
    state: row.state as PersistentAgentState,
    errorMessage: row.lastFailureReason ?? null,
    sessionId: row.sessionId ?? null,
    consecutiveFailures: row.consecutiveFailures,
    lastFailureAt: row.lastFailureAt ?? null,
    lastFailureReason: row.lastFailureReason ?? null,
    lastTurnAt: row.lastTurnAt ?? null,
    totalCostUsd: row.totalCostUsd ?? "0",
    controlIntent:
      row.controlIntent === "pause" ||
      row.controlIntent === "resume" ||
      row.controlIntent === "archive" ||
      row.controlIntent === "restart"
        ? row.controlIntent
        : null,
    reconcileBackoffUntil: row.reconcileBackoffUntil ?? null,
    reconcileAttempts: row.reconcileAttempts ?? 0,
    updatedAt: row.updatedAt,
    pendingMessages: inbox.pending,
    oldestPendingAt: inbox.oldest,
  };

  const stallThresholdMs = row.maxTurnDurationMs;
  const heartbeat = computeHeartbeat(
    lastTurn?.startedAt ?? null,
    row.state === PersistentAgentState.RUNNING,
    stallThresholdMs,
    now,
  );

  const run: Run = { kind: "persistent-agent", ref, spec, status };

  const snapshot: WorldSnapshot = {
    now,
    run,
    pod: podRow,
    pr: null,
    dependencies: [],
    blockingSubtasks: [],
    capacity: {
      global: globalCap ?? {
        running: 0,
        max: parseIntEnv("OPTIO_MAX_PERSISTENT_AGENTS_RUNNING", 10),
      },
    },
    heartbeat,
    settings: {
      stallThresholdMs,
      autoMerge: false,
      cautiousMode: false,
      autoResume: false,
      reviewEnabled: false,
      reviewTrigger: null,
      offPeakOnly: false,
      offPeakActive: false,
      hasReviewSubtask: false,
      maxAutoResumes: 0,
      recentAutoResumeCount: 0,
    },
    readErrors,
    // The open turn's execution; null when no turn is open.
    execution: lastTurn ? executionOf(lastTurn, lastTurn.startedAt ?? lastTurn.createdAt) : null,
  };
  return Object.freeze(snapshot);
}

async function loadGlobalPersistentAgentCapacity() {
  const max = parseIntEnv("OPTIO_MAX_PERSISTENT_AGENTS_RUNNING", 10);
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(persistentAgents)
    .where(eq(persistentAgents.state, PersistentAgentState.RUNNING));
  return { running: Number(count), max };
}

async function loadActivePodForPersistentAgent(agentId: string): Promise<PodStatus | null> {
  const [pod] = await db
    .select()
    .from(agentPods)
    .where(and(eq(agentPods.pool, "persistent-agent"), eq(agentPods.poolKey, agentId)))
    .orderBy(desc(agentPods.updatedAt))
    .limit(1);
  if (!pod || !pod.podName) return null;
  return {
    podName: pod.podName,
    phase: mapPodPhase(pod.state),
    lastError: pod.errorMessage ?? null,
  };
}

async function loadInboxSummary(agentId: string) {
  const [row] = await db
    .select({
      pending: sql<number>`count(*)::int`,
      // mapWith: without it the aggregate arrives as Postgres text, not the
      // Date the snapshot's `oldestPendingAt` promises.
      oldest: sql<Date | null>`MIN(${persistentAgentMessages.receivedAt})`.mapWith(
        persistentAgentMessages.receivedAt,
      ),
    })
    .from(persistentAgentMessages)
    .where(
      and(
        eq(persistentAgentMessages.agentId, agentId),
        isNull(persistentAgentMessages.processedAt),
      ),
    );
  return {
    pending: Number(row?.pending ?? 0),
    oldest: row?.oldest ?? null,
  };
}

async function loadLastRunningTurn(agentId: string) {
  const [row] = await db
    .select()
    .from(persistentAgentTurns)
    .where(and(eq(persistentAgentTurns.agentId, agentId), isNull(persistentAgentTurns.finishedAt)))
    .orderBy(desc(persistentAgentTurns.turnNumber))
    .limit(1);
  return row ?? null;
}
