/**
 * Integration tests for the GitHub write cooldown (`reconcileBackoffUntil`
 * on pr_reviews) applied by the executor when a content-creating GitHub
 * write is rate-limited.
 *
 * Regression context (2026-12-12, ulbi/helm-iot PR auto-submit storm):
 * `persistGithubCooldown` interpolated a JS Date into a raw `sql`
 * GREATEST(...) fragment, which postgres.js rejects before the query ever
 * reaches the server. The thrown TypeError escaped
 * `handleGithubWriteBlock`, the executor reported a plain `error`, and the
 * worker retried every 5 s — hammering GitHub's secondary rate limit into
 * a sustained 403 storm. These tests pin: the cooldown persists (the row
 * carries a future `reconcile_backoff_until` and the errorMessage), the
 * delayed wake is scheduled, and the outcome is `applied`, not `error`.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { prReviews, repos } from "../db/schema.js";
import { insertRepo } from "../test-utils/integration/fixtures.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { executeAction } from "./reconcile-executor.js";
import { GitHubApiError } from "./git-platform/github.js";

// The executor's applySubmitReview funnels through prReviewService.submitReview;
// mock it to throw the real classifier-checked error type. No GitHub network.
vi.mock("./pr-review-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pr-review-service.js")>();
  return {
    ...actual,
    submitReview: vi
      .fn()
      .mockRejectedValue(
        new GitHubApiError(
          403,
          "You have exceeded a secondary rate limit and have been temporarily blocked from content creation.",
        ),
      ),
  };
});

afterAll(async () => {
  const { reconcileQueue } = await import("./reconcile-queue.js");
  await reconcileQueue.close();
  const { getRedisClient } = await import("./event-bus.js");
  await getRedisClient().quit();
});

async function insertReview(repoUrl: string) {
  const [row] = await db
    .insert(prReviews)
    .values({
      prUrl: `${repoUrl}/pull/7`,
      prNumber: 7,
      repoOwner: "it-org",
      repoName: repoUrl.split("/").pop()!,
      repoUrl,
      headSha: "0".repeat(40),
      state: "ready",
      origin: "auto",
      verdict: "approve",
      summary: "it looks fine",
    })
    .returning();
  return row;
}

describe("GitHub write cooldown on pr_reviews", () => {
  it("persists the backoff, the error message, the attempt and schedules the wake", async () => {
    const repo = await insertRepo();
    await db.update(repos).set({ repoUrl: repo.repoUrl }).where(eq(repos.id, repo.id));
    const review = await insertReview(repo.repoUrl);

    const snapshot = (await buildWorldSnapshot({ kind: "pr-review", id: review.id }))!;
    expect(snapshot).toBeTruthy();
    const before = new Date();

    const outcome = await executeAction({ kind: "submitReview" } as never, snapshot);

    // Applied — NOT the plain `error` the 5 s generic retry would eat.
    expect(outcome).toEqual({ status: "applied", reason: "github_cooldown:secondary_rate_limit" });

    const row = (await db.select().from(prReviews).where(eq(prReviews.id, review.id)))[0];
    // pg-native: the row really carries a future timestamptz deadline,
    // not the untouched NULL the crash left behind.
    expect(row.reconcileBackoffUntil).not.toBeNull();
    const untilMs = row.reconcileBackoffUntil!.getTime();
    // secondary with no Retry-After: 60 s * 2^attempts (attempts=0) + jitter ≤ 5 s
    expect(untilMs).toBeGreaterThanOrEqual(before.getTime() + 60_000);
    expect(untilMs).toBeLessThanOrEqual(before.getTime() + 70_000);
    expect(row.reconcileAttempts).toBe(1);
    expect(row.errorMessage).toContain("secondary rate limit");

    // A single delayed reconcile wakes the run at the deadline.
    const { reconcileQueue } = await import("./reconcile-queue.js");
    const delayed = await reconcileQueue.getJobs(["delayed"]);
    const wakes = delayed.filter(
      (j) =>
        (j.data as { ref?: { id?: string }; reason?: string }).ref?.id === review.id &&
        (j.data as { reason?: string }).reason === "github_cooldown:secondary_rate_limit",
    );
    expect(wakes).toHaveLength(1);
  }, 30_000);

  it("is not overwritten backwards by a second block: monotonic via GREATEST", async () => {
    const repo = await insertRepo();
    const review = await insertReview(repo.repoUrl);
    // Pre-set a LONG cooldown a first pass wrote; a second pass with a
    // shorter deadline must keep the longer one.
    const longUntil = new Date(Date.now() + 10 * 60_000);
    await db
      .update(prReviews)
      .set({ reconcileBackoffUntil: longUntil, reconcileAttempts: 3 })
      .where(eq(prReviews.id, review.id));

    const snapshot = (await buildWorldSnapshot({ kind: "pr-review", id: review.id }))!;
    const outcome = await executeAction({ kind: "submitReview" } as never, snapshot);
    expect(outcome).toEqual({ status: "applied", reason: "github_cooldown:secondary_rate_limit" });

    const row = (await db.select().from(prReviews).where(eq(prReviews.id, review.id)))[0];
    expect(row.reconcileBackoffUntil!.getTime()).toBe(longUntil.getTime());
    expect(row.reconcileAttempts).toBe(4);
  }, 30_000);

  it("leaves non-GitHub errors to the caller's own error handling", async () => {
    const repo = await insertRepo();
    const review = await insertReview(repo.repoUrl);
    const { submitReview } = await import("./pr-review-service.js");
    (submitReview as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("connect ECONNRESET 0.0.0.0:7"),
    );

    const snapshot = (await buildWorldSnapshot({ kind: "pr-review", id: review.id }))!;
    const outcome = await executeAction({ kind: "submitReview" } as never, snapshot);
    expect(outcome.status).toBe("error");

    const row = (await db.select().from(prReviews).where(eq(prReviews.id, review.id)))[0];
    expect(row.reconcileBackoffUntil).toBeNull();
    expect(row.reconcileAttempts).toBe(0);
  }, 30_000);
});
