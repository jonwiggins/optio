import { githubRepoApiUrl } from "./github-url.js";
import { githubGraphqlUrl } from "./github-pr-facts.js";
import { isPostedReview, oursAmong, REVIEW_REQUEST_TIMEOUT_MS } from "./review-post.js";
import { browseGitHubRepos } from "../github-repo-browse-service.js";
import type { Branch, BrowsableRepository, PlatformLocation } from "@optio/shared";
import { defaultBranchFirst, filterBranches } from "./pr-search.js";
import type {
  GitPlatform,
  RepoIdentifier,
  PullRequest,
  CICheck,
  PrCheckDetails,
  Review,
  InlineComment,
  IssueComment,
  Issue,
  RepoMetadata,
  RepoContent,
} from "@optio/shared";

interface ActionRun {
  id: number;
  name?: string;
  status: string;
  conclusion?: string | null;
  html_url?: string;
}

function runStatus(run: ActionRun): string {
  return run.status === "completed" ? (run.conclusion ?? "unknown") : run.status;
}

const pendingStatuses = new Set(["in_progress", "queued", "waiting", "pending", "requested"]);
const PAT_FORBIDDEN = /resource not accessible by personal access token/i;

/**
 * GitHub's error body in words, for `GitHubApiError.message`: its `message`,
 * any per-field `errors`, and the documentation link, instead of raw JSON that
 * clients would otherwise show verbatim. A body that isn't GitHub's JSON error
 * shape (an HTML error page, plain text) is collapsed and cut short.
 */
export function describeGitHubErrorBody(body: string): string {
  const text = body.trim();
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    if (parsed && typeof parsed === "object" && typeof parsed.message === "string") {
      let out = parsed.message.trim() || "No message";
      const details = Array.isArray(parsed.errors)
        ? parsed.errors.map(describeGitHubFieldError).filter(Boolean)
        : [];
      if (details.length > 0) out += ` (${details.join("; ")})`;
      if (typeof parsed.documentation_url === "string" && parsed.documentation_url) {
        out += ` (see ${parsed.documentation_url})`;
      }
      return out;
    }
  } catch {
    // not JSON
  }
  const collapsed = text.replace(/\s+/g, " ");
  if (!collapsed) return "Empty response";
  return collapsed.length > 300 ? `${collapsed.slice(0, 300)}…` : collapsed;
}

/** One entry of a GitHub 422 `errors` array: its message, else `resource.field code`. */
function describeGitHubFieldError(error: unknown): string {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return "";
  const e = error as Record<string, unknown>;
  if (typeof e.message === "string" && e.message) return e.message;
  const where = [e.resource, e.field].filter((v) => typeof v === "string" && v).join(".");
  return [where, typeof e.code === "string" ? e.code : ""].filter(Boolean).join(" ");
}

/**
 * Error thrown by GitHubPlatform for any non-2xx GitHub REST response. Carries
 * the verified response metadata callers need to choose the correct recovery:
 * HTTP status, `Retry-After`, the `x-ratelimit-*` primary-quota signals, and
 * whether the body indicates a *secondary* rate limit.
 *
 * `.message` is `GitHub API error <status>: <GitHub's message>` — readable
 * (see describeGitHubErrorBody), and still the prefix + GitHub phrasing the
 * error classifier matches on (`bad credentials`, `secondary rate limit`,
 * `resource not accessible by …`). The raw body stays on `.body`.
 */
/** GET responses by `<authorization> <url>`, for If-None-Match revalidation (LRU). */
const ETAG_CACHE_MAX = 2000;
const etagCache = new Map<string, { etag: string; data: unknown }>();

export class GitHubApiError extends Error {
  readonly status: number;
  /** GitHub's raw response body. */
  readonly body: string;
  readonly retryAfterMs: number | null;
  readonly rateLimitRemaining: number | null;
  readonly rateLimitResetMs: number | null;
  readonly isSecondaryRateLimit: boolean;
  readonly isPrimaryRateLimit: boolean;

  constructor(
    status: number,
    body: string,
    meta: {
      retryAfterMs?: number | null;
      rateLimitRemaining?: number | null;
      rateLimitResetMs?: number | null;
    } = {},
  ) {
    super(`GitHub API error ${status}: ${describeGitHubErrorBody(body)}`);
    this.name = "GitHubApiError";
    this.status = status;
    this.body = body;
    this.retryAfterMs = meta.retryAfterMs ?? null;
    this.rateLimitRemaining = meta.rateLimitRemaining ?? null;
    this.rateLimitResetMs = meta.rateLimitResetMs ?? null;
    this.isSecondaryRateLimit =
      (status === 403 || status === 429) &&
      /secondary rate limit|exceeded a secondary rate limit|abuse detection/i.test(body);
    // A primary-quota exhaustion is a 403/429 with the remaining counter at 0
    // and no secondary marker — it must wait for the reset, not the 60s floor.
    this.isPrimaryRateLimit =
      (status === 403 || status === 429) &&
      this.rateLimitRemaining === 0 &&
      !this.isSecondaryRateLimit;
    // Preserve the prototype chain so `instanceof GitHubApiError` holds even
    // under down-level transpilation targets.
    Object.setPrototypeOf(this, GitHubApiError.prototype);
  }

  static fromResponse(res: Response, body: string): GitHubApiError {
    return new GitHubApiError(res.status, body, {
      retryAfterMs: parseRetryAfterMs(res.headers),
      rateLimitRemaining: parseIntHeader(res.headers, "x-ratelimit-remaining"),
      rateLimitResetMs: parseEpochSecondsToMs(res.headers, "x-ratelimit-reset"),
    });
  }
}

function parseRetryAfterMs(headers: Headers | undefined): number | null {
  const raw = headers?.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) ? Math.max(0, seconds) * 1000 : null;
}

function parseIntHeader(headers: Headers | undefined, name: string): number | null {
  const raw = headers?.get(name);
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseEpochSecondsToMs(headers: Headers | undefined, name: string): number | null {
  const seconds = parseIntHeader(headers, name);
  return seconds == null ? null : seconds * 1000;
}

/** Distinct GitHub failure classes, each of which needs a distinct retry policy. */
type GitHubFailureKind = "secondary_rate_limit" | "primary_rate_limit" | "auth" | "permission";

export interface GitHubFailure {
  kind: GitHubFailureKind;
  /** Server-directed wait (`Retry-After`), if present. */
  retryAfterMs: number | null;
  /** Primary-quota reset time (`x-ratelimit-reset`), if present. */
  resetAtMs: number | null;
}

/**
 * Classify a thrown error into the GitHub failure class that determines retry
 * policy, or `null` when it is NOT a GitHub block (transient 5xx, 404, 422,
 * network, or any non-GitHub error) — in which case callers keep their normal
 * fast-retry behavior. The deadline math (how long to wait) is the caller's
 * responsibility, since it depends on persisted attempt history.
 */
export function classifyGitHubFailure(err: unknown): GitHubFailure | null {
  if (!(err instanceof GitHubApiError)) return null;
  const { retryAfterMs, rateLimitResetMs: resetAtMs } = err;
  if (err.isSecondaryRateLimit) return { kind: "secondary_rate_limit", retryAfterMs, resetAtMs };
  if (err.isPrimaryRateLimit) return { kind: "primary_rate_limit", retryAfterMs, resetAtMs };
  // A 429 with no secondary marker / remaining counter is still a rate limit.
  if (err.status === 429) return { kind: "secondary_rate_limit", retryAfterMs, resetAtMs };
  if (err.status === 401) return { kind: "auth", retryAfterMs: null, resetAtMs: null };
  if (err.status === 403) return { kind: "permission", retryAfterMs: null, resetAtMs: null };
  return null;
}

export class GitHubPlatform implements GitPlatform {
  readonly type = "github" as const;
  private readonly token: string;

  constructor(token: string) {
    this.token = token;
  }

  private headers(json = false): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      "User-Agent": "Optio",
      Accept: "application/vnd.github.v3+json",
    };
    if (json) h["Content-Type"] = "application/json";
    return h;
  }

  private url(ri: RepoIdentifier, path: string): string {
    return githubRepoApiUrl(ri, path);
  }

  private async fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    // GETs revalidate with ETags: GitHub doesn't count a 304 against the
    // rate limit, so the PR watcher's 30s polls of unchanged PRs are free.
    const method = (init?.method ?? "GET").toUpperCase();
    const cacheKey =
      method === "GET" ? `${new Headers(init?.headers).get("authorization") ?? ""} ${url}` : null;
    const cached = cacheKey ? etagCache.get(cacheKey) : undefined;
    let reqInit = init;
    if (cached) {
      const headers = new Headers(init?.headers);
      headers.set("If-None-Match", cached.etag);
      reqInit = { ...init, headers };
    }
    const res = await fetch(url, { ...reqInit, redirect: "error" });
    if (res.redirected) throw new Error("Unexpected GitHub redirect");
    if (cached && res.status === 304) {
      etagCache.delete(cacheKey!);
      etagCache.set(cacheKey!, cached); // refresh LRU position
      return structuredClone(cached.data) as T;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw GitHubApiError.fromResponse(res, body);
    }
    const data = (await res.json()) as T;
    const etag = res.headers?.get("etag");
    if (cacheKey && etag) {
      etagCache.delete(cacheKey);
      etagCache.set(cacheKey, { etag, data });
      if (etagCache.size > ETAG_CACHE_MAX) {
        etagCache.delete(etagCache.keys().next().value!);
      }
    }
    return data;
  }

  // ── PR/MR reads ───────────────────────────────────────────────────────────

  async getPullRequest(ri: RepoIdentifier, number: number): Promise<PullRequest> {
    const data = await this.fetchJson<any>(this.url(ri, `/pulls/${number}`), {
      redirect: "error",
      headers: this.headers(),
    });
    return mapPr(data);
  }

  async listOpenPullRequests(
    ri: RepoIdentifier,
    opts?: { branch?: string; perPage?: number },
  ): Promise<PullRequest[]> {
    const params = new URLSearchParams({ state: "open" });
    if (opts?.perPage) params.set("per_page", String(opts.perPage));
    if (opts?.branch) params.set("head", `${ri.owner}:${opts.branch}`);
    const data = await this.fetchJson<any[]>(this.url(ri, `/pulls?${params}`), {
      headers: this.headers(),
    });
    return data.map(mapPr);
  }

  async findPullRequestsByHeadPrefix(ri: RepoIdentifier, prefix: string): Promise<PullRequest[]> {
    const out: PullRequest[] = [];
    // REST can only filter by an exact head; list open PRs (bounded) and filter.
    for (let page = 1; page <= 3; page++) {
      const params = new URLSearchParams({
        state: "open",
        per_page: "100",
        page: String(page),
        sort: "created",
        direction: "desc",
      });
      const data = await this.fetchJson<any[]>(this.url(ri, `/pulls?${params}`), {
        headers: this.headers(),
      });
      for (const d of data) {
        if (typeof d?.head?.ref === "string" && d.head.ref.startsWith(prefix)) out.push(mapPr(d));
      }
      if (data.length < 100) break;
    }
    return out;
  }

  /**
   * GitHub can grant Actions read access without Checks. Bound the fan-out
   * to one page of workflows and one job page for each of the first five.
   * Keep a labelled summary for any run whose jobs we cannot fully expand.
   */
  private async actionCheckDetails(ri: RepoIdentifier, sha: string): Promise<PrCheckDetails> {
    const init = {
      headers: this.headers(),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    } as const;
    const { workflow_runs: runs } = await this.fetchJson<{ workflow_runs: ActionRun[] }>(
      this.url(ri, `/actions/runs?head_sha=${sha}&per_page=100`),
      init,
    );
    const pages = await Promise.all(
      runs.slice(0, 5).map(async (run) => {
        // Always build a URL on the registered repo rather than following jobs_url.
        if (!Number.isSafeInteger(run.id) || run.id <= 0) return null;
        return this.fetchJson<{ jobs: ActionRun[]; total_count: number }>(
          this.url(ri, `/actions/runs/${run.id}/jobs?filter=latest&per_page=100`),
          init,
        ).catch(() => null);
      }),
    );

    const checks: PrCheckDetails["checks"] = [];
    let jobsShown = 0;
    for (const [i, run] of runs.entries()) {
      const page = pages[i];
      const name = run.name || `Run #${run.id}`;
      const jobs = page?.jobs ?? [];
      for (const job of jobs) {
        checks.push({
          name: `${name} / ${job.name || "Job"}`,
          status: runStatus(job),
          url: job.html_url,
        });
        jobsShown++;
      }
      if (!jobs.length || !page || jobs.length < page.total_count) {
        checks.push({ name: `Workflow · ${name}`, status: runStatus(run), url: run.html_url });
      }
    }
    // Even a complete Actions response can omit third-party check runs.
    return { checks, partial: true, workflowsOnly: runs.length > 0 && jobsShown === 0 };
  }

  /** Include commit status contexts (external CI) alongside native check runs. */
  async getCheckDetails(
    ri: RepoIdentifier,
    commitSha: string,
    forMerge = false,
  ): Promise<PrCheckDetails> {
    const sha = encodeURIComponent(commitSha);
    const read = async (path: string, key: "check_runs" | "statuses"): Promise<PrCheckDetails> => {
      const checks: PrCheckDetails["checks"] = [];
      let expectedCount: number | undefined;
      let aggregateState: string | undefined;
      const seen = new Set<string | number>();
      for (let page = 1; page <= 5; page++) {
        const url = this.url(
          ri,
          `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
        );
        const data = await this.fetchJson<any>(url, {
          headers: this.headers(),
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        });
        const rows = data[key];
        if (forMerge) {
          expectedCount ??= data.total_count;
          if (key === "statuses") aggregateState ??= data.state;
          if (
            !Number.isSafeInteger(expectedCount) ||
            expectedCount !== data.total_count ||
            !Array.isArray(rows) ||
            checks.length + rows.length > data.total_count ||
            (data.sha !== undefined && data.sha !== commitSha) ||
            (data.repository?.full_name !== undefined &&
              data.repository.full_name.toLowerCase() !== `${ri.owner}/${ri.repo}`.toLowerCase()) ||
            (key === "statuses" && aggregateState !== data.state)
          ) {
            throw new Error("Incomplete or unsuccessful GitHub check data");
          }
        }
        for (const r of rows) {
          if (forMerge) {
            // A page can move while we are reading it. A repeated context or
            // check ID is evidence that another check may have been missed.
            const id = key === "statuses" ? r.context?.toLowerCase() : r.id;
            if (
              (id !== undefined && seen.has(id)) ||
              (key === "statuses" &&
                (!id || !["success", "pending", "failure", "error"].includes(r.state))) ||
              (key === "check_runs" &&
                ((r.status !== "completed" && !pendingStatuses.has(r.status)) ||
                  (r.head_sha !== undefined && r.head_sha !== commitSha)))
            ) {
              throw new Error("Inconsistent GitHub CI results");
            }
            if (id !== undefined) seen.add(id);
          }
          checks.push(
            key === "statuses"
              ? {
                  name: r.context,
                  status: r.state,
                  url: r.target_url,
                }
              : {
                  name: r.name ?? "Check",
                  status: runStatus(r),
                  url: r.html_url,
                },
          );
        }
        if (checks.length >= data.total_count || rows.length < 100) {
          if (aggregateState !== undefined) {
            const observed = checks.some((c) => c.status === "failure" || c.status === "error")
              ? "failure"
              : !checks.length || checks.some((c) => c.status === "pending")
                ? "pending"
                : "success";
            if (aggregateState !== observed)
              throw new Error("GitHub status contexts changed during pagination");
          }
          return { checks, partial: checks.length < data.total_count };
        }
      }
      return { checks, partial: true };
    };

    const [runs, statuses] = await Promise.allSettled([
      read(`/commits/${sha}/check-runs?filter=latest`, "check_runs").catch(async (err) => {
        if (
          forMerge ||
          !(err instanceof GitHubApiError) ||
          err.status !== 403 ||
          err.isPrimaryRateLimit ||
          err.isSecondaryRateLimit ||
          err.retryAfterMs !== null
        )
          throw err;
        return this.actionCheckDetails(ri, sha);
      }),
      read(`/commits/${sha}/status`, "statuses"),
    ]);
    const native = runs.status === "fulfilled" ? runs.value : null;
    const external = statuses.status === "fulfilled" ? statuses.value : null;
    const checks = [...(native?.checks ?? []), ...(external?.checks ?? [])];
    if ((!native || !external) && !checks.length) throw new Error("Could not read CI checks");
    return {
      checks,
      partial: !native || !external || native.partial || external.partial,
      workflowsOnly: native?.workflowsOnly,
    };
  }

  async getCIChecks(
    ri: RepoIdentifier,
    commitSha: string,
    options?: { forMerge: boolean },
  ): Promise<CICheck[]> {
    if (options?.forMerge) {
      const details = await this.getCheckDetails(ri, commitSha, true);
      if (details.partial || details.workflowsOnly)
        throw new Error("Cannot confirm all GitHub checks");
      return details.checks.map(({ name, status }): CICheck => {
        if (pendingStatuses.has(status)) return { name, status: "in_progress", conclusion: null };
        const conclusion =
          status === "success" || status === "neutral" || status === "skipped" ? status : "failure";
        return { name, status: "completed", conclusion };
      });
    }
    // The default first page only contains 30 checks. A later failure
    // matters as much as the first one, and a partial read cannot pass.
    const checks: CICheck[] = [];
    let path = `/commits/${commitSha}/check-runs`;
    type RunsKey = "check_runs" | "workflow_runs";
    let key: RunsKey = "check_runs";
    for (let page = 1; page <= 20; page++) {
      const suffix = page === 1 ? "" : `${path.includes("?") ? "&" : "?"}page=${page}`;
      const read = () =>
        this.fetchJson<{ total_count?: number } & Partial<Record<RunsKey, CICheck[]>>>(
          this.url(ri, path + suffix),
          { headers: this.headers(), redirect: "error" },
        );
      const data = await read().catch((err) => {
        // Fine-grained tokens can require the Actions read fallback.
        if (page !== 1 || !(err instanceof GitHubApiError && PAT_FORBIDDEN.test(err.body)))
          throw err;
        path = `/actions/runs?head_sha=${commitSha}&per_page=100`;
        key = "workflow_runs";
        return read();
      });
      const runs = data[key];
      if (!Array.isArray(runs)) throw new Error("GitHub CI checks missing");
      for (const r of runs)
        checks.push({
          name: r.name ?? "",
          status: r.status ?? "queued",
          conclusion: r.conclusion ?? null,
        });
      if (data.total_count === undefined || checks.length >= data.total_count) return checks;
      if (!runs.length) break;
    }
    throw new Error("GitHub CI pagination incomplete");
  }

  async canApprove(ri: RepoIdentifier, review: Review): Promise<boolean> {
    if (!review.authorId || !review.author || review.author === "unknown") return false;
    const { permission, user } = await this.fetchJson<{
      permission: string;
      user?: { id: number; login: string };
    }>(this.url(ri, `/collaborators/${encodeURIComponent(review.author)}/permission`), {
      headers: this.headers(),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    // GitHub maps maintain to write and triage to read. A recycled login
    // must not lend its current permissions to someone else's old review.
    return (
      (permission === "write" || permission === "admin") &&
      !!user &&
      Number.isSafeInteger(user.id) &&
      user.id > 0 &&
      String(user.id) === review.authorId &&
      user.login.toLowerCase() === review.author.toLowerCase()
    );
  }

  async getReviews(ri: RepoIdentifier, prNumber: number): Promise<Review[]> {
    // A later page can revoke an earlier approval. Never return a partial list.
    const reviews: Review[] = [];
    for (let page = 1; page <= 20; page++) {
      const data = await this.fetchJson<any[]>(
        this.url(ri, `/pulls/${prNumber}/reviews?per_page=100&page=${page}`),
        {
          redirect: "error",
          headers: this.headers(),
        },
      );
      for (const r of data) {
        if (r.state === "PENDING") continue;
        reviews.push({
          author: r.user?.login ?? "unknown",
          ...(r.id != null ? { id: String(r.id) } : {}),
          authorId: Number.isSafeInteger(r.user?.id) ? String(r.user.id) : undefined,
          commitId: typeof r.commit_id === "string" ? r.commit_id : undefined,
          state: r.state,
          body: r.body ?? "",
        });
      }
      if (data.length < 100) return reviews;
    }
    throw new Error("GitHub review pagination incomplete");
  }

  async getInlineComments(ri: RepoIdentifier, prNumber: number): Promise<InlineComment[]> {
    const data = await this.fetchJson<any[]>(
      this.url(ri, `/pulls/${prNumber}/comments?per_page=50`),
      { headers: this.headers() },
    );
    return data.map((c: any) => ({
      author: c.user?.login ?? "unknown",
      path: c.path ?? "",
      line: c.line ?? null,
      body: c.body ?? "",
      createdAt: c.created_at ?? "",
    }));
  }

  async getIssueComments(ri: RepoIdentifier, issueOrPrNumber: number): Promise<IssueComment[]> {
    const data = await this.fetchJson<any[]>(
      this.url(ri, `/issues/${issueOrPrNumber}/comments?per_page=30`),
      { headers: this.headers() },
    );
    return data.map((c: any) => ({
      author: c.user?.login ?? "unknown",
      body: c.body ?? "",
      createdAt: c.created_at ?? "",
    }));
  }

  // ── PR/MR writes ──────────────────────────────────────────────────────────

  async mergePullRequest(
    ri: RepoIdentifier,
    prNumber: number,
    method: "merge" | "squash" | "rebase",
    expectedHeadSha?: string,
  ): Promise<void> {
    await this.fetchJson(this.url(ri, `/pulls/${prNumber}/merge`), {
      method: "PUT",
      redirect: "error",
      headers: this.headers(true),
      body: JSON.stringify({ merge_method: method, sha: expectedHeadSha }),
    });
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
    const payload: any = { event: review.event, body: review.body };
    if (review.comments?.length) {
      payload.comments = review.comments.map((c) => ({
        path: c.path,
        body: c.body,
        ...(c.line ? { line: c.line } : { position: 1 }),
        ...(c.side ? { side: c.side } : {}),
      }));
    }
    const data = await this.fetchJson<any>(this.url(ri, `/pulls/${prNumber}/reviews`), {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REVIEW_REQUEST_TIMEOUT_MS),
    });
    return { url: data.html_url ?? "" };
  }

  /** GraphQL answers an App installation's token too, which `/user` refuses. */
  async postingAccount(ri: RepoIdentifier): Promise<string | null> {
    const res = await this.fetchJson<{ data?: { viewer?: { login?: string } } }>(
      githubGraphqlUrl(ri.apiBaseUrl),
      {
        method: "POST",
        headers: this.headers(true),
        body: JSON.stringify({ query: "{ viewer { login } }" }),
        signal: AbortSignal.timeout(REVIEW_REQUEST_TIMEOUT_MS),
      },
    );
    return res.data?.viewer?.login ?? null;
  }

  async findPostedReview(
    ri: RepoIdentifier,
    prNumber: number,
    sent: {
      event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
      body: string;
      since: Date;
      account: string | null;
    },
  ): Promise<{ url: string; sure: boolean } | null> {
    const state = {
      APPROVE: "APPROVED",
      REQUEST_CHANGES: "CHANGES_REQUESTED",
      COMMENT: "COMMENTED",
    }[sent.event];
    const signal = AbortSignal.timeout(REVIEW_REQUEST_TIMEOUT_MS);
    const account = sent.account?.toLowerCase() ?? null;
    const authorOf = (r: any): string | null => {
      const login: string | undefined = r.user?.login?.toLowerCase();
      // A name that is ours but for an App's suffix proves nothing either way.
      if (!login || login === `${account}[bot]` || account === `${login}[bot]`) return null;
      return login;
    };
    const found: { url: string; author: string | null }[] = [];
    // Oldest first, so it is on the last page.
    for (let page = 1; page <= 20; page++) {
      const data = await this.fetchJson<any[]>(
        this.url(ri, `/pulls/${prNumber}/reviews?per_page=100&page=${page}`),
        { headers: this.headers(), signal },
      );
      for (const r of data)
        if (r.state === state && isPostedReview({ body: r.body, at: r.submitted_at }, sent))
          found.push({ url: r.html_url ?? "", author: authorOf(r) });
      if (data.length < 100) return oursAmong(found, account);
    }
    throw new Error("GitHub review pagination incomplete");
  }

  // ── Issue reads/writes ────────────────────────────────────────────────────

  async getIssue(ri: RepoIdentifier, number: number): Promise<Issue> {
    const i = await this.fetchJson<any>(this.url(ri, `/issues/${number}`), {
      headers: this.headers(),
    });
    return {
      id: i.id,
      number: i.number,
      title: i.title ?? "",
      body: i.body ?? "",
      state: i.state ?? "",
      url: i.html_url ?? "",
      labels: (i.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)),
      author: i.user?.login ?? "",
      assignee: i.assignee?.login ?? null,
      isPullRequest: !!i.pull_request,
      createdAt: i.created_at ?? "",
      updatedAt: i.updated_at ?? "",
    };
  }

  async listIssues(
    ri: RepoIdentifier,
    opts?: { state?: string; perPage?: number; labels?: string },
  ): Promise<Issue[]> {
    const params = new URLSearchParams({
      state: opts?.state ?? "open",
      per_page: String(opts?.perPage ?? 50),
      sort: "updated",
      direction: "desc",
    });
    if (opts?.labels) params.set("labels", opts.labels);
    const data = await this.fetchJson<any[]>(this.url(ri, `/issues?${params}`), {
      headers: this.headers(),
    });
    return data.map((i: any) => ({
      id: i.id,
      number: i.number,
      title: i.title ?? "",
      body: i.body ?? "",
      state: i.state ?? "",
      url: i.html_url ?? "",
      labels: (i.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)),
      author: i.user?.login ?? "",
      assignee: i.assignee?.login ?? null,
      isPullRequest: !!i.pull_request,
      createdAt: i.created_at ?? "",
      updatedAt: i.updated_at ?? "",
    }));
  }

  async createLabel(
    ri: RepoIdentifier,
    label: { name: string; color: string; description?: string },
  ): Promise<void> {
    // Ignore 422 (label already exists)
    const res = await fetch(this.url(ri, "/labels"), {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify(label),
    });
    if (!res.ok && res.status !== 422) {
      const body = await res.text().catch(() => "");
      throw GitHubApiError.fromResponse(res, body);
    }
  }

  async addLabelsToIssue(ri: RepoIdentifier, issueNumber: number, labels: string[]): Promise<void> {
    await this.fetchJson(this.url(ri, `/issues/${issueNumber}/labels`), {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify({ labels }),
    });
  }

  async createIssueComment(ri: RepoIdentifier, issueNumber: number, body: string): Promise<void> {
    await this.fetchJson(this.url(ri, `/issues/${issueNumber}/comments`), {
      method: "POST",
      headers: this.headers(true),
      body: JSON.stringify({ body }),
    });
  }

  async closeIssue(ri: RepoIdentifier, issueNumber: number): Promise<void> {
    await this.fetchJson(this.url(ri, `/issues/${issueNumber}`), {
      method: "PATCH",
      headers: this.headers(true),
      body: JSON.stringify({ state: "closed", state_reason: "completed" }),
    });
  }

  // ── Repo reads ────────────────────────────────────────────────────────────

  async getRepoMetadata(ri: RepoIdentifier): Promise<RepoMetadata> {
    const data = await this.fetchJson<any>(this.url(ri, ""), {
      headers: this.headers(),
    });
    return {
      fullName: data.full_name ?? `${ri.owner}/${ri.repo}`,
      defaultBranch: data.default_branch ?? "main",
      isPrivate: data.private ?? false,
    };
  }

  async listRepoContents(ri: RepoIdentifier, path = ""): Promise<RepoContent[]> {
    const data = await this.fetchJson<any[]>(this.url(ri, `/contents/${path}`), {
      headers: this.headers(),
    });
    return data.map((item: any) => ({
      name: item.name ?? "",
      type: item.type === "dir" ? "dir" : "file",
    }));
  }
  async hasBranch(ri: RepoIdentifier, branch: string): Promise<boolean> {
    try {
      // A renamed branch redirects, which fetchJson refuses: not this one.
      await this.fetchJson(this.url(ri, `/git/ref/heads/${encodeRefPath(branch)}`), {
        headers: this.headers(),
      });
      return true;
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 404) return false;
      throw err;
    }
  }

  async listBranches(
    ri: RepoIdentifier,
    opts?: { search?: string; perPage?: number },
  ): Promise<Branch[]> {
    // REST lists branches alphabetically with no search: page through them
    // (bounded) and filter here; the default branch comes from the repo.
    const limit = Math.min(opts?.perPage ?? 100, 100);
    const search = opts?.search?.trim();
    const names: string[] = [];
    for (let page = 1; page <= 3; page++) {
      const data = await this.fetchJson<any[]>(
        this.url(ri, `/branches?per_page=100&page=${page}`),
        { headers: this.headers() },
      );
      for (const b of data) {
        if (typeof b?.name === "string" && b.name) names.push(b.name);
      }
      const enough = filterBranches(
        names.map((name) => ({ name, default: false })),
        search,
      ).length;
      if (data.length < 100 || enough >= limit) break;
    }
    const { defaultBranch } = await this.getRepoMetadata(ri);
    return defaultBranchFirst(
      filterBranches(
        names.map((name) => ({ name, default: name === defaultBranch })),
        search,
      ),
    ).slice(0, limit);
  }

  /**
   * The repos this token reaches (an App installation's, else the user's
   * own, collaborator and organization repos), through the same scan the
   * Add repository picker uses (github-repo-browse-service.ts).
   */

  async browseRepositories(
    query: string,
    _at: PlatformLocation,
    opts?: { perPage?: number },
  ): Promise<BrowsableRepository[]> {
    const { repos } = await browseGitHubRepos(this.token, {
      q: query.trim() || undefined,
      perPage: opts?.perPage ?? 50,
    });
    return repos;
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** A branch name in a URL path: its slashes stay. */
const encodeRefPath = (ref: string) => ref.split("/").map(encodeURIComponent).join("/");

function mapPr(data: any): PullRequest {
  return {
    number: data.number,
    title: data.title ?? "",
    body: data.body ?? "",
    state: data.state === "open" ? "open" : "closed",
    merged: data.merged ?? false,
    mergeable: data.mergeable ?? null,
    draft: data.draft ?? false,
    headSha: data.head?.sha ?? "",
    baseBranch: data.base?.ref ?? "",
    baseRepo: data.base?.repo?.full_name,
    baseRepoId: data.base?.repo?.id === undefined ? undefined : String(data.base.repo.id),
    headBranch: data.head?.ref ?? undefined,
    headRepo: data.head?.repo?.full_name ?? undefined,
    url: data.html_url ?? "",
    author: data.user?.login ?? "",
    assignees: (data.assignees ?? []).map((a: any) => a.login ?? ""),
    labels: (data.labels ?? []).map((l: any) => (typeof l === "string" ? l : (l.name ?? ""))),
    createdAt: data.created_at ?? "",
    updatedAt: data.updated_at ?? "",
  };
}
