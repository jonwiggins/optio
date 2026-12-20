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
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desc, eq, sql } from "drizzle-orm";
import { parseRepoUrl, reconcilePrReview } from "@optio/shared";
import { db } from "../db/client.js";
import { prReviewEvents, prReviewRuns, prReviews } from "../db/schema.js";
import { createSubscriber, getRedisClient } from "./event-bus.js";
import { reconcileQueue } from "./reconcile-queue.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { executeAction } from "./reconcile-executor.js";
import { logger } from "../logger.js";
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

async function waitFor<T>(check: () => T | Promise<T>, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function reviewEvents(reviewId: string) {
  return db
    .select()
    .from(prReviewEvents)
    .where(eq(prReviewEvents.prReviewId, reviewId))
    .orderBy(desc(prReviewEvents.createdAt));
}

async function reconcileJobsFor(reviewId: string) {
  const jobs = await reconcileQueue.getJobs([
    "waiting",
    "active",
    "delayed",
    "prioritized",
    "completed",
    "failed",
  ]);
  return jobs.filter((j) => {
    const data = j.data as { ref?: { kind?: string; id?: string } };
    return data?.ref?.kind === "pr-review" && data.ref.id === reviewId;
  });
}

function snapshotPlatform(repoUrl: string, prHeadSha: string) {
  return {
    platform: {
      type: "github",
      submitReview: platformSubmit,
      getPullRequest: async () => ({
        number: 14,
        title: "PR",
        body: "",
        state: "open" as const,
        merged: false,
        mergeable: true,
        draft: false,
        headSha: prHeadSha,
        baseBranch: "main",
        url: `${repoUrl}/pull/14`,
        author: "octocat",
        assignees: [],
        labels: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      getCIChecks: async () => [],
      getReviews: async () => [],
    },
    ri: parseRepoUrl(repoUrl),
  };
}

afterEach(() => {
  delete process.env.OPTIO_PR_REVIEW_SUBMIT_TIMEOUT_MS;
  delete process.env.OPTIO_PR_REVIEW_SUBMIT_LEASE_MS;
  vi.restoreAllMocks();
});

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
    expect(row.submitClaimToken).toBeNull();

    const failedEvents = (await reviewEvents(review.id)).filter(
      (e) => e.trigger === "submit_failed",
    );
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]).toMatchObject({
      prReviewId: review.id,
      fromState: "submitted",
      toState: "ready",
      trigger: "submit_failed",
    });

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

  it("rolls the release back and surfaces the release error when the failure event cannot be recorded", async () => {
    const review = await readyReview();
    const cleanup = await failReviewEventInserts(review.id, "submit_failed", "release");
    const { submitReview } = await import("./pr-review-service.js");
    platformSubmit.mockRejectedValueOnce(new Error("GitHub is down"));
    try {
      const err = await submitReview(review.id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch("GitHub is down");
      expect((err as Error).message).toMatch(/release/i);

      const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
      expect(row.state).toBe("submitted");
      expect(row.submittedAt).toBeInstanceOf(Date);
      expect(row.submitClaimToken).toEqual(expect.any(String));
    } finally {
      await cleanup();
    }
  });

  it("marks an automatic submission as auto-submitted and returns the updated row", async () => {
    const review = await readyReview();
    await new Promise((r) => setTimeout(r, 5));
    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-auto" });
    const { submitReview } = await import("./pr-review-service.js");

    const result = await submitReview(review.id, undefined, { autoSubmit: true });

    expect(result.review.state).toBe("submitted");
    expect(result.review.autoSubmitted).toBe(true);
    expect(result.review.submittedAt).toBeInstanceOf(Date);
    expect(result.review.updatedAt.getTime()).toBeGreaterThan(review.updatedAt.getTime());
    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("submitted");
    expect(row.autoSubmitted).toBe(true);
    expect(row.updatedAt.getTime()).toBeGreaterThan(review.updatedAt.getTime());
  });

  it("does not mark a manual submission as auto-submitted when the caller has no user id", async () => {
    const review = await readyReview();
    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-manual" });
    const { submitReview } = await import("./pr-review-service.js");

    const result = await submitReview(review.id);

    expect(result.review.autoSubmitted).toBe(false);
    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("submitted");
    expect(row.autoSubmitted).toBe(false);
  });

  it("does not mark a manual-origin review as auto-submitted when the caller requests autoSubmit", async () => {
    const review = await readyReview();
    await db
      .update(prReviews)
      .set({ origin: "manual", updatedAt: new Date() })
      .where(eq(prReviews.id, review.id));
    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-manual-origin" });
    const { submitReview } = await import("./pr-review-service.js");

    const result = await submitReview(review.id, undefined, { autoSubmit: true });

    expect(result.review.autoSubmitted).toBe(false);
    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("submitted");
    expect(row.autoSubmitted).toBe(false);
  });

  it("does not mark a user-engaged review as auto-submitted when the caller requests autoSubmit", async () => {
    const review = await readyReview();
    await db
      .update(prReviews)
      .set({ userEngaged: true, updatedAt: new Date() })
      .where(eq(prReviews.id, review.id));
    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-engaged" });
    const { submitReview } = await import("./pr-review-service.js");

    const result = await submitReview(review.id, undefined, { autoSubmit: true });

    expect(result.review.autoSubmitted).toBe(false);
    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("submitted");
    expect(row.autoSubmitted).toBe(false);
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

  it("keeps the claim on an ambiguous submit error so a retry cannot post a duplicate", async () => {
    const review = await readyReview();
    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), {
      name: "TimeoutError",
    });
    platformSubmit.mockRejectedValueOnce(timeoutErr);
    const { submitReview } = await import("./pr-review-service.js");

    await expect(submitReview(review.id)).rejects.toThrow(/timeout/i);

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("submitted");
    expect(row.submittedAt).toBeInstanceOf(Date);
    expect(row.submitClaimToken).toEqual(expect.any(String));

    await expect(submitReview(review.id)).rejects.toThrow(/submitted/);
    expect(platformSubmit).toHaveBeenCalledTimes(1);
    const failedEvents = (await reviewEvents(review.id)).filter(
      (e) => e.trigger === "submit_failed",
    );
    expect(failedEvents).toHaveLength(0);
  });

  it("times out a hung submit and recovers the claim to stale for explicit recovery", async () => {
    process.env.OPTIO_PR_REVIEW_SUBMIT_TIMEOUT_MS = "40";
    const review = await readyReview();
    platformLookup.mockImplementation(async (repoUrl: string) =>
      snapshotPlatform(repoUrl, review.headSha),
    );
    platformSubmit.mockImplementationOnce(
      () => new Promise<{ url: string }>((_res, rej) => setTimeout(() => rej(new Error("mock guard")), 800)),
    );
    const { submitReview } = await import("./pr-review-service.js");

    const started = Date.now();
    const err = await submitReview(review.id).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(700);
    expect((err as Error).message).toMatch(/timed out/i);

    const [inflight] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(inflight.state).toBe("submitted");
    expect(inflight.submitClaimToken).toEqual(expect.any(String));
    expect(inflight.submitClaimExpiresAt).toBeInstanceOf(Date);

    const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: review.id });
    expect(snapshot).not.toBeNull();
    const action = reconcilePrReview(snapshot!);
    expect(action).toMatchObject({
      kind: "transition",
      to: "stale",
      trigger: "submit_claim_expired",
    });
    const outcome = await executeAction(action, snapshot!);
    expect(outcome.status).toBe("applied");

    const [recovered] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(recovered.state).toBe("stale");
    expect(recovered.submittedAt).toBeNull();
    expect(recovered.submitClaimToken).toBeNull();
    expect(recovered.submitClaimExpiresAt).toBeNull();
    expect(recovered.origin).toBe("manual");
    expect(recovered.userEngaged).toBe(true);
    const expired = (await reviewEvents(review.id)).filter(
      (e) => e.trigger === "submit_claim_expired",
    );
    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({ fromState: "submitted", toState: "stale" });
  });

  it("recovers a crashed claim after its lease expired without overwriting the recovery", async () => {
    process.env.OPTIO_PR_REVIEW_SUBMIT_TIMEOUT_MS = "5000";
    const review = await readyReview();
    platformLookup.mockImplementation(async (repoUrl: string) =>
      snapshotPlatform(repoUrl, review.headSha),
    );
    const submitGate = deferred<{ url: string }>();
    platformSubmit.mockReturnValueOnce(submitGate.promise);
    const { submitReview } = await import("./pr-review-service.js");

    const pending = submitReview(review.id);
    await waitFor(() => platformSubmit.mock.calls.length === 1);
    await db
      .update(prReviews)
      .set({ submitClaimExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(prReviews.id, review.id));

    const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: review.id });
    expect(snapshot).not.toBeNull();
    const action = reconcilePrReview(snapshot!);
    expect(action).toMatchObject({
      kind: "transition",
      to: "stale",
      trigger: "submit_claim_expired",
    });
    const outcome = await executeAction(action, snapshot!);
    expect(outcome.status).toBe("applied");

    submitGate.reject(new Error("socket hang up"));
    await expect(pending).rejects.toThrow("socket hang up");

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("stale");
    expect(row.submittedAt).toBeNull();
    expect(row.submitClaimToken).toBeNull();
    expect(row.origin).toBe("manual");
    expect(row.userEngaged).toBe(true);
    const failed = (await reviewEvents(review.id)).filter((e) => e.trigger === "submit_failed");
    expect(failed).toHaveLength(0);
  });

  it("serializes concurrent claims on the row lock: exactly one submit wins", async () => {
    const review = await readyReview();
    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-lock" });
    const lockHeld = deferred<void>();
    const releaseLock = deferred<void>();
    const holder = db.transaction(async (tx) => {
      await tx.select().from(prReviews).where(eq(prReviews.id, review.id)).for("update");
      lockHeld.resolve();
      await releaseLock.promise;
    });
    await lockHeld.promise;
    const { submitReview } = await import("./pr-review-service.js");

    const a = submitReview(review.id);
    const b = submitReview(review.id);
    try {
      await waitFor(async () => {
        const rows = (await db.execute(
          sql`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database()
                AND wait_event_type = 'Lock'
                AND pid <> pg_backend_pid()`,
        )) as unknown as { n: number }[];
        return Number(rows[0]?.n ?? 0) >= 2;
      }, 3000);
    } finally {
      releaseLock.resolve();
      await holder;
    }
    const results = await Promise.allSettled([a, b]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(platformSubmit).toHaveBeenCalledTimes(1);
  });

  it("does not release when the review state changed during the submit", async () => {
    const review = await readyReview();
    platformSubmit.mockImplementationOnce(async () => {
      await db
        .update(prReviews)
        .set({ state: "cancelled", updatedAt: new Date() })
        .where(eq(prReviews.id, review.id));
      throw new Error("GitHub is down");
    });
    const { submitReview } = await import("./pr-review-service.js");

    await expect(submitReview(review.id)).rejects.toThrow("GitHub is down");

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("cancelled");
    const failed = (await reviewEvents(review.id)).filter((e) => e.trigger === "submit_failed");
    expect(failed).toHaveLength(0);
  });

  it("does not release a newer claim when its token changed during the submit", async () => {
    const review = await readyReview();
    let claimedSubmittedAt: Date | null = null;
    platformSubmit.mockImplementationOnce(async () => {
      const [inflight] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
      claimedSubmittedAt = inflight.submittedAt;
      await db
        .update(prReviews)
        .set({ submitClaimToken: "newer-claim-token" })
        .where(eq(prReviews.id, review.id));
      throw new Error("GitHub is down");
    });
    const { submitReview } = await import("./pr-review-service.js");

    await expect(submitReview(review.id)).rejects.toThrow("GitHub is down");

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("submitted");
    expect(row.submitClaimToken).toBe("newer-claim-token");
    expect(row.submittedAt).toEqual(claimedSubmittedAt);
    const failed = (await reviewEvents(review.id)).filter((e) => e.trigger === "submit_failed");
    expect(failed).toHaveLength(0);
  });

  it("does not expire a newer claim when an older ambiguous submit fails afterwards", async () => {
    const review = await readyReview();
    platformLookup.mockImplementation(async (repoUrl: string) =>
      snapshotPlatform(repoUrl, review.headSha),
    );
    const gateA = deferred<{ url: string }>();
    const gateB = deferred<{ url: string }>();
    platformSubmit.mockReturnValueOnce(gateA.promise).mockReturnValueOnce(gateB.promise);
    const { submitReview } = await import("./pr-review-service.js");

    const firstOutcome = submitReview(review.id).catch((e: unknown) => e);
    await waitFor(() => platformSubmit.mock.calls.length === 1);

    await db
      .update(prReviews)
      .set({ submitClaimExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(prReviews.id, review.id));
    const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: review.id });
    const action = reconcilePrReview(snapshot!);
    expect(action).toMatchObject({
      kind: "transition",
      to: "stale",
      trigger: "submit_claim_expired",
    });
    expect(await executeAction(action, snapshot!)).toMatchObject({ status: "applied" });

    const second = submitReview(review.id);
    await waitFor(() => platformSubmit.mock.calls.length === 2);
    const [claimed] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(claimed.state).toBe("submitted");
    expect(claimed.submitClaimToken).toEqual(expect.any(String));
    const newerToken = claimed.submitClaimToken;
    const newerLease = claimed.submitClaimExpiresAt!;
    const newerError = claimed.errorMessage;

    gateA.reject(new Error("socket hang up"));
    expect(((await firstOutcome) as Error).message).toMatch("socket hang up");

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.submitClaimToken).toBe(newerToken);
    expect(row.submitClaimExpiresAt).toEqual(newerLease);
    expect(row.errorMessage).toBe(newerError);

    gateB.resolve({ url: "https://github.com/o/r/pull/14#review-b" });
    await expect(second).resolves.toMatchObject({ review: { state: "submitted" } });
  });

  it("does not clear a newer claim when an older submit succeeds afterwards", async () => {
    const review = await readyReview();
    platformLookup.mockImplementation(async (repoUrl: string) =>
      snapshotPlatform(repoUrl, review.headSha),
    );
    const gateA = deferred<{ url: string }>();
    const gateB = deferred<{ url: string }>();
    platformSubmit.mockReturnValueOnce(gateA.promise).mockReturnValueOnce(gateB.promise);
    const { submitReview } = await import("./pr-review-service.js");

    const first = submitReview(review.id);
    await waitFor(() => platformSubmit.mock.calls.length === 1);

    await db
      .update(prReviews)
      .set({ submitClaimExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(prReviews.id, review.id));
    const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: review.id });
    const action = reconcilePrReview(snapshot!);
    expect(action).toMatchObject({
      kind: "transition",
      to: "stale",
      trigger: "submit_claim_expired",
    });
    expect(await executeAction(action, snapshot!)).toMatchObject({ status: "applied" });

    const second = submitReview(review.id);
    await waitFor(() => platformSubmit.mock.calls.length === 2);
    const [claimed] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(claimed.state).toBe("submitted");
    expect(claimed.submitClaimToken).toEqual(expect.any(String));
    const newerToken = claimed.submitClaimToken;
    const newerLease = claimed.submitClaimExpiresAt!;

    gateA.resolve({ url: "https://github.com/o/r/pull/14#review-a" });
    await expect(first).resolves.toMatchObject({ review: { state: "submitted" } });

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.submitClaimToken).toBe(newerToken);
    expect(row.submitClaimExpiresAt).toEqual(newerLease);

    gateB.resolve({ url: "https://github.com/o/r/pull/14#review-b" });
    await expect(second).resolves.toMatchObject({ review: { state: "submitted" } });
  });

  it("posts the review payload from the claim snapshot, not the earlier lookup snapshot", async () => {
    const review = await readyReview();
    platformLookup.mockImplementationOnce(async (repoUrl: string) => {
      await db
        .update(prReviews)
        .set({
          summary: "Updated summary",
          verdict: "approve",
          headSha: "abcdef1234567890abcdef1234567890abcdef12",
          fileComments: [{ path: "src/new.ts", line: 3, body: "new comment" }],
          updatedAt: new Date(),
        })
        .where(eq(prReviews.id, review.id));
      return {
        platform: { type: "github", submitReview: platformSubmit },
        ri: parseRepoUrl(repoUrl),
      };
    });
    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-new" });
    const { submitReview } = await import("./pr-review-service.js");

    await submitReview(review.id);

    expect(platformSubmit).toHaveBeenCalledWith(expect.anything(), 14, {
      event: "APPROVE",
      body: "Updated summary",
      commitId: "abcdef1234567890abcdef1234567890abcdef12",
      comments: [{ path: "src/new.ts", line: 3, body: "new comment" }],
    });
  });

  it("emits the submitted event and reconcile job only after GitHub accepts the review", async () => {
    const review = await readyReview();
    await reconcileQueue.drain(true).catch(() => {});
    const sub = createSubscriber();
    await sub.subscribe(`optio:pr-review:${review.id}`);
    const messages: Array<Record<string, unknown>> = [];
    sub.on("message", (_channel: string, message: string) => {
      messages.push(JSON.parse(message) as Record<string, unknown>);
    });
    const submitGate = deferred<{ url: string }>();
    platformSubmit.mockReturnValueOnce(submitGate.promise);
    const { submitReview } = await import("./pr-review-service.js");
    try {
      const pending = submitReview(review.id);
      await waitFor(() => platformSubmit.mock.calls.length === 1);
      const [inflight] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
      expect(inflight.state).toBe("submitted");
      expect(inflight.submitClaimToken).toEqual(expect.any(String));
      expect(inflight.submitClaimToken).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      await new Promise((r) => setTimeout(r, 100));
      expect(messages.filter((m) => m.type === "pr_review:state_changed")).toEqual([]);
      expect(await reconcileJobsFor(review.id)).toEqual([]);

      submitGate.resolve({ url: "https://github.com/o/r/pull/14#review-ordered" });
      await pending;
      await waitFor(() =>
        messages.find((m) => m.type === "pr_review:state_changed" && m.toState === "submitted"),
      );
      const published = messages.find(
        (m) => m.type === "pr_review:state_changed" && m.toState === "submitted",
      );
      expect(published).toMatchObject({
        prReviewId: review.id,
        fromState: "ready",
        toState: "submitted",
        trigger: "user_submit",
      });
      await waitFor(async () =>
        (await reconcileJobsFor(review.id)).some(
          (j) => (j.data as { reason?: string }).reason === "transition:submitted",
        ),
      );
    } finally {
      await sub.quit();
    }
  });

  it("publishes only the failure event when GitHub refuses the submit", async () => {
    const review = await readyReview();
    await reconcileQueue.drain(true).catch(() => {});
    const sub = createSubscriber();
    await sub.subscribe(`optio:pr-review:${review.id}`);
    const messages: Array<Record<string, unknown>> = [];
    sub.on("message", (_channel: string, message: string) => {
      messages.push(JSON.parse(message) as Record<string, unknown>);
    });
    const submitGate = deferred<{ url: string }>();
    platformSubmit.mockReturnValueOnce(submitGate.promise);
    const { submitReview } = await import("./pr-review-service.js");
    try {
      const pending = submitReview(review.id).catch((e: unknown) => e);
      await waitFor(() => platformSubmit.mock.calls.length === 1);
      await new Promise((r) => setTimeout(r, 100));
      expect(messages.filter((m) => m.type === "pr_review:state_changed")).toEqual([]);
      submitGate.reject(new Error("GitHub is down"));
      await pending;
      await waitFor(() =>
        messages.find((m) => m.type === "pr_review:state_changed" && m.trigger === "submit_failed"),
      );
      expect(
        messages.some((m) => m.type === "pr_review:state_changed" && m.toState === "submitted"),
      ).toBe(false);
      const event = messages.find(
        (m) => m.type === "pr_review:state_changed" && m.trigger === "submit_failed",
      );
      expect(event).toMatchObject({
        prReviewId: review.id,
        fromState: "submitted",
        toState: "ready",
        trigger: "submit_failed",
      });
      await waitFor(async () =>
        (await reconcileJobsFor(review.id)).some(
          (j) => (j.data as { reason?: string }).reason === "submit_failed",
        ),
      );
    } finally {
      await sub.quit();
    }
  });

  it("releases to stale instead of ready when another active review owns the PR URL", async () => {
    const review = await readyReview();
    platformSubmit.mockImplementationOnce(async () => {
      await db.insert(prReviews).values({
        prUrl: review.prUrl,
        prNumber: review.prNumber,
        repoOwner: review.repoOwner,
        repoName: review.repoName,
        repoUrl: review.repoUrl,
        headSha: review.headSha,
        state: "ready",
        verdict: "comment",
        summary: "Other review",
        origin: "manual",
      });
      throw new Error("GitHub is down");
    });
    const { submitReview } = await import("./pr-review-service.js");

    await expect(submitReview(review.id)).rejects.toThrow("GitHub is down");

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("stale");
    expect(row.submittedAt).toBeNull();
    expect(row.submitClaimToken).toBeNull();
    const failed = (await reviewEvents(review.id)).filter((e) => e.trigger === "submit_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      fromState: "submitted",
      toState: "stale",
      trigger: "submit_failed",
    });
  });

  it("logs ownership when parseReviewOutput loses the claim instead of warning", async () => {
    const repo = await insertRepo({ externalReviewMode: "on_pr_post" });
    const [review] = await db
      .insert(prReviews)
      .values({
        prUrl: `${repo.repoUrl}/pull/16`,
        prNumber: 16,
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
    const reconcilerClaimed = deferred<void>();
    const submitGate = deferred<{ url: string }>();
    platformSubmit.mockImplementationOnce(() => {
      reconcilerClaimed.resolve();
      return submitGate.promise;
    });
    const infoSpy = vi.spyOn(logger, "info");
    const warnSpy = vi.spyOn(logger, "warn");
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

    const owned = infoSpy.mock.calls.some(
      (args) =>
        args[1] === "Review submission owned by another caller" &&
        (args[0] as { prReviewId?: string }).prReviewId === review.id,
    );
    expect(owned).toBe(true);
    const warned = warnSpy.mock.calls.some(
      (args) => args[1] === "Auto-submit failed — left in ready state",
    );
    expect(warned).toBe(false);
  });

  it("warns when parseReviewOutput's own auto-submit fails and leaves the review ready", async () => {
    const repo = await insertRepo({ externalReviewMode: "on_pr_post" });
    const [review] = await db
      .insert(prReviews)
      .values({
        prUrl: `${repo.repoUrl}/pull/17`,
        prNumber: 17,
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
    platformSubmit.mockRejectedValueOnce(new Error("GitHub is down"));
    const warnSpy = vi.spyOn(logger, "warn");
    const { parseReviewOutput } = await import("./pr-review-service.js");

    await parseReviewOutput(run.id, JSON.stringify({ verdict: "comment", summary: "Summary" }));

    const warned = warnSpy.mock.calls.some(
      (args) => args[1] === "Auto-submit failed — left in ready state",
    );
    expect(warned).toBe(true);
  });

  it("rejects a non-submittable review before resolving credentials", async () => {
    const review = await readyReview();
    await db
      .update(prReviews)
      .set({ state: "submitted", submittedAt: new Date() })
      .where(eq(prReviews.id, review.id));
    const { submitReview } = await import("./pr-review-service.js");

    await expect(submitReview(review.id)).rejects.toThrow(
      "Cannot submit review in submitted state",
    );
    expect(platformLookup).not.toHaveBeenCalled();
    expect(platformSubmit).not.toHaveBeenCalled();
  });

  it("does not claim a review whose state stopped being submittable during the lookup", async () => {
    const review = await readyReview();
    platformLookup.mockImplementationOnce(async (repoUrl: string) => {
      await db
        .update(prReviews)
        .set({ state: "cancelled", updatedAt: new Date() })
        .where(eq(prReviews.id, review.id));
      return {
        platform: { type: "github", submitReview: platformSubmit },
        ri: parseRepoUrl(repoUrl),
      };
    });
    const { submitReview } = await import("./pr-review-service.js");

    await expect(submitReview(review.id)).rejects.toThrow(/cancelled/);
    expect(platformSubmit).not.toHaveBeenCalled();
    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("cancelled");
    expect(row.submittedAt).toBeNull();
  });

  it("waits with a queued run instead of cancelling it while the submission claim is unconfirmed", async () => {
    const { queuedReviewRunPolicy } = (await import("./pr-review-service.js")) as unknown as {
      queuedReviewRunPolicy?: (r: { state: string; submitClaimToken?: string | null }) => string;
    };
    expect(typeof queuedReviewRunPolicy).toBe("function");
    expect(queuedReviewRunPolicy!({ state: "submitted", submitClaimToken: "token" })).toBe("wait");
    expect(queuedReviewRunPolicy!({ state: "submitted", submitClaimToken: null })).toBe("cancel");
    expect(queuedReviewRunPolicy!({ state: "cancelled", submitClaimToken: null })).toBe("cancel");
    expect(queuedReviewRunPolicy!({ state: "stale", submitClaimToken: null })).toBe("run");
  });
});
