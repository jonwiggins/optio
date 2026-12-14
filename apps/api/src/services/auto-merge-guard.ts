import {
  normalizeRepoUrl,
  parseRepoUrl,
  resolveRepoPlatform,
  type GitPlatform,
  type RepoIdentifier,
  type PullRequest,
  type Review,
} from "@optio/shared";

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

/** A provider verdict is meaningful only for this commit and an eligible identity. */
export async function hasHeadApproval(
  platform: GitPlatform,
  ri: RepoIdentifier,
  reviews: readonly Review[],
  headSha: string,
): Promise<boolean> {
  if (!headSha) return false;
  for (const review of latestVerdicts(reviews)) {
    if (review.state !== "APPROVED" || !review.authorId || review.commitId !== headSha) continue;
    // CodeCommit returns explicit approval states for the current revision.
    if (platform.type === "codecommit") return true;
    if (platform.type === "github" && (await platform.canApprove?.(ri, review).catch(() => false)))
      return true;
  }
  return false;
}

/** Use the same canonical GitHub owner/repo for policy and provider requests.
 * An extra path component still resolves to the repo's policy, but cannot merge.
 */
export function policyRepoUrl(repoUrl: string, recorded?: string): string {
  const repo = parseRepoUrl(repoUrl, resolveRepoPlatform(repoUrl, recorded) ?? undefined);
  return repo?.platform === "github"
    ? normalizeRepoUrl(`https://${repo.host}/${repo.owner}/${repo.repo}`)
    : normalizeRepoUrl(repoUrl);
}

/** GitHub repository names are case-insensitive. Don't follow a transfer or
 * let a different PR with the same number / commit authorize the write. */
export function matchesGitHubTarget(
  ri: RepoIdentifier,
  repoUrl: string,
  prUrl: string,
  number: number,
  live: PullRequest,
): boolean {
  if (
    ri.platform !== "github" ||
    live.number !== number ||
    !Number.isSafeInteger(number) ||
    number <= 0
  )
    return false;
  const slug = `${ri.owner}/${ri.repo}`.toLowerCase();
  if (!/^[a-z0-9-]+\/[a-z0-9._-]+$/.test(slug)) return false;
  const expected = `https://${ri.host}/${slug}`;
  try {
    const repo = new URL(normalizeRepoUrl(repoUrl));
    const expectedPr = `${expected}/pull/${number}`;
    // When attachment happened during a provider outage the saved link may
    // still include UI options or a discussion anchor. Neither identifies the PR.
    const canonical = (url: string) => {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) return null;
      return parsed.origin + parsed.pathname.toLowerCase().replace(/\/$/, "");
    };
    return (
      repo.href === expected &&
      canonical(prUrl) === expectedPr &&
      canonical(live.url) === expectedPr &&
      (live.baseRepo === undefined || live.baseRepo.toLowerCase() === slug)
    );
  } catch {
    return false;
  }
}
