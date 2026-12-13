import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQL } from "drizzle-orm";
import type { ControllerPrincipal } from "./controller-auth.js";

/**
 * Unit tests for the review creation scope: with authentication disabled the
 * principal carries no workspace, and `createControllerReview` must still find
 * the repo (`listControllerRepos` sees every repo) and scope the review to the
 * repo's own workspace (#970).
 */

const whereArgs: unknown[] = [];
let repoRows: Array<{ id: string; workspaceId: string | null; repoUrl: string }> = [];
const launchPrReview = vi.fn();

vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (arg: unknown) => {
          whereArgs.push(arg);
          return repoRows;
        },
      }),
    }),
  },
}));
vi.mock("./controller-service.js", () => ({ getControllerWork: vi.fn() }));
vi.mock("./pr-review-service.js", () => ({
  launchPrReview: (...args: unknown[]) => launchPrReview(...args),
  ReviewScopeError: class ReviewScopeError extends Error {},
}));

const { createControllerReview } = await import("./controller-reviews.js");

const repo = {
  id: "repo-1",
  workspaceId: "ws-1",
  repoUrl: "https://github.com/acme/app",
};

function principalWith(workspaceId: string | null): ControllerPrincipal {
  return {
    actor: { userId: workspaceId ? "user-1" : null, workspaceId, isAdmin: false },
    access: "manage",
    name: "Tester",
  };
}

/** The filter `createControllerReview` binds, rendered against the real repos columns. */
function repoLookupSql(): { sql: string; params: unknown[] } {
  const filter = whereArgs.at(-1);
  if (!(filter instanceof SQL)) throw new Error("the repo lookup never applied a filter");
  const rendered = new PgDialect().sqlToQuery(filter);
  return { sql: rendered.sql, params: rendered.params };
}

describe("createControllerReview", () => {
  beforeEach(() => {
    whereArgs.length = 0;
    launchPrReview.mockReset().mockResolvedValue({
      review: { id: "review-1", state: "queued" },
    });
    repoRows = [repo];
  });

  it("resolves any repo when the principal has no workspace and scopes the review to the repo's workspace", async () => {
    const result = await createControllerReview(
      principalWith(null),
      "https://github.com/acme/app/pull/6",
    );

    expect(result).toEqual({ id: "review-1", state: "queued", href: "/reviews/review-1" });
    const { sql, params } = repoLookupSql();
    expect(sql).toContain('"repos"."repo_url" = $1');
    expect(params[0]).toBe("https://github.com/acme/app");
    expect(sql).not.toContain("workspace_id");
    expect(launchPrReview).toHaveBeenCalledWith(
      expect.objectContaining({
        prUrl: "https://github.com/acme/app/pull/6",
        workspaceId: "ws-1",
        createdBy: undefined,
        expectedWorkspaceId: "ws-1",
      }),
    );
  });

  it("keeps a workspace principal scoped to its own repo and workspace", async () => {
    await createControllerReview(principalWith("ws-1"), "https://github.com/acme/app/pull/6");

    const { sql, params } = repoLookupSql();
    expect(sql).toContain('"repos"."workspace_id" = $2');
    expect(params[1]).toBe("ws-1");
    expect(launchPrReview).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        expectedWorkspaceId: "ws-1",
        createdBy: "user-1",
      }),
    );
  });

  it("answers 404 when the repo is not configured", async () => {
    repoRows = [];
    await expect(
      createControllerReview(principalWith(null), "https://github.com/not-configured/repo/pull/1"),
    ).rejects.toMatchObject({ status: 404 });
    expect(launchPrReview).not.toHaveBeenCalled();
  });
});
