import {
  TaskState,
  builtinPromptTemplates,
  resolveRepoPlatform,
  REVIEW_TASK_FILE_PATH,
  renderPromptTemplate,
  shellSafeTitle,
  parsePrUrl,
  parseRepoUrl,
} from "@optio/shared";
import { isPromptPruned } from "./pruned-run.js";
import * as taskService from "./task-service.js";
import { getGitPlatformForRepo } from "./git-token-service.js";
import { taskQueue } from "../workers/task-worker.js";
import { logger } from "../logger.js";
import { resolveReviewConfig } from "./review-config.js";
import * as optioSettingsService from "./optio-settings-service.js";
import { planReviewRun, withReviewDepth } from "./review-defaults.js";

/**
 * Fetch PR description, reviews, and comments to give the
 * review agent richer context about the PR being reviewed.
 */
async function fetchPrContext(
  repoUrl: string,
  prNumber: number,
  ownerUserId: string | null,
  workspaceId: string | null,
): Promise<{
  prDescription: string;
  existingReviews: string;
  prComments: string;
  inlineComments: string;
}> {
  const result = { prDescription: "", existingReviews: "", prComments: "", inlineComments: "" };
  try {
    const { platform, ri } = await getGitPlatformForRepo(repoUrl, {
      userId: ownerUserId ?? undefined,
      server: !ownerUserId,
      workspaceId,
    });

    // Fetch PR description
    try {
      const prData = await platform.getPullRequest(ri, prNumber);
      result.prDescription = prData.body;
    } catch {}

    // Fetch existing reviews (summaries)
    try {
      const reviews = await platform.getReviews(ri, prNumber);
      const withBody = reviews.filter((r) => r.body?.trim());
      if (withBody.length > 0) {
        result.existingReviews = withBody
          .map((r) => `**${r.author}** (${r.state}):\n${r.body}`)
          .join("\n\n");
      }
    } catch {}

    // Fetch general PR discussion comments
    try {
      const comments = await platform.getIssueComments(ri, prNumber);
      if (comments.length > 0) {
        result.prComments = comments
          .map((c) => `**${c.author}** (${c.createdAt}):\n${c.body}`)
          .join("\n\n");
      }
    } catch {}

    // Fetch inline review comments (code-level)
    try {
      const inlineComments = await platform.getInlineComments(ri, prNumber);
      if (inlineComments.length > 0) {
        result.inlineComments = inlineComments
          .map((c) => `**${c.author}** on \`${c.path}${c.line ? `:${c.line}` : ""}\`:\n${c.body}`)
          .join("\n\n");
      }
    } catch {}
  } catch (err) {
    logger.warn({ err, repoUrl, prNumber }, "Failed to fetch PR context for review");
  }
  return result;
}

type ReviewTask = Pick<
  NonNullable<Awaited<ReturnType<typeof taskService.getTask>>>,
  | "id"
  | "parentTaskId"
  | "workspaceId"
  | "ownerUserId"
  | "repoUrl"
  | "agentType"
  | "metadata"
  | "prompt"
>;

async function reviewInputs(parentTaskId: string, existing?: ReviewTask) {
  const parentTask = await taskService.getTask(parentTaskId);
  if (!parentTask) throw new Error("Parent task not found");
  if (
    existing &&
    (existing.workspaceId !== parentTask.workspaceId ||
      existing.ownerUserId !== parentTask.ownerUserId ||
      existing.repoUrl !== parentTask.repoUrl ||
      isPromptPruned(parentTask))
  )
    throw new Error("Review parent no longer available");
  if (!parentTask.prUrl) throw new Error("Parent task has no PR");

  // Parse PR number from URL (works for both GitHub and GitLab)
  const parsed = parsePrUrl(parentTask.prUrl);
  if (!parsed) throw new Error("Cannot parse PR number from URL");
  if (existing) {
    // Older review subtasks only recorded the number in the generated summary.
    const target = existing.metadata?.reviewPrUrl;
    const oldNumber = /^Review PR #(\d+) for: /.exec(existing.prompt)?.[1];
    if (
      (target != null && target !== parentTask.prUrl) ||
      (target == null && Number(oldNumber) !== parsed.prNumber)
    ) {
      throw new Error("The parent task's pull request changed. Start a new review.");
    }
  }

  // Get repo config
  const { getRepoByUrl } = await import("./repo-service.js");
  const repoConfig = await getRepoByUrl(parentTask.repoUrl, parentTask.workspaceId);

  // Resolve which agent + model the review should run with. The same resolver
  // is used by pr-review-worker so config behaviour stays consistent across
  // the two review entrypoints.
  const globalSettings = await optioSettingsService
    .getSettings(parentTask.workspaceId ?? null)
    .catch(() => null);
  const review = resolveReviewConfig({
    repoReviewAgentType: existing?.agentType ?? repoConfig?.reviewAgentType ?? null,
    repoDefaultAgentType: repoConfig?.defaultAgentType ?? null,
    repoReviewModel: repoConfig?.reviewModel ?? null,
    globalDefaultReviewAgentType: globalSettings?.defaultReviewAgentType ?? null,
    globalDefaultReviewModel: globalSettings?.defaultReviewModel ?? null,
  });
  // How deep the review goes (the work's own ask, the repo's, the
  // workspace's), its test command and turn budget (review-defaults.ts).
  const plan = planReviewRun({
    repo: repoConfig,
    workspace: globalSettings,
    work: parentTask.settings ?? null,
  });

  return { parentTask, parsed, repoConfig, review, plan };
}

async function renderReview({
  parentTask,
  parsed,
  repoConfig,
  review,
  plan,
}: Awaited<ReturnType<typeof reviewInputs>>) {
  const { owner, repo, prNumber } = parsed;
  // Build the review prompt
  const reviewTemplate =
    repoConfig?.reviewPromptTemplate ??
    builtinPromptTemplates(resolveRepoPlatform(parentTask.repoUrl, repoConfig?.gitPlatform)).review;
  const repoName = `${owner}/${repo}`;

  const parsedRepo = parseRepoUrl(
    parentTask.repoUrl,
    resolveRepoPlatform(parentTask.repoUrl, repoConfig?.gitPlatform) ?? undefined,
  );
  const isGitLab = parsedRepo?.platform === "gitlab";
  const isCodeCommit = parsedRepo?.platform === "codecommit";

  const rendered = renderPromptTemplate(reviewTemplate, {
    PR_NUMBER: String(prNumber),
    TASK_FILE: REVIEW_TASK_FILE_PATH,
    REPO_NAME: repoName,
    TASK_TITLE: shellSafeTitle(parentTask.title),
    TEST_COMMAND: plan.testCommand,
    ...plan.vars,
    GIT_PLATFORM_GITLAB: isGitLab ? "true" : "",
    GIT_PLATFORM_CODECOMMIT: isCodeCommit ? "true" : "",
    CODECOMMIT_REPO: isCodeCommit ? (parsedRepo?.repo ?? "") : "",
    BASE_BRANCH: parentTask.repoBranch ?? repoConfig?.defaultBranch ?? "main",
  });
  const renderedPrompt = withReviewDepth(rendered, plan);

  // Build review context file with enriched PR data
  const prContext = await fetchPrContext(
    parentTask.repoUrl,
    prNumber,
    parentTask.ownerUserId ?? null,
    parentTask.workspaceId ?? null,
  );

  const reviewContextParts = [
    `# Review Context`,
    ``,
    `## Original Task`,
    `**${parentTask.title}**`,
    ``,
    parentTask.prompt,
    ``,
    `## PR`,
    `- URL: ${parentTask.prUrl}`,
    `- Number: #${prNumber}`,
    `- Branch: optio/task-${parentTask.id}`,
  ];

  if (prContext.prDescription) {
    reviewContextParts.push(``, `## PR Description`, ``, prContext.prDescription);
  }

  if (prContext.existingReviews) {
    reviewContextParts.push(``, `## Existing Reviews`, ``, prContext.existingReviews);
  }

  if (prContext.prComments) {
    reviewContextParts.push(``, `## PR Discussion`, ``, prContext.prComments);
  }

  if (prContext.inlineComments) {
    reviewContextParts.push(``, `## Inline Code Comments`, ``, prContext.inlineComments);
  }

  const reviewContext = reviewContextParts.join("\n");

  return {
    renderedPrompt,
    taskFileContent: reviewContext,
    taskFilePath: REVIEW_TASK_FILE_PATH,
    model: review.model,
    maxTurnsReview: plan.maxTurnsReview,
  };
}

/** Restore only a launchReview job. Manual review subtasks supply their own instructions. */
export async function restoreReviewOverride(task: ReviewTask) {
  if (task.metadata?.reviewPrUrl == null) {
    // Older generated reviews have no pinned URL. Their durable transition
    // distinguishes them from user-written prompts, even identical ones.
    const events = await taskService.getTaskEvents(task.id);
    if (
      !events.some(
        (e) =>
          e.trigger === "review_requested" &&
          e.fromState === TaskState.PENDING &&
          e.toState === TaskState.QUEUED,
      )
    ) {
      return undefined;
    }
  }
  if (!task.parentTaskId) throw new Error("Review task has no parent");
  return renderReview(await reviewInputs(task.parentTaskId, task));
}

/**
 * Launch a review agent for a task that has an open PR.
 */
export async function launchReview(parentTaskId: string): Promise<string> {
  const inputs = await reviewInputs(parentTaskId);
  const {
    parentTask,
    parsed: { prNumber },
    review,
  } = inputs;
  // Create the review task as a subtask
  const { createSubtask } = await import("./subtask-service.js");

  const reviewTask = await createSubtask({
    parentTaskId,
    title: `Review: ${parentTask.title}`,
    prompt: `Review PR #${prNumber} for: ${parentTask.title}`,
    taskType: "review",
    reviewPrUrl: parentTask.prUrl ?? undefined,
    blocksParent: true,
    agentType: review.agentType,
  });

  const reviewOverride = await renderReview(inputs);

  // Queue the review task
  await taskService.transitionTask(reviewTask.id, TaskState.QUEUED, "review_requested");
  await taskQueue.add(
    "process-task",
    { taskId: reviewTask.id, reviewOverride },
    {
      jobId: `${reviewTask.id}`,
      priority: 10, // Reviews are high priority
    },
  );

  logger.info({ parentTaskId, reviewTaskId: reviewTask.id, prNumber }, "Review agent launched");
  return reviewTask.id;
}
