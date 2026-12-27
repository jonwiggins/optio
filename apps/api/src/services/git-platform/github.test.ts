import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  GitHubPlatform,
  GitHubApiError,
  classifyGitHubFailure,
  describeGitHubErrorBody,
} from "./github.js";
import { classifyError, type RepoIdentifier } from "@optio/shared";

const ri: RepoIdentifier = {
  platform: "github",
  host: "github.com",
  owner: "acme",
  repo: "widgets",
  apiBaseUrl: "https://api.github.com",
};

const mockFetch = vi.fn();

describe("GitHubPlatform", () => {
  let platform: GitHubPlatform;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as any;
    platform = new GitHubPlatform("ghp_test123");
    mockFetch.mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockJsonResponse(data: any, ok = true, status = 200) {
    mockFetch.mockResolvedValueOnce({
      ok,
      status,
      json: () => Promise.resolve(data),
      text: () => Promise.resolve(JSON.stringify(data)),
    });
  }

  it("has type github", () => {
    expect(platform.type).toBe("github");
  });

  it("uses the configured GitHub Enterprise origin for repository metadata", async () => {
    vi.stubEnv("OPTIO_GITHUB_HOSTS", "git.example.test:8443");
    try {
      mockJsonResponse({ full_name: "acme/widgets" });
      await platform.getRepoMetadata({
        ...ri,
        host: "git.example.test:8443",
        apiBaseUrl: "https://git.example.test:8443/api/v3",
      });
      expect(mockFetch).toHaveBeenCalledWith(
        "https://git.example.test:8443/api/v3/repos/acme/widgets",
        expect.objectContaining({ redirect: "error" }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe("getCheckDetails", () => {
    it("lists latest check runs and external status contexts on the same SHA, with pagination", async () => {
      const queued = { name: "Tests", status: "queued" };
      mockJsonResponse({ total_count: 101, check_runs: Array(100).fill(queued) });
      mockJsonResponse({
        total_count: 1,
        statuses: [
          { context: "deploy", state: "pending", target_url: "https://preview.example.org" },
        ],
      });
      mockJsonResponse({
        total_count: 101,
        check_runs: [
          {
            name: "Build",
            status: "completed",
            conclusion: "cancelled",
            html_url: "https://github.com/acme/widgets/runs/1",
          },
        ],
      });
      const details = await platform.getCheckDetails(ri, "abc");
      expect(details.partial).toBe(false);
      expect(details.checks).toHaveLength(102);
      expect(details.checks[0]).toEqual(queued);
      expect(details.checks.slice(-2)).toEqual([
        { name: "Build", status: "cancelled", url: "https://github.com/acme/widgets/runs/1" },
        { name: "deploy", status: "pending", url: "https://preview.example.org" },
      ]);
      expect(mockFetch.mock.calls[0][0]).toContain("/commits/abc/check-runs?filter=latest");
      expect(mockFetch.mock.calls[1][0]).toContain("/commits/abc/status?");
      expect(mockFetch.mock.calls[2][0]).toContain("page=2");
    });

    it("flags workflow-only access and unavailable status contexts", async () => {
      mockJsonResponse({ message: "Resource not accessible by personal access token" }, false, 403);
      mockJsonResponse({}, false, 403);
      mockJsonResponse({
        total_count: 1,
        workflow_runs: [{ id: 17, name: "CI", status: "in_progress" }],
      });
      mockJsonResponse({}, false, 403);
      await expect(platform.getCheckDetails(ri, "abc")).resolves.toEqual({
        partial: true,
        workflowsOnly: true,
        checks: [{ name: "Workflow · CI", status: "in_progress" }],
      });
      expect(mockFetch.mock.calls[2][0]).toContain("/actions/runs?head_sha=abc");
    });

    it("shows individual Actions jobs when Checks is forbidden, preserving external statuses", async () => {
      const link = "https://github.com/acme/widgets/actions/runs/33/job/8";
      mockJsonResponse({ message: "Resource not accessible by integration" }, false, 403);
      mockJsonResponse({ total_count: 1, statuses: [{ context: "Preview", state: "pending" }] });
      mockJsonResponse({
        workflow_runs: [
          { id: 33, name: "CI", status: "in_progress", jobs_url: "https://external.example/jobs" },
        ],
      });
      mockJsonResponse({
        total_count: 2,
        jobs: [
          { name: "Build", status: "completed", conclusion: "success", html_url: link },
          { name: "Test", status: "queued" },
        ],
      });
      expect(await platform.getCheckDetails(ri, "abc")).toEqual({
        partial: true,
        workflowsOnly: false,
        checks: [
          { name: "CI / Build", status: "success", url: link },
          { name: "CI / Test", status: "queued" },
          { name: "Preview", status: "pending" },
        ],
      });
      expect(mockFetch).toHaveBeenCalledTimes(4);
      expect(mockFetch.mock.calls[3][0]).toBe(
        "https://api.github.com/repos/acme/widgets/actions/runs/33/jobs?filter=latest&per_page=100",
      );
    });

    it("bounds Actions reads and keeps summaries for incomplete, empty, failed and unexpanded job lists", async () => {
      mockJsonResponse({}, false, 403);
      mockJsonResponse({ total_count: 0, statuses: [] });
      mockJsonResponse({
        workflow_runs: Array.from({ length: 6 }, (_, i) => ({
          id: i + 1,
          name: `Run ${i + 1}`,
          status: "completed",
          conclusion: "failure",
        })),
      });
      mockJsonResponse({ total_count: 2, jobs: [{ name: "Visible", status: "in_progress" }] });
      mockJsonResponse({ total_count: 0, jobs: [] });
      mockJsonResponse({}, false, 403);
      mockJsonResponse({}, false, 500);
      mockJsonResponse({
        total_count: 1,
        jobs: [{ name: "Lint", status: "completed", conclusion: "failure" }],
      });
      const result = await platform.getCheckDetails(ri, "abc");
      expect(result.partial).toBe(true);
      expect(result.workflowsOnly).toBe(false);
      expect(result.checks.map((c) => c.name)).toEqual([
        "Run 1 / Visible",
        "Workflow · Run 1",
        "Workflow · Run 2",
        "Workflow · Run 3",
        "Workflow · Run 4",
        "Run 5 / Lint",
        "Workflow · Run 6",
      ]);
      expect(mockFetch).toHaveBeenCalledTimes(8);
    });

    it("does not fan out on rate-limit responses or construct job paths from invalid run ids", async () => {
      mockJsonResponse({ message: "secondary rate limit" }, false, 403);
      mockJsonResponse({ total_count: 1, statuses: [{ context: "lint", state: "success" }] });
      const result = await platform.getCheckDetails(ri, "abc");
      expect(result.partial).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      mockJsonResponse({}, false, 403);
      mockJsonResponse({ total_count: 0, statuses: [] });
      mockJsonResponse({ workflow_runs: [{ id: "invalid", name: "CI", status: "queued" }] });
      const fallback = await platform.getCheckDetails(ri, "abc");
      expect(fallback.workflowsOnly).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(5);
    });

    it("flags a capped page and never reports an unreadable list as empty", async () => {
      const page = {
        total_count: 501,
        check_runs: Array(100).fill({ name: "job", status: "queued" }),
      };
      mockJsonResponse(page);
      mockJsonResponse({ total_count: 0, statuses: [] });
      for (let n = 1; n < 5; n++) mockJsonResponse(page);
      const details = await platform.getCheckDetails(ri, "abc");
      expect(details.partial).toBe(true);
      expect(details.checks).toHaveLength(500);
      mockJsonResponse({}, false, 403);
      mockJsonResponse({ total_count: 0, statuses: [] });
      mockJsonResponse({}, false, 403);
      await expect(platform.getCheckDetails(ri, "abc")).rejects.toThrow("Could not read");
    });
  });

  describe("findPullRequestsByHeadPrefix", () => {
    it("lists open PRs and keeps those whose head branch has the prefix", async () => {
      mockJsonResponse([
        {
          number: 1,
          head: { ref: "optio/task-abc", repo: { full_name: "acme/widgets" } },
          html_url: "u1",
        },
        {
          number: 2,
          head: { ref: "optio/task-abc-docs", repo: { full_name: "fork/widgets" } },
          html_url: "u2",
        },
        { number: 3, head: { ref: "feature/x" }, html_url: "u3" },
      ]);
      const prs = await platform.findPullRequestsByHeadPrefix(ri, "optio/task-abc");
      expect(prs.map((p) => [p.number, p.headBranch, p.headRepo])).toEqual([
        [1, "optio/task-abc", "acme/widgets"],
        [2, "optio/task-abc-docs", "fork/widgets"],
      ]);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toContain(
        "/repos/acme/widgets/pulls?state=open&per_page=100",
      );
    });
  });

  describe("ETag revalidation", () => {
    it("sends If-None-Match and serves a 304 from the cache", async () => {
      const prBody = {
        number: 7,
        state: "open",
        head: { sha: "s1" },
        base: { ref: "main" },
        labels: [],
        assignees: [],
      };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"v1"' }),
        json: async () => prBody,
      });
      const first = await platform.getPullRequest(ri, 7);
      mockFetch.mockResolvedValueOnce({ ok: false, status: 304, headers: new Headers() });
      const second = await platform.getPullRequest(ri, 7);
      const init = mockFetch.mock.calls[1][1] as RequestInit;
      expect(new Headers(init.headers).get("If-None-Match")).toBe('"v1"');
      expect(second).toEqual(first);
    });
  });

  describe("getPullRequest", () => {
    it("fetches PR and maps response", async () => {
      mockJsonResponse({
        number: 42,
        title: "Fix bug",
        body: "Fixes #1",
        state: "open",
        merged: false,
        mergeable: true,
        draft: false,
        head: { sha: "abc123" },
        base: { ref: "main" },
        html_url: "https://github.com/acme/widgets/pull/42",
        user: { login: "alice" },
        assignees: [],
        labels: [{ name: "bug" }],
        created_at: "2024-01-01",
        updated_at: "2024-01-02",
      });

      const pr = await platform.getPullRequest(ri, 42);

      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/acme/widgets/pulls/42",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer ghp_test123",
            "User-Agent": "Optio",
          }),
        }),
      );
      expect(pr.number).toBe(42);
      expect(pr.title).toBe("Fix bug");
      expect(pr.headSha).toBe("abc123");
      expect(pr.merged).toBe(false);
      expect(pr.labels).toEqual(["bug"]);
    });
  });

  describe("getCIChecks", () => {
    it("fetches check runs and maps response", async () => {
      mockJsonResponse({
        check_runs: [
          { name: "build", status: "completed", conclusion: "success" },
          { name: "lint", status: "in_progress", conclusion: null },
        ],
      });

      const checks = await platform.getCIChecks(ri, "abc123");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/acme/widgets/commits/abc123/check-runs",
        expect.any(Object),
      );
      expect(checks).toEqual([
        { name: "build", status: "completed", conclusion: "success" },
        { name: "lint", status: "in_progress", conclusion: null },
      ]);
    });

    it("includes failures after the first page and rejects incomplete reads", async () => {
      const first = {
        total_count: 31,
        check_runs: Array(30).fill({ name: "build", status: "completed", conclusion: "success" }),
      };
      mockJsonResponse(first);
      mockJsonResponse({
        total_count: 31,
        check_runs: [{ name: "test", status: "completed", conclusion: "failure" }],
      });
      const checks = await platform.getCIChecks(ri, "abc123");
      expect(checks.at(-1)?.conclusion).toBe("failure");
      expect(mockFetch).toHaveBeenLastCalledWith(
        expect.stringContaining("check-runs?page=2"),
        expect.any(Object),
      );
      mockJsonResponse(first);
      mockJsonResponse({ total_count: 31, check_runs: [] });
      await expect(platform.getCIChecks(ri, "abc123")).rejects.toThrow("pagination incomplete");
    });

    it("falls back to workflow runs when the token cannot read check runs", async () => {
      mockJsonResponse({ message: "Resource not accessible by personal access token" }, false, 403);
      mockJsonResponse({
        workflow_runs: [{ name: "CI", status: "completed", conclusion: "failure" }],
      });

      const checks = await platform.getCIChecks(ri, "abc123");

      expect(mockFetch).toHaveBeenLastCalledWith(
        "https://api.github.com/repos/acme/widgets/actions/runs?head_sha=abc123&per_page=100",
        expect.any(Object),
      );
      expect(checks).toEqual([{ name: "CI", status: "completed", conclusion: "failure" }]);
    });

    it("does not fall back on other 403s", async () => {
      mockJsonResponse({ message: "You have exceeded a secondary rate limit" }, false, 403);

      await expect(platform.getCIChecks(ri, "abc123")).rejects.toThrow(/secondary rate limit/);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("getReviews", () => {
    it("reads later pages including changes requested after approval", async () => {
      const reviewer = { id: 123, login: "bob" };
      mockJsonResponse(Array(100).fill({ user: reviewer, commit_id: "head", state: "APPROVED" }));
      mockJsonResponse([
        { user: reviewer, commit_id: "head", state: "CHANGES_REQUESTED", body: "Please fix" },
      ]);
      const reviews = await platform.getReviews(ri, 42);
      expect(reviews).toHaveLength(101);
      expect(reviews.at(-1)).toMatchObject({
        authorId: "123",
        commitId: "head",
        state: "CHANGES_REQUESTED",
      });
      expect(mockFetch.mock.calls[1][0]).toContain("page=2");
    });
    it("never returns partial approvals after a later page fails", async () => {
      mockJsonResponse(
        Array(100).fill({ user: { login: "alice" }, commit_id: "head", state: "APPROVED" }),
      );
      mockJsonResponse({ message: "outage" }, false, 503);
      await expect(platform.getReviews(ri, 42)).rejects.toThrow();
    });
    it("maps the provider review id", async () => {
      mockJsonResponse([
        { id: 9007199254, user: { login: "carol" }, state: "CHANGES_REQUESTED", body: "Fix" },
      ]);

      const [review] = await platform.getReviews(ri, 42);

      expect(review).toMatchObject({ id: "9007199254", author: "carol" });
    });
    it("fetches reviews and maps response", async () => {
      mockJsonResponse([
        { user: { login: "bob" }, state: "APPROVED", body: "LGTM" },
        { user: { login: "carol" }, state: "CHANGES_REQUESTED", body: "Fix tests" },
      ]);

      const reviews = await platform.getReviews(ri, 42);

      expect(reviews).toEqual([
        { author: "bob", state: "APPROVED", body: "LGTM" },
        { author: "carol", state: "CHANGES_REQUESTED", body: "Fix tests" },
      ]);
    });
  });

  describe("mergePullRequest", () => {
    it("guards an automatic merge with the checked head SHA", async () => {
      mockJsonResponse({ merged: true });
      await platform.mergePullRequest(ri, 42, "squash", "checked-head");
      expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
        merge_method: "squash",
        sha: "checked-head",
      });
    });

    it("sends PUT with merge method", async () => {
      mockJsonResponse({ merged: true });

      await platform.mergePullRequest(ri, 42, "squash");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/acme/widgets/pulls/42/merge",
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ merge_method: "squash" }),
        }),
      );
    });
  });

  describe("submitReview", () => {
    it("submits review with inline comments", async () => {
      mockJsonResponse({ html_url: "https://github.com/acme/widgets/pull/42#pullrequestreview-1" });

      const result = await platform.submitReview(ri, 42, {
        event: "REQUEST_CHANGES",
        body: "Please fix",
        comments: [{ path: "src/index.ts", line: 10, body: "Bug here" }],
      });

      const call = mockFetch.mock.calls[0];
      expect(call[0]).toBe("https://api.github.com/repos/acme/widgets/pulls/42/reviews");
      const payload = JSON.parse(call[1].body);
      expect(payload.event).toBe("REQUEST_CHANGES");
      expect(payload.comments).toHaveLength(1);
      expect(payload.comments[0].path).toBe("src/index.ts");
      expect(result.url).toContain("pullrequestreview");
      expect(call[1].signal).toBeInstanceOf(AbortSignal);
    });
  });

  describe("a review it got no answer for", () => {
    const since = new Date("2026-01-01T10:00:00Z");
    const review = (over: object = {}) => ({
      state: "COMMENTED",
      body: "Fine\r\nas is",
      submitted_at: "2026-01-01T10:00:05Z",
      html_url: "https://github.com/acme/widgets/pull/42#r1",
      user: { login: "Optio-App[bot]" },
      ...over,
    });
    const find = (account: string | null = "optio-app[bot]") =>
      platform.findPostedReview(ri, 42, {
        event: "COMMENT",
        body: "Fine\nas is",
        since,
        account,
      });

    it("is found by its text, verdict and time", async () => {
      const url = "https://github.com/acme/widgets/pull/42#r1";
      mockJsonResponse([review()]);
      expect(await find()).toEqual({ url, sure: true });
      for (const over of [
        { submitted_at: "2026-01-01T09:00:00Z" },
        { state: "APPROVED" },
        { body: "Else" },
      ]) {
        mockJsonResponse([review(over)]);
        expect(await find()).toBeNull();
      }
    });

    it("isn't someone else's with the same text, and isn't sure when it can't tell", async () => {
      mockJsonResponse([review({ user: { login: "stranger" } })]);
      expect(await find()).toBeNull();
      mockJsonResponse([review({ user: { login: "stranger" } }), review()]);
      expect((await find())?.sure).toBe(true);
      for (const [user, account] of [
        [{ login: "stranger" }, null],
        [null, "optio-app[bot]"],
        [{ login: "optio-app" }, "optio-app[bot]"],
      ] as const) {
        mockJsonResponse([review({ user })]);
        expect((await find(account))?.sure).toBe(false);
      }
    });

    it("is looked for on every page, and never called missing when some weren't read", async () => {
      const page = Array.from({ length: 100 }, () => review({ body: "Else" }));
      mockJsonResponse(page);
      mockJsonResponse([review()]);
      expect((await find())?.sure).toBe(true);
      for (let i = 0; i < 20; i++) mockJsonResponse(page);
      await expect(find()).rejects.toThrow("incomplete");
    });

    it("is posted as whoever the token belongs to, an App's included", async () => {
      mockJsonResponse({ data: { viewer: { login: "optio-app[bot]" } } });
      expect(await platform.postingAccount(ri)).toBe("optio-app[bot]");
      expect(mockFetch.mock.calls.at(-1)![0]).toBe("https://api.github.com/graphql");
    });
  });

  describe("listIssues", () => {
    it("fetches issues and maps response", async () => {
      mockJsonResponse([
        {
          id: 1,
          number: 10,
          title: "Bug",
          body: "broken",
          state: "open",
          html_url: "https://github.com/acme/widgets/issues/10",
          labels: [{ name: "bug" }],
          user: { login: "alice" },
          assignee: null,
          pull_request: undefined,
          created_at: "2024-01-01",
          updated_at: "2024-01-02",
        },
      ]);

      const issues = await platform.listIssues(ri, { state: "open" });

      expect(issues).toHaveLength(1);
      expect(issues[0].number).toBe(10);
      expect(issues[0].isPullRequest).toBe(false);
    });
  });

  describe("createLabel", () => {
    it("ignores 422 (already exists)", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 422,
        text: () => Promise.resolve("already exists"),
      });

      await expect(
        platform.createLabel(ri, { name: "optio", color: "6d28d9" }),
      ).resolves.not.toThrow();
    });
  });

  describe("getRepoMetadata", () => {
    it("fetches repo metadata", async () => {
      mockJsonResponse({
        full_name: "acme/widgets",
        default_branch: "main",
        private: true,
      });

      const meta = await platform.getRepoMetadata(ri);

      expect(meta).toEqual({
        fullName: "acme/widgets",
        defaultBranch: "main",
        isPrivate: true,
      });
    });
  });

  describe("listRepoContents", () => {
    it("fetches repo contents", async () => {
      mockJsonResponse([
        { name: "package.json", type: "file" },
        { name: "src", type: "dir" },
      ]);

      const contents = await platform.listRepoContents(ri);

      expect(contents).toEqual([
        { name: "package.json", type: "file" },
        { name: "src", type: "dir" },
      ]);
    });
  });

  describe("error handling", () => {
    it("throws on non-ok response", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ message: "Not Found" }),
        text: () => Promise.resolve("Not Found"),
      });

      await expect(platform.getPullRequest(ri, 999)).rejects.toThrow("GitHub API error 404");
    });

    it("throws a GitHubApiError carrying status, retry-after, and secondary-limit flag", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: new Headers({ "retry-after": "120" }),
        json: () => Promise.resolve({}),
        text: () => Promise.resolve("You have exceeded a secondary rate limit"),
      });

      await expect(platform.getPullRequest(ri, 1)).rejects.toMatchObject({
        name: "GitHubApiError",
        status: 403,
        isSecondaryRateLimit: true,
        retryAfterMs: 120000,
      });
    });

    it("flags a primary rate limit from x-ratelimit headers", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" }),
        json: () => Promise.resolve({}),
        text: () => Promise.resolve("API rate limit exceeded"),
      });

      await expect(platform.getPullRequest(ri, 2)).rejects.toMatchObject({
        name: "GitHubApiError",
        status: 403,
        isPrimaryRateLimit: true,
        isSecondaryRateLimit: false,
        rateLimitRemaining: 0,
        rateLimitResetMs: 1900000000000,
      });
    });
  });
  describe("listBranches", () => {
    it("pages through /branches, filters by name and marks the default branch", async () => {
      // Page 1 of branches, then the repo (for its default branch).
      mockJsonResponse([{ name: "feature/a" }, { name: "main" }, { name: "release/1" }]);
      mockJsonResponse({ full_name: "acme/widgets", default_branch: "main", private: true });
      const branches = await platform.listBranches(ri, { search: "a", perPage: 10 });
      expect(String(mockFetch.mock.calls[0][0])).toContain(
        "/repos/acme/widgets/branches?per_page=100&page=1",
      );
      expect(branches).toEqual([
        { name: "main", default: true },
        { name: "feature/a", default: false },
        { name: "release/1", default: false },
      ]);
    });
  });
});

describe("classifyGitHubFailure", () => {
  it("classifies a secondary rate limit (body marker), carrying Retry-After", () => {
    const f = classifyGitHubFailure(
      new GitHubApiError(403, "You have exceeded a secondary rate limit", { retryAfterMs: 120000 }),
    );
    expect(f).toMatchObject({ kind: "secondary_rate_limit", retryAfterMs: 120000 });
  });

  it("classifies a primary rate limit (remaining 0) with the reset time", () => {
    const f = classifyGitHubFailure(
      new GitHubApiError(403, "API rate limit exceeded", {
        rateLimitRemaining: 0,
        rateLimitResetMs: 1_900_000_000_000,
      }),
    );
    expect(f).toMatchObject({ kind: "primary_rate_limit", resetAtMs: 1_900_000_000_000 });
  });

  it("treats a bare 429 as a secondary rate limit", () => {
    expect(classifyGitHubFailure(new GitHubApiError(429, "Too Many Requests"))?.kind).toBe(
      "secondary_rate_limit",
    );
  });

  it("classifies 401 as auth and a non-rate-limit 403 as permission", () => {
    expect(classifyGitHubFailure(new GitHubApiError(401, "Bad credentials"))?.kind).toBe("auth");
    expect(
      classifyGitHubFailure(new GitHubApiError(403, "Resource not accessible by integration"))
        ?.kind,
    ).toBe("permission");
  });

  it("returns null for transient 5xx, 4xx logic errors, and non-GitHub errors", () => {
    expect(classifyGitHubFailure(new GitHubApiError(500, "Server Error"))).toBeNull();
    expect(classifyGitHubFailure(new GitHubApiError(404, "Not Found"))).toBeNull();
    expect(classifyGitHubFailure(new GitHubApiError(422, "Unprocessable"))).toBeNull();
    expect(classifyGitHubFailure(new Error("db hiccup"))).toBeNull();
    expect(classifyGitHubFailure(undefined)).toBeNull();
  });
});

describe("GitHubApiError message", () => {
  const badCredentials = JSON.stringify({
    message: "Bad credentials",
    documentation_url: "https://docs.github.com/rest",
    status: "401",
  });

  it("reads GitHub's message and documentation link instead of the raw JSON", () => {
    const err = new GitHubApiError(401, badCredentials);
    expect(err.message).toBe(
      "GitHub API error 401: Bad credentials (see https://docs.github.com/rest)",
    );
    expect(err.message).not.toContain("{");
    // Status and raw body stay available to callers.
    expect(err.status).toBe(401);
    expect(err.body).toBe(badCredentials);
  });

  it("spells out a 422's field errors", () => {
    expect(
      describeGitHubErrorBody(
        JSON.stringify({
          message: "Validation Failed",
          errors: [
            {
              resource: "PullRequestReview",
              code: "custom",
              message: "Can not approve your own pull request",
            },
            { resource: "Issue", field: "title", code: "missing_field" },
          ],
          documentation_url: "https://docs.github.com/rest/pulls/reviews",
        }),
      ),
    ).toBe(
      "Validation Failed (Can not approve your own pull request; Issue.title missing_field) " +
        "(see https://docs.github.com/rest/pulls/reviews)",
    );
  });

  it("collapses and trims a non-JSON body", () => {
    expect(describeGitHubErrorBody("Not Found")).toBe("Not Found");
    expect(describeGitHubErrorBody("  <html>\n  <body>Bad gateway</body>\n</html> ")).toBe(
      "<html> <body>Bad gateway</body> </html>",
    );
    expect(describeGitHubErrorBody("x".repeat(500))).toBe(`${"x".repeat(300)}…`);
    expect(describeGitHubErrorBody("")).toBe("Empty response");
  });

  it("still detects a secondary rate limit from the raw body", () => {
    const err = new GitHubApiError(
      403,
      JSON.stringify({
        message:
          "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
        documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api",
      }),
    );
    expect(err.isSecondaryRateLimit).toBe(true);
  });

  it("keeps the phrasing the error classifier matches on", () => {
    expect(classifyError(new GitHubApiError(401, badCredentials).message).recovery).toBe(
      "github-token",
    );
    expect(
      classifyError(
        new GitHubApiError(
          403,
          JSON.stringify({ message: "Resource not accessible by integration" }),
        ).message,
      ).recovery,
    ).toBe("github-permission");
    expect(
      classifyError(
        new GitHubApiError(
          403,
          JSON.stringify({ message: "You have exceeded a secondary rate limit." }),
        ).message,
      ).recovery,
    ).toBe("rate-limit");
  });
});
