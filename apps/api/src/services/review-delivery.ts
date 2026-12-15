import { createHash, randomUUID } from "node:crypto";
import { parsePrUrl } from "@optio/shared";
import { matchesGitHubTarget } from "./auto-merge-guard.js";
import { getGitPlatformForRepo } from "./git-token-service.js";

interface ReviewRun {
  repoUrl: string;
  ownerUserId: string | null;
  workspaceId: string | null;
  metadata: Record<string, unknown> | null;
}

/** Keep the evidence needed after reattachment, never a token or a secret marker. */
export interface ReviewProof {
  head: string;
  baseRepoId?: string;
  authorId: string;
  markerHash: string;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function reviewTarget(task: ReviewRun) {
  const target = task.metadata?.reviewPrUrl;
  const pr = typeof target === "string" ? parsePrUrl(target) : null;
  if (typeof target !== "string" || !pr || pr.platform !== "github" || pr.host !== "github.com")
    return null;
  const git = await getGitPlatformForRepo(task.repoUrl, {
    workspaceId: task.workspaceId,
    userId: task.ownerUserId ?? undefined,
    server: !task.ownerUserId,
  });
  const { ri } = git;
  if (
    ri.platform !== "github" ||
    ri.host !== pr.host ||
    ri.owner.toLowerCase() !== pr.owner.toLowerCase() ||
    ri.repo.toLowerCase() !== pr.repo.toLowerCase()
  )
    return null;
  return { ...git, number: pr.prNumber, url: target };
}

/** A fresh challenge for this attempt. A failed lookup only affects delivery reporting. */
export async function beginReviewProof(
  task: ReviewRun,
  env: Record<string, string>,
): Promise<ReviewProof | null> {
  try {
    const target = await reviewTarget(task);
    if (!target || !env.OPTIO_PROMPT) return null;
    const { ri, platform, token, number } = target;
    // The gh wrapper resolves the task's scoped token. An explicit GH_TOKEN
    // would override it, so never assume its identity is the same.
    if (!token || (env.GH_TOKEN && env.GH_TOKEN !== token)) return null;
    const pr = await platform.getPullRequest(ri, number);
    if (!pr.headSha || !matchesGitHubTarget(ri, task.repoUrl, target.url, number, pr)) return null;
    const response = await fetch("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${token}`, "User-Agent": "Optio" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const actor = (await response.json()) as { id?: number };
    if (!actor.id || !Number.isSafeInteger(actor.id) || actor.id <= 0) return null;
    const marker = `<!-- optio-review:${randomUUID()} -->`;
    env.OPTIO_PROMPT += `\n\nInclude this exact hidden marker in the submitted GitHub review body so Optio can verify delivery for this run.\n${marker}`;
    return {
      head: pr.headSha,
      baseRepoId: pr.baseRepoId,
      authorId: String(actor.id),
      markerHash: digest(marker),
    };
  } catch {
    return null;
  }
}

/** A matching COMMENTED review is evidence of delivery only. Merge policy never reads this. */
export async function reviewDelivered(
  task: ReviewRun,
  proof: ReviewProof | null,
): Promise<boolean> {
  if (!proof) return false;
  try {
    const target = await reviewTarget(task);
    if (!target) return false;
    const { ri, platform, number } = target;
    const reviews = await platform.getReviews(ri, number);
    const matched = reviews.some(
      (review) =>
        review.authorId === proof.authorId &&
        review.commitId === proof.head &&
        ["COMMENTED", "CHANGES_REQUESTED", "APPROVED"].includes(review.state) &&
        [...review.body.matchAll(/<!-- optio-review:[0-9a-f-]{36} -->/g)].some(
          ([marker]) => digest(marker) === proof.markerHash,
        ),
    );
    if (!matched) return false;
    const current = await platform.getPullRequest(ri, number);
    return (
      matchesGitHubTarget(ri, task.repoUrl, target.url, number, current) &&
      current.baseRepoId === proof.baseRepoId &&
      current.headSha === proof.head
    );
  } catch {
    return false;
  }
}
