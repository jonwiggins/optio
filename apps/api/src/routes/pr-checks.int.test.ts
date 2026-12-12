import { describe, expect, it, vi } from "vitest";
import { parseRepoUrl } from "@optio/shared";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { insertRepo, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { prReviewRoutes } from "./pr-reviews.js";

const platformFor = vi.hoisted(() => vi.fn());
vi.mock("../services/git-token-service.js", async (orig) => ({
  ...(await orig<typeof import("../services/git-token-service.js")>()),
  getGitPlatformForRepo: platformFor,
}));

describe("GET /api/pull-requests/checks", () => {
  it("does not borrow credentials from another workspace with sign-in disabled", async () => {
    const workspace = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: workspace.id });
    const app = await buildRouteTestApp(prReviewRoutes, { user: null });
    platformFor.mockClear();
    try {
      const result = await app.inject({
        method: "GET",
        url: "/api/pull-requests/checks",
        query: { prUrl: `${repo.repoUrl}/pull/1` },
      });
      expect(result.statusCode).toBe(404);
      expect(platformFor).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("uses a registered repo and the provider's current head, even for a viewer", async () => {
    const workspace = await insertWorkspace();
    const other = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: workspace.id });
    const foreign = await insertRepo({ workspaceId: other.id });
    const app = await buildRouteTestApp(prReviewRoutes, {
      user: { id: "viewer", workspaceId: workspace.id, workspaceRole: "viewer" },
    });
    const read = (repoUrl: string) =>
      app.inject({
        method: "GET",
        url: "/api/pull-requests/checks",
        query: { prUrl: `${repoUrl}/pull/7`, headSha: "bogus" },
      });
    try {
      expect((await read(foreign.repoUrl)).statusCode).toBe(404);
      expect((await read("https://github.com/not/registered")).statusCode).toBe(404);
      expect((await read("bad url")).statusCode).toBe(400);
      expect(platformFor).not.toHaveBeenCalled();

      const job = `${repo.repoUrl}/actions/runs/100/job/200`;
      const ri = parseRepoUrl(repo.repoUrl);
      const getPullRequest = vi.fn().mockResolvedValue({ headSha: "abcdef" });
      const getCheckDetails = vi.fn().mockResolvedValue({
        partial: true,
        workflowsOnly: false,
        checks: [
          {
            name: "Build",
            status: "failure",
            url: `${job}?token=secret#summary`,
            privateData: "secret",
          },
          { name: "External", status: "success", url: "https://outside.example/secret" },
        ],
      });
      platformFor.mockResolvedValue({ ri, platform: { getPullRequest, getCheckDetails } });
      const res = await read(repo.repoUrl);
      expect(platformFor).toHaveBeenCalledWith(repo.repoUrl, {
        server: true,
        workspaceId: workspace.id,
      });
      expect(getPullRequest).toHaveBeenCalledWith(ri, 7);
      expect(getCheckDetails).toHaveBeenCalledWith(ri, "abcdef");
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toContain("no-store");
      expect(res.json()).toEqual({
        headSha: "abcdef",
        partial: true,
        workflowsOnly: false,
        checks: [
          { name: "Build", status: "failure", url: job },
          { name: "External", status: "success" },
        ],
      });
      getCheckDetails.mockRejectedValue(new Error("secret"));
      const error = await read(repo.repoUrl);
      expect(error.statusCode).toBe(502);
      expect(error.body).not.toContain("secret");
    } finally {
      await app.close();
    }
  });
});
