/**
 * Race reproduction: two concurrent submitReview() calls for the same
 * pr_reviews row in state `ready` must result in exactly ONE GitHub submit.
 *
 * Background (ulbi/optio PR #14, 2026-12-16):
 * The external review poller created one pr_reviews row (origin=auto,
 * userEngaged=false, head_sha=f1f28b33). One agent run completed and set
 * state=ready. Two reconcile jobs then read the same READY snapshot and both
 * decided `submitReview`. Both entered submitReview(), both passed the
 * state check (`ready`), both called `platform.submitReview()` on GitHub
 * (two CHANGES_REQUESTED review events 2s apart, identical inline comments),
 * and only then did the state change to `submitted`.
 *
 * Root cause: the state transition to `submitted` happens AFTER the GitHub
 * call, with no atomic claim. submitReview() is:
 *   1. SELECT row
 *   2. check state in (ready, stale)
 *   3. platform.submitReview(...)  <-- GitHub side effect
 *   4. UPDATE submittedAt
 *   5. transitionPrReview(submitted)
 * Steps 2-3 are not atomic: two concurrent callers both see `ready` at step
 * 2 and both execute step 3.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { parseRepoUrl } from "@optio/shared";
import { db } from "../db/client.js";
import { prReviewRuns, prReviews } from "../db/schema.js";
import { getRedisClient } from "./event-bus.js";
import { reconcileQueue } from "./reconcile-queue.js";
import { insertRepo } from "../test-utils/integration/fixtures.js";

// The platform submit is the externally visible side effect we count.
const platformSubmit = vi.hoisted(() => vi.fn());
const platformLookup = vi.hoisted(() => vi.fn());

vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: platformLookup,
}));

beforeEach(() => {
  platformSubmit.mockReset();
  platformLookup.mockReset();
  platformLookup.mockImplementation(async (repoUrl: string) => ({
    platform: {
      type: "github",
      submitReview: platformSubmit,
    },
    ri: parseRepoUrl(repoUrl),
  }));
});

afterAll(async () => {
  await reconcileQueue.close();
  await getRedisClient().quit();
});

async function readyReview() {
  const repo = await insertRepo();
  const prUrl = `${repo.repoUrl}/pull/14`;
  const [row] = await db
    .insert(prReviews)
    .values({
      prUrl,
      prNumber: 14,
      repoOwner: "it-org",
      repoName: repo.fullName.split("/")[1] ?? "it-repo",
      repoUrl: repo.repoUrl,
      headSha: "f1f28b33d0255bbc5902526154ae6dcff4d39209",
      state: "ready",
      verdict: "request_changes",
      summary: "CHANGES_REQUESTED Refs #3",
      fileComments: [
        { path: "src/a.ts", line: 1, body: "issue 1" },
        { path: "src/b.ts", line: 2, body: "issue 2" },
      ],
      origin: "auto",
      userEngaged: false,
      autoSubmitted: false,
    })
    .returning();
  return row;
}

/** Make inserts into pr_review_events for one review fail, until dropped. */
async function failReviewEventInserts(reviewId: string, trigger: string | null, suffix: string) {
  const base = `${suffix}_${reviewId.replace(/-/g, "")}`;
  const fn = `fail_event_${base}`;
  const trg = `trg_${base}`;
  const condition = trigger
    ? `NEW.pr_review_id = '${reviewId}'::uuid AND NEW.trigger = '${trigger}'`
    : `NEW.pr_review_id = '${reviewId}'::uuid`;
  await db.execute(
    sql.raw(`CREATE FUNCTION ${fn}() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'event insert failed';
      END;
    $$ LANGUAGE plpgsql`),
  );
  await db.execute(
    sql.raw(`CREATE TRIGGER ${trg} BEFORE INSERT ON pr_review_events
      FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION ${fn}()`),
  );
  return async () => {
    await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trg} ON pr_review_events`));
    await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fn}()`));
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("submitReview race — two concurrent submits, one GitHub call", () => {
  it("calls platform.submitReview exactly once; the second caller is rejected", async () => {
    const review = await readyReview();

    // Slow GitHub: both callers observe `ready` before either writes
    // `submitted`, unless the claim is atomic. That is the incident window:
    // two review events seconds apart with identical payloads.
    platformSubmit.mockImplementation(
      () =>
        new Promise<{ url: string }>((resolve) => {
          // Resolve shortly after both callers have entered.
          setTimeout(() => resolve({ url: "https://github.com/o/r/pull/14#review-x" }), 200);
        }),
    );

    const { submitReview } = await import("./pr-review-service.js");

    const results = await Promise.allSettled([submitReview(review.id), submitReview(review.id)]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    // Red today, green after the fix: exactly one caller wins.
    expect(platformSubmit).toHaveBeenCalledTimes(1);
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    // The loser reports the state it actually found, not its stale `ready` snapshot.
    expect(rejected[0].reason).toMatchObject({
      message: expect.stringMatching(/submitted/),
    });

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("submitted");
    expect(row.submittedAt).toBeInstanceOf(Date);
  });

  it("releases the claim when GitHub refuses the submit, so a retry can post", async () => {
    const review = await readyReview();
    platformSubmit.mockRejectedValueOnce(new Error("GitHub is down"));
    const { submitReview } = await import("./pr-review-service.js");

    await expect(submitReview(review.id)).rejects.toThrow("GitHub is down");

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("ready");
    expect(row.submittedAt).toBeNull();

    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-y" });
    await expect(submitReview(review.id)).resolves.toMatchObject({
      review: { state: "submitted" },
    });
    expect(platformSubmit).toHaveBeenCalledTimes(2); // one failed call, one retry
  });

  it("leaves the review ready when platform lookup fails, so a retry posts once", async () => {
    const review = await readyReview();
    platformLookup.mockRejectedValueOnce(new Error("credential lookup failed"));
    const { submitReview } = await import("./pr-review-service.js");

    await expect(submitReview(review.id)).rejects.toThrow("credential lookup failed");

    const [afterFailure] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(afterFailure.state).toBe("ready");
    expect(afterFailure.submittedAt).toBeNull();
    expect(platformSubmit).not.toHaveBeenCalled();

    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-z" });
    await expect(submitReview(review.id)).resolves.toMatchObject({
      review: { state: "submitted" },
    });
    expect(platformLookup).toHaveBeenCalledTimes(2);
    expect(platformSubmit).toHaveBeenCalledTimes(1);

    const [afterRetry] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(afterRetry.state).toBe("submitted");
    expect(afterRetry.submittedAt).toBeInstanceOf(Date);
  });

  it("restores the state the claim replaced when GitHub refuses the submit", async () => {
    const review = await readyReview();
    // New commits land while the platform lookup is in flight: the claim
    // takes `stale`, so a failed submit must release it back to `stale`.
    platformLookup.mockImplementation(async (repoUrl: string) => {
      await db
        .update(prReviews)
        .set({ state: "stale", updatedAt: new Date() })
        .where(eq(prReviews.id, review.id));
      return {
        platform: { type: "github", submitReview: platformSubmit },
        ri: parseRepoUrl(repoUrl),
      };
    });
    platformSubmit.mockRejectedValueOnce(new Error("GitHub is down"));
    const { submitReview } = await import("./pr-review-service.js");

    await expect(submitReview(review.id)).rejects.toThrow("GitHub is down");

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("stale");
    expect(row.submittedAt).toBeNull();
  });

  it("rolls back the claim when recording its event fails, so a retry posts once", async () => {
    const review = await readyReview();
    const cleanup = await failReviewEventInserts(review.id, null, "claim");
    const { submitReview } = await import("./pr-review-service.js");
    try {
      await expect(submitReview(review.id)).rejects.toThrow();

      expect(platformSubmit).not.toHaveBeenCalled();
      const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
      expect(row.state).toBe("ready");
      expect(row.submittedAt).toBeNull();
    } finally {
      await cleanup();
    }

    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-w" });
    await expect(submitReview(review.id)).resolves.toMatchObject({
      review: { state: "submitted" },
    });
    expect(platformSubmit).toHaveBeenCalledTimes(1);
  });

  it("still releases the claim and reports the submit error when the failure event cannot be recorded", async () => {
    const review = await readyReview();
    const cleanup = await failReviewEventInserts(review.id, "submit_failed", "release");
    const { submitReview } = await import("./pr-review-service.js");
    platformSubmit.mockRejectedValueOnce(new Error("GitHub is down"));
    try {
      await expect(submitReview(review.id)).rejects.toThrow("GitHub is down");

      const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
      expect(row.state).toBe("ready");
      expect(row.submittedAt).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("marks an automatic submission as auto-submitted once GitHub accepts it", async () => {
    const review = await readyReview();
    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-auto" });
    const { submitReview } = await import("./pr-review-service.js");

    await submitReview(review.id);

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("submitted");
    expect(row.autoSubmitted).toBe(true);
  });

  it("does not flag an in-flight submission as auto-submitted when parseReviewOutput loses the claim", async () => {
    const repo = await insertRepo({ externalReviewMode: "on_pr_post" });
    const [review] = await db
      .insert(prReviews)
      .values({
        prUrl: `${repo.repoUrl}/pull/15`,
        prNumber: 15,
        repoOwner: "it-org",
        repoName: repo.fullName.split("/")[1] ?? "it-repo",
        repoUrl: repo.repoUrl,
        headSha: "f1f28b33d0255bbc5902526154ae6dcff4d39209",
        state: "reviewing",
        verdict: "comment",
        summary: "Summary",
        origin: "auto",
        userEngaged: false,
        autoSubmitted: false,
      })
      .returning();
    const [run] = await db
      .insert(prReviewRuns)
      .values({ prReviewId: review.id, resultSummary: "Done." })
      .returning();

    const parseLookupStarted = deferred<void>();
    const releaseParseLookup = deferred<void>();
    let lookupCalls = 0;
    platformLookup.mockImplementation(async (repoUrl: string) => {
      lookupCalls++;
      if (lookupCalls === 1) {
        parseLookupStarted.resolve();
        await releaseParseLookup.promise;
      }
      return {
        platform: { type: "github", submitReview: platformSubmit },
        ri: parseRepoUrl(repoUrl),
      };
    });

    // The reconciler claims the row, then its GitHub call hangs until rejected.
    const reconcilerClaimed = deferred<void>();
    const submitGate = deferred<{ url: string }>();
    platformSubmit.mockImplementationOnce(() => {
      reconcilerClaimed.resolve();
      return submitGate.promise;
    });

    const { submitReview, parseReviewOutput } = await import("./pr-review-service.js");
    const parsePromise = parseReviewOutput(
      run.id,
      JSON.stringify({ verdict: "comment", summary: "Summary" }),
    );
    await parseLookupStarted.promise;

    const reconcilerPromise = submitReview(review.id);
    await reconcilerClaimed.promise;

    releaseParseLookup.resolve();
    await parsePromise;
    submitGate.reject(new Error("GitHub is down"));
    await expect(reconcilerPromise).rejects.toThrow("GitHub is down");

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("ready");
    expect(row.autoSubmitted).toBe(false);
  });
});
