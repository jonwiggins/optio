import { GetBranchCommand, ListBranchesCommand } from "@aws-sdk/client-codecommit";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import type { Branch } from "@optio/shared";
import { defaultBranchFirst, filterBranches } from "./pr-search.js";
import {
  CodeCommitClient,
  GetPullRequestCommand,
  ListPullRequestsCommand,
  GetCommentsForPullRequestCommand,
  PostCommentForPullRequestCommand,
  UpdatePullRequestApprovalStateCommand,
  GetPullRequestApprovalStatesCommand,
  MergePullRequestByFastForwardCommand,
  MergePullRequestBySquashCommand,
  MergePullRequestByThreeWayCommand,
  GetRepositoryCommand,
  GetFolderCommand,
  type PullRequest as CCPullRequest,
} from "@aws-sdk/client-codecommit";
import type {
  GitPlatform,
  RepoIdentifier,
  PullRequest,
  CICheck,
  Review,
  InlineComment,
  IssueComment,
  Issue,
  RepoMetadata,
  RepoContent,
} from "@optio/shared";
import { parseAwsCredentials, type AwsCredentials } from "../codecommit-credential-service.js";
import { logger } from "../../logger.js";
import {
  isPostedReview,
  oursAmong,
  REVIEW_POST_TIMEOUT_MS,
  REVIEW_REQUEST_TIMEOUT_MS,
} from "./review-post.js";

const BODY_PREFIX = {
  APPROVE: "",
  REQUEST_CHANGES: "**[CHANGES REQUESTED]**\n\n",
  COMMENT: "**[COMMENT]**\n\n",
};

/**
 * AWS CodeCommit implementation of the GitPlatform interface.
 *
 * Mapping notes:
 *  - `RepoIdentifier.owner` is the AWS region (CodeCommit has no owner concept).
 *  - `RepoIdentifier.apiBaseUrl` is also the AWS region (passed to the SDK client).
 *  - PR numbers are CodeCommit's `pullRequestId` (returned as a string by the API
 *    but exposed here as a number to match the GitPlatform interface).
 *  - CodeCommit has no native CI: `getCIChecks()` returns `[]`.
 *  - CodeCommit has no native issues: `listIssues()` returns `[]`; mutating
 *    methods throw a clear error.
 *  - CodeCommit has no `CHANGES_REQUESTED` review state. `submitReview()` posts a
 *    comment with a `**[CHANGES REQUESTED]**` prefix in that case.
 */
export class CodeCommitPlatform implements GitPlatform {
  readonly type = "codecommit" as const;
  private readonly creds: AwsCredentials | null;
  private readonly defaultRegion: string;
  private readonly clients = new Map<string, CodeCommitClient>();

  constructor(token: string) {
    this.creds = parseAwsCredentials(token);
    this.defaultRegion =
      this.creds?.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1";
  }

  private withRegion(ri: RepoIdentifier): CodeCommitClient {
    // ri.apiBaseUrl carries the region; one client per region, cached.
    const region = ri.apiBaseUrl || this.defaultRegion;
    const cached = this.clients.get(region);
    if (cached) return cached;
    const client = new CodeCommitClient(this.clientConfig(ri));
    this.clients.set(region, client);
    return client;
  }

  private clientConfig(ri: RepoIdentifier) {
    return {
      region: ri.apiBaseUrl || this.defaultRegion,
      ...(this.creds
        ? {
            credentials: {
              accessKeyId: this.creds.accessKeyId,
              secretAccessKey: this.creds.secretAccessKey,
              ...(this.creds.sessionToken ? { sessionToken: this.creds.sessionToken } : {}),
            },
          }
        : {}),
    };
  }

  // ── PR reads ──────────────────────────────────────────────────────────────

  async getPullRequest(ri: RepoIdentifier, prNumber: number): Promise<PullRequest> {
    const client = this.withRegion(ri);
    const res = await client.send(new GetPullRequestCommand({ pullRequestId: String(prNumber) }));
    if (!res.pullRequest) {
      throw new Error(`CodeCommit pull request ${prNumber} not found`);
    }
    return mapPr(res.pullRequest, ri);
  }

  async listOpenPullRequests(
    ri: RepoIdentifier,
    opts?: { branch?: string; perPage?: number },
  ): Promise<PullRequest[]> {
    const client = this.withRegion(ri);
    const list = await client.send(
      new ListPullRequestsCommand({
        repositoryName: ri.repo,
        pullRequestStatus: "OPEN",
        maxResults: opts?.perPage ?? 25,
      }),
    );
    const ids = list.pullRequestIds ?? [];
    const prs = await Promise.all(
      ids.map((id) =>
        client
          .send(new GetPullRequestCommand({ pullRequestId: id }))
          .then((r) => r.pullRequest)
          .catch((err) => {
            logger.warn({ err, prId: id }, "Failed to fetch CodeCommit PR detail");
            return undefined;
          }),
      ),
    );
    const mapped = prs.filter((p): p is CCPullRequest => Boolean(p)).map((p) => mapPr(p, ri));
    if (opts?.branch) {
      return mapped.filter((p) => sourceBranchMatches(p, opts.branch!));
    }
    return mapped;
  }

  async findPullRequestsByHeadPrefix(ri: RepoIdentifier, prefix: string): Promise<PullRequest[]> {
    const open = await this.listOpenPullRequests(ri, { perPage: 50 });
    return open.filter((p) => p.headBranch?.startsWith(prefix));
  }

  async getCIChecks(_ri: RepoIdentifier, _commitSha: string): Promise<CICheck[]> {
    // CodeCommit has no native CI. CodePipeline integration is a planned follow-up.
    return [];
  }

  async getReviews(ri: RepoIdentifier, prNumber: number): Promise<Review[]> {
    const client = this.withRegion(ri);
    const reviews: Review[] = [];

    try {
      const { pullRequest } = await client.send(
        new GetPullRequestCommand({ pullRequestId: String(prNumber) }),
      );
      if (!pullRequest?.revisionId) throw new Error("No CodeCommit PR revision");
      const commitId = pullRequest.pullRequestTargets?.[0]?.sourceCommit;
      const states = await client.send(
        new GetPullRequestApprovalStatesCommand({
          pullRequestId: String(prNumber),
          revisionId: pullRequest.revisionId,
        }),
      );
      for (const a of states.approvals ?? []) {
        if (a.approvalState === "APPROVE") {
          reviews.push({
            author: shortenArn(a.userArn),
            authorId: a.userArn,
            state: "APPROVED",
            commitId,
            body: "",
          });
        }
      }
    } catch (err) {
      logger.debug({ err, prNumber }, "Failed to fetch CodeCommit approval states");
    }

    // PR-level (non-inline) comments synthesize into COMMENTED reviews
    // A missing page can hide a change request. Let lookup errors block auto-merge.
    const comments = await collectPrComments(client, prNumber);
    for (const comment of comments) {
      if (comment.location) continue; // inline — surfaced via getInlineComments
      const body = comment.content ?? "";
      if (!body.trim()) continue;
      reviews.push({
        author: shortenArn(comment.authorArn),
        authorId: comment.authorArn,
        state: body.startsWith("**[CHANGES REQUESTED]**") ? "CHANGES_REQUESTED" : "COMMENTED",
        body,
      });
    }

    return reviews;
  }

  async getInlineComments(ri: RepoIdentifier, prNumber: number): Promise<InlineComment[]> {
    const client = this.withRegion(ri);
    const comments = await collectPrComments(client, prNumber);
    return comments
      .filter((c) => c.location)
      .map((c) => ({
        author: shortenArn(c.authorArn),
        path: c.location?.filePath ?? "",
        line: c.location?.filePosition !== undefined ? Number(c.location.filePosition) : null,
        body: c.content ?? "",
        createdAt: c.creationDate ? new Date(c.creationDate).toISOString() : "",
      }));
  }

  async getIssueComments(ri: RepoIdentifier, prNumber: number): Promise<IssueComment[]> {
    // CodeCommit unifies PR comments; treat top-level (non-inline) comments as issue comments.
    const client = this.withRegion(ri);
    const comments = await collectPrComments(client, prNumber);
    return comments
      .filter((c) => !c.location)
      .map((c) => ({
        author: shortenArn(c.authorArn),
        body: c.content ?? "",
        createdAt: c.creationDate ? new Date(c.creationDate).toISOString() : "",
      }));
  }

  // ── PR writes ─────────────────────────────────────────────────────────────

  async mergePullRequest(
    ri: RepoIdentifier,
    prNumber: number,
    method: "merge" | "squash" | "rebase",
    expectedHeadSha?: string,
  ): Promise<void> {
    const client = this.withRegion(ri);
    const id = String(prNumber);
    if (method === "squash") {
      await client.send(
        new MergePullRequestBySquashCommand({
          pullRequestId: id,
          repositoryName: ri.repo,
          sourceCommitId: expectedHeadSha,
        }),
      );
    } else if (method === "rebase") {
      // CodeCommit's closest equivalent to "rebase" is fast-forward
      await client.send(
        new MergePullRequestByFastForwardCommand({
          pullRequestId: id,
          repositoryName: ri.repo,
          sourceCommitId: expectedHeadSha,
        }),
      );
    } else {
      await client.send(
        new MergePullRequestByThreeWayCommand({
          pullRequestId: id,
          repositoryName: ri.repo,
          sourceCommitId: expectedHeadSha,
        }),
      );
    }
  }

  async submitReview(
    ri: RepoIdentifier,
    prNumber: number,
    review: {
      event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
      body: string;
      comments?: { path: string; line?: number; side?: string; body: string }[];
    },
  ): Promise<{ url: string }> {
    const client = this.withRegion(ri);
    const id = String(prNumber);
    const abortSignal = AbortSignal.timeout(REVIEW_POST_TIMEOUT_MS);

    // Resolve commit IDs once — needed for both approval state and inline comments
    const pr = await client
      .send(new GetPullRequestCommand({ pullRequestId: id }), { abortSignal })
      .then((r) => r.pullRequest);
    if (!pr) throw new Error(`CodeCommit pull request ${prNumber} not found`);

    const target = pr.pullRequestTargets?.[0];
    const beforeCommitId = target?.destinationCommit;
    const afterCommitId = target?.sourceCommit;
    const revisionId = pr.revisionId;

    if (review.event === "APPROVE") {
      try {
        if (revisionId) {
          await client.send(
            new UpdatePullRequestApprovalStateCommand({
              pullRequestId: id,
              revisionId,
              approvalState: "APPROVE",
            }),
            { abortSignal },
          );
        }
      } catch (err) {
        abortSignal.throwIfAborted();
        // Approving requires an approval rule on the PR. If none exists, fall back to a comment.
        logger.warn({ err, prNumber }, "CodeCommit approval failed, posting as comment");
      }
    }

    // Body comment (with a prefix when requesting changes / commenting)
    if (review.body?.trim()) {
      await client
        .send(
          new PostCommentForPullRequestCommand({
            pullRequestId: id,
            repositoryName: ri.repo,
            beforeCommitId,
            afterCommitId,
            content: `${BODY_PREFIX[review.event]}${review.body}`,
          }),
          { abortSignal },
        )
        .catch((err) => {
          abortSignal.throwIfAborted();
          logger.warn({ err, prNumber }, "Failed to post CodeCommit PR body comment");
        });
    }

    // Inline comments (best-effort — fall back to a top-level comment on error)
    for (const comment of review.comments ?? []) {
      try {
        await client.send(
          new PostCommentForPullRequestCommand({
            pullRequestId: id,
            repositoryName: ri.repo,
            beforeCommitId,
            afterCommitId,
            content: comment.body,
            location: {
              filePath: comment.path,
              filePosition: comment.line,
              relativeFileVersion: "AFTER",
            },
          }),
          { abortSignal },
        );
      } catch (err) {
        abortSignal.throwIfAborted();
        logger.debug(
          { err, prNumber, path: comment.path },
          "Inline comment failed, falling back to top-level",
        );
        const locationPrefix = comment.line
          ? `**${comment.path}:${comment.line}**\n\n`
          : `**${comment.path}**\n\n`;
        await client
          .send(
            new PostCommentForPullRequestCommand({
              pullRequestId: id,
              repositoryName: ri.repo,
              beforeCommitId,
              afterCommitId,
              content: `${locationPrefix}${comment.body}`,
            }),
            { abortSignal },
          )
          .catch(() => {
            abortSignal.throwIfAborted();
            /* swallow — already logged */
          });
      }
    }

    return { url: buildPrUrl(ri, prNumber) };
  }

  async postingAccount(ri: RepoIdentifier): Promise<string | null> {
    const sts = new STSClient(this.clientConfig(ri));
    try {
      const me = await sts.send(new GetCallerIdentityCommand({}), {
        abortSignal: AbortSignal.timeout(REVIEW_REQUEST_TIMEOUT_MS),
      });
      return me.Arn ? identityOf(me.Arn) : null;
    } finally {
      sts.destroy();
    }
  }

  async findPostedReview(
    ri: RepoIdentifier,
    prNumber: number,
    sent: {
      event: keyof typeof BODY_PREFIX;
      body: string;
      since: Date;
      account: string | null;
    },
  ): Promise<{ url: string; sure: boolean } | null> {
    if (!sent.body.trim()) return null;
    const body = `${BODY_PREFIX[sent.event]}${sent.body}`;
    const comments = await collectPrComments(
      this.withRegion(ri),
      prNumber,
      AbortSignal.timeout(REVIEW_REQUEST_TIMEOUT_MS),
    );
    const url = buildPrUrl(ri, prNumber);
    return oursAmong(
      comments
        .filter(
          (c) =>
            !c.location &&
            isPostedReview({ body: c.content, at: c.creationDate }, { ...sent, body }),
        )
        .map((c) => ({ url, author: c.authorArn && identityOf(c.authorArn) })),
      sent.account,
    );
  }

  // ── Issue methods (CodeCommit has no native issues) ───────────────────────

  async listIssues(_ri: RepoIdentifier): Promise<Issue[]> {
    return [];
  }

  async createLabel(
    _ri: RepoIdentifier,
    _label: { name: string; color: string; description?: string },
  ): Promise<void> {
    throw new Error("CodeCommit does not support issue labels");
  }

  async addLabelsToIssue(
    _ri: RepoIdentifier,
    _issueNumber: number,
    _labels: string[],
  ): Promise<void> {
    throw new Error("CodeCommit does not support issue labels");
  }

  async createIssueComment(
    _ri: RepoIdentifier,
    _issueNumber: number,
    _body: string,
  ): Promise<void> {
    throw new Error("CodeCommit does not support issues");
  }

  async closeIssue(_ri: RepoIdentifier, _issueNumber: number): Promise<void> {
    throw new Error("CodeCommit does not support issues");
  }

  // ── Repo reads ────────────────────────────────────────────────────────────

  async getRepoMetadata(ri: RepoIdentifier): Promise<RepoMetadata> {
    const client = this.withRegion(ri);
    const res = await client.send(new GetRepositoryCommand({ repositoryName: ri.repo }));
    const md = res.repositoryMetadata;
    return {
      fullName: md?.repositoryName ?? ri.repo,
      defaultBranch: md?.defaultBranch ?? "main",
      isPrivate: true, // CodeCommit repos are always IAM-gated (no public-anon access)
    };
  }

  async listRepoContents(ri: RepoIdentifier, path = ""): Promise<RepoContent[]> {
    const client = this.withRegion(ri);
    const md = await client
      .send(new GetRepositoryCommand({ repositoryName: ri.repo }))
      .then((r) => r.repositoryMetadata);
    const folderPath = path === "" ? "/" : path.startsWith("/") ? path : `/${path}`;
    const res = await client.send(
      new GetFolderCommand({
        repositoryName: ri.repo,
        commitSpecifier: md?.defaultBranch ?? "main",
        folderPath,
      }),
    );
    const files = (res.files ?? []).map((f) => ({
      name: stripDir(f.absolutePath ?? "", folderPath) || (f.relativePath ?? ""),
      type: "file" as const,
    }));
    const dirs = (res.subFolders ?? []).map((d) => ({
      name: stripDir(d.absolutePath ?? "", folderPath) || (d.relativePath ?? ""),
      type: "dir" as const,
    }));
    return [...dirs, ...files];
  }

  // ── Internal helpers ──────────────────────────────────────────────────────

  async hasBranch(ri: RepoIdentifier, branch: string): Promise<boolean> {
    try {
      await this.withRegion(ri).send(
        new GetBranchCommand({ repositoryName: ri.repo, branchName: branch }),
      );
      return true;
    } catch (err) {
      if (err instanceof Error && err.name === "BranchDoesNotExistException") return false;
      throw err;
    }
  }

  async listBranches(
    ri: RepoIdentifier,
    opts?: { search?: string; perPage?: number },
  ): Promise<Branch[]> {
    // ListBranches gives names only, paged; the default branch comes from
    // the repository's metadata. No server-side search: filter here.
    const client = this.withRegion(ri);
    const limit = Math.min(opts?.perPage ?? 100, 100);
    const metadata = client
      .send(new GetRepositoryCommand({ repositoryName: ri.repo }))
      .then((r) => r.repositoryMetadata?.defaultBranch ?? "main");
    const names: string[] = [];
    let nextToken: string | undefined;
    let pages = 0;
    do {
      const res = await client.send(
        new ListBranchesCommand({ repositoryName: ri.repo, nextToken }),
      );
      names.push(...(res.branches ?? []));
      nextToken = res.nextToken;
      pages++;
    } while (nextToken && pages < 5);
    const defaultBranch = await metadata;
    return defaultBranchFirst(
      filterBranches(
        names.map((name) => ({ name, default: name === defaultBranch })),
        opts?.search,
      ),
    ).slice(0, limit);
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildPrUrl(ri: RepoIdentifier, prNumber: number): string {
  // CodeCommit console URL: <region>.console.aws.amazon.com/codesuite/codecommit/repositories/<repo>/pull-requests/<id>
  return `https://${ri.apiBaseUrl}.console.aws.amazon.com/codesuite/codecommit/repositories/${ri.repo}/pull-requests/${prNumber}`;
}

function mapPr(pr: CCPullRequest, ri: RepoIdentifier): PullRequest {
  const target = pr.pullRequestTargets?.[0];
  const merged = Boolean(target?.mergeMetadata?.isMerged);
  const status = pr.pullRequestStatus;
  const open = status === "OPEN";
  const number = pr.pullRequestId ? parseInt(pr.pullRequestId, 10) : 0;
  return {
    number,
    title: pr.title ?? "",
    body: pr.description ?? "",
    state: open ? "open" : "closed",
    merged,
    mergeable: null, // CodeCommit doesn't report a precomputed mergeable flag
    draft: false, // CodeCommit has no draft state
    headSha: target?.sourceCommit ?? "",
    baseBranch: stripRefsHeads(target?.destinationReference ?? ""),
    headBranch: target?.sourceReference ? stripRefsHeads(target.sourceReference) : undefined,
    url: buildPrUrl(ri, number),
    author: shortenArn(pr.authorArn),
    assignees: [],
    labels: [],
    createdAt: pr.creationDate ? new Date(pr.creationDate).toISOString() : "",
    updatedAt: pr.lastActivityDate ? new Date(pr.lastActivityDate).toISOString() : "",
  };
}

function sourceBranchMatches(pr: PullRequest, branch: string): boolean {
  // Older mappings had no source ref; fall back to "not the target branch".
  return pr.headBranch ? pr.headBranch === branch : pr.baseBranch !== branch;
}

/** An assumed role's sessions are one account: each new set of credentials names another. */
const identityOf = (arn: string) => arn.replace(/(:assumed-role\/[^/]+)\/.*$/, "$1");

function shortenArn(arn?: string): string {
  if (!arn) return "unknown";
  // arn:aws:iam::123456789012:user/alice -> alice
  const slash = arn.lastIndexOf("/");
  if (slash >= 0) return arn.slice(slash + 1);
  return arn;
}

function stripRefsHeads(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

function stripDir(absolutePath: string, folderPath: string): string {
  if (folderPath === "/" || folderPath === "") return absolutePath.replace(/^\//, "");
  const prefix = folderPath.endsWith("/") ? folderPath : `${folderPath}/`;
  return absolutePath.startsWith(prefix) ? absolutePath.slice(prefix.length) : absolutePath;
}

interface CCComment {
  content?: string;
  authorArn?: string;
  creationDate?: Date;
  location?: {
    filePath?: string;
    filePosition?: number;
    relativeFileVersion?: string;
  };
}

async function collectPrComments(
  client: CodeCommitClient,
  prNumber: number,
  abortSignal?: AbortSignal,
): Promise<CCComment[]> {
  const out: CCComment[] = [];
  let nextToken: string | undefined;
  do {
    const res = await client.send(
      new GetCommentsForPullRequestCommand({
        pullRequestId: String(prNumber),
        nextToken,
      }),
      { abortSignal },
    );
    for (const thread of res.commentsForPullRequestData ?? []) {
      for (const c of thread.comments ?? []) {
        if (c.deleted) continue;
        out.push({
          content: c.content,
          authorArn: c.authorArn,
          creationDate: c.creationDate,
          location: thread.location
            ? {
                filePath: thread.location.filePath,
                filePosition:
                  thread.location.filePosition !== undefined
                    ? thread.location.filePosition
                    : undefined,
                relativeFileVersion: thread.location.relativeFileVersion,
              }
            : undefined,
        });
      }
    }
    nextToken = res.nextToken;
  } while (nextToken);
  return out;
}
