import type { PullRequest, Review } from "@optio/shared";

export type AutoMergeBlocker = "pr_draft" | "pr_not_mergeable" | "pr_changes_requested";

/**
 * Whether any reviewer's latest say on the PR is "changes requested" — a
 * later approval by someone else doesn't clear it, only that reviewer's own
 * approval (or the review being dismissed) does.
 */
function latestVerdicts(reviews: readonly Review[]): Review[] {
  const latest = new Map<string, Review>();
  for (const r of reviews) {
    if (r.state === "COMMENTED") continue;
    latest.set(r.authorId ? `id:${r.authorId}` : `name:${r.author}`, r);
  }
  return [...latest.values()];
}

export function hasChangesRequested(reviews: readonly Review[]): boolean {
  return latestVerdicts(reviews).some((r) => r.state === "CHANGES_REQUESTED");
}

/** The PR as the platform has it now, and its reviews. */
export function pullRequestBlocker(
  pr: Pick<PullRequest, "draft" | "mergeable">,
  reviews: readonly Review[],
): AutoMergeBlocker | null {
  if (pr.draft) return "pr_draft";
  if (pr.mergeable === false) return "pr_not_mergeable";
  if (hasChangesRequested(reviews)) return "pr_changes_requested";
  return null;
}

/** A comment has no verdict. A stale or dismissed approval cannot authorize a new head. */
export function hasHeadApproval(reviews: readonly Review[], headSha: string): boolean {
  return (
    !!headSha &&
    latestVerdicts(reviews).some(
      (r) =>
        r.state === "APPROVED" && !!r.author && r.author !== "unknown" && r.commitId === headSha,
    )
  );
}
