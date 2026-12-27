/**
 * Posting a review to its platform. The review is claimed in one short
 * transaction, posted with none open, and the result is recorded in another,
 * so a slow platform holds nothing up and two people, or a person and an
 * agent, can't both post it.
 *
 * When nobody can tell whether it was posted (the platform didn't answer, or
 * the API stopped meanwhile) the claim stays, marked `unconfirmed`. It is
 * looked for on the platform; if it isn't there only a person can submit again,
 * and it is looked for once more before anything is posted.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { PrReviewState } from "@optio/shared";
import { db } from "../db/client.js";
import { transact, type Transact } from "../db/transact.js";
import { prReviewEvents, prReviews } from "../db/schema.js";
import { logger } from "../logger.js";
import { publishEvent } from "./event-bus.js";
import { REVIEW_POST_TIMEOUT_MS } from "./git-platform/review-post.js";
import { getGitPlatformForRepo } from "./git-token-service.js";
import { transitionPrReview, type PrReview } from "./pr-review-service.js";

type Submission = NonNullable<PrReview["submission"]>;
type Git = Awaited<ReturnType<typeof getGitPlatformForRepo>>;

/** After this nobody is posting it any more: every platform gives up well before. */
const LEASE_MS = REVIEW_POST_TIMEOUT_MS + 3 * 60_000;
/** A request the platform was still working on can show up a little later. */
const LOOK_AGAIN_MS = 15 * 60_000;
const SUBMITTABLE: PrReviewState[] = [PrReviewState.READY, PrReviewState.STALE];

/** Shown to people as it is. */
export class ReviewSubmitError extends Error {}
const BUSY = "This review is being submitted right now.";
const UNCONFIRMED =
  "Optio couldn't confirm that this review was posted. Look at the pull request. If you submit it again, Optio checks for it there first.";

/** For an update of the draft: nobody is sending it at this moment. */
export const notBeingSubmitted = () => sql`(${prReviews.submission} IS NULL OR ${lapsed()})`;
const lapsed = () =>
  sql`(${prReviews.submission} ? 'unconfirmed' OR (${prReviews.submission}->>'at')::timestamptz < now() - ${LEASE_MS} * interval '1 millisecond')`;
const beingPosted = (s: Submission) => !s.unconfirmed && Date.now() - Date.parse(s.at) < LEASE_MS;

const EVENTS: Record<string, Submission["event"]> = {
  approve: "APPROVE",
  request_changes: "REQUEST_CHANGES",
  comment: "COMMENT",
};
function payloadOf(review: PrReview) {
  const comments = (review.fileComments ?? [])
    .filter((c) => c.path && c.body)
    .map((c) => ({
      path: c.path,
      body: c.body,
      ...(c.line ? { line: c.line } : {}),
      ...(c.side ? { side: c.side } : {}),
    }));
  return {
    event: EVENTS[review.verdict ?? "comment"] ?? "COMMENT",
    body: review.summary ?? "Review by Optio",
    comments: comments.length > 0 ? comments : undefined,
  };
}
const digestOf = (review: PrReview) =>
  createHash("sha256")
    .update(JSON.stringify(payloadOf(review)))
    .digest("hex");

function submittable(review: PrReview | undefined): PrReview {
  if (!review) throw new Error("PR review not found");
  if (!SUBMITTABLE.includes(review.state as PrReviewState))
    throw new Error(`Cannot submit review in ${review.state} state`);
  return review;
}

/** The platform answered that it won't take it, or was never reached: nothing was posted. */
function wasRefused(err: unknown): boolean {
  const e = err as {
    status?: number;
    $metadata?: { httpStatusCode?: number };
    cause?: { code?: string };
  };
  const status = e?.status ?? e?.$metadata?.httpStatusCode;
  if (status) return status >= 400 && status < 500 && status !== 408;
  return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(e?.cause?.code ?? "");
}

const platformOf = (review: PrReview, userId?: string) =>
  getGitPlatformForRepo(review.repoUrl, {
    userId,
    server: !userId,
    workspaceId: review.workspaceId ?? null,
  });

/** The review as the platform has it, if it got there. Throws when that can't be read. */
const findPosted = async ({ platform, ri }: Git, review: PrReview, s: Submission) =>
  (await platform.findPostedReview?.(ri, review.prNumber, {
    event: s.event,
    body: s.body,
    // The platform's clock isn't ours.
    since: new Date(Date.parse(s.at) - 2 * 60_000),
  })) ?? null;

export async function submitReview(
  id: string,
  userId?: string,
  {
    by = "person",
    within = transact,
  }: {
    /** Only a person may submit again what may have been posted already. */
    by?: "person" | "agent" | "repo";
    /** Checks, as it is claimed, that an agent may still submit it. */
    within?: Transact;
  } = {},
): Promise<{ review: PrReview; reviewUrl?: string; note?: string }> {
  const [found] = await db.select().from(prReviews).where(eq(prReviews.id, id));
  const review = submittable(found);
  const before = review.submission;
  if (before && beingPosted(before)) throw new ReviewSubmitError(BUSY);
  // A new draft the repo's review made since isn't what may have been posted.
  if (before && (by === "agent" || (by === "repo" && before.digest === digestOf(review))))
    throw new ReviewSubmitError(
      "It isn't known whether this review was already posted. Only a person can submit it again.",
    );
  const git = await platformOf(review, userId);
  if (before) {
    const posted = await findPosted(git, review, before).catch((err) => {
      logger.warn({ err, prReviewId: id }, "Couldn't look for a submitted review");
      throw new ReviewSubmitError(
        "Optio couldn't check whether this review was already posted. Try again in a moment.",
      );
    });
    // A draft changed since then is another review, and is posted.
    if (posted && before.digest === digestOf(review))
      return confirm(git, review, before, posted.url, userId);
  }

  const { claimed, submission } = await within(async (tx) => {
    const [row] = await tx.select().from(prReviews).where(eq(prReviews.id, id)).for("update");
    const claimed = submittable(row);
    if (claimed.submission?.id !== before?.id) throw new ReviewSubmitError(BUSY);
    const { event, body, comments } = payloadOf(claimed);
    const submission: Submission = {
      id: randomUUID(),
      at: new Date().toISOString(),
      event,
      body,
      digest: digestOf(claimed),
      lineComments: comments?.length ?? 0,
    };
    await tx
      .update(prReviews)
      .set({ submission, updatedAt: new Date(), ...(before ? { errorMessage: null } : {}) })
      .where(eq(prReviews.id, id));
    return { claimed, submission };
  });

  let url: string;
  try {
    const posted = await git.platform.submitReview(git.ri, claimed.prNumber, {
      ...payloadOf(claimed),
      commitId: claimed.headSha,
    });
    url = posted.url;
  } catch (err) {
    if (wasRefused(err)) {
      await db
        .update(prReviews)
        .set({ submission: null, updatedAt: new Date() })
        .where(isStill(id, submission));
      throw err;
    }
    logger.warn({ err, prReviewId: id }, "No answer to a submitted review");
    const posted = await findPosted(git, claimed, submission).catch(() => null);
    if (posted) return confirm(git, claimed, submission, posted.url, userId);
    await markUnconfirmed(id, submission);
    throw new ReviewSubmitError(UNCONFIRMED);
  }
  return { review: (await record(id, submission, { userId })) ?? claimed, reviewUrl: url };
}

const isStill = (id: string, s: Submission) =>
  and(eq(prReviews.id, id), sql`${prReviews.submission}->>'id' = ${s.id}`);

/** It was found on the platform. */
async function confirm(
  { platform }: Git,
  review: PrReview,
  s: Submission,
  reviewUrl: string,
  userId?: string,
) {
  // GitHub takes a review whole; the others take its line comments one by one.
  const note =
    s.lineComments && platform.type !== "github"
      ? "The review was posted, but some of its line comments may be missing. Check them on the pull request."
      : undefined;
  const updated = await record(review.id, s, { userId, message: note, confirmed: true });
  return { review: updated ?? review, reviewUrl, note };
}

/** It was posted. A review that has moved on since (stopped, or being done again) stays as it is. */
async function record(
  id: string,
  s: Submission,
  opts: { userId?: string; message?: string; confirmed?: boolean },
): Promise<PrReview | null> {
  const later: (() => Promise<unknown>)[] = [];
  const recorded = await transact(async (tx) => {
    const [now] = await tx.select().from(prReviews).where(eq(prReviews.id, id)).for("update");
    if (now?.submission?.id !== s.id) return now ?? null;
    const goesOn = SUBMITTABLE.includes(now.state as PrReviewState) && s.digest === digestOf(now);
    const [updated] = await tx
      .update(prReviews)
      .set({
        submission: null,
        submittedAt: new Date(),
        updatedAt: new Date(),
        ...(opts.confirmed && SUBMITTABLE.includes(now.state as PrReviewState)
          ? { errorMessage: null }
          : {}),
      })
      .where(eq(prReviews.id, id))
      .returning();
    if (!goesOn) return updated;
    return transitionPrReview(
      id,
      PrReviewState.SUBMITTED,
      opts.confirmed ? "submit_confirmed" : "user_submit",
      { userId: opts.userId, message: opts.message },
      { tx, announce: (step) => later.push(step) },
    );
  });
  for (const step of later) await step();
  return recorded;
}

async function markUnconfirmed(id: string, s: Submission): Promise<void> {
  const [row] = await db
    .update(prReviews)
    .set({
      submission: { ...s, unconfirmed: true },
      errorMessage: sql`CASE WHEN ${inArray(prReviews.state, SUBMITTABLE)} THEN ${UNCONFIRMED} ELSE ${prReviews.errorMessage} END`,
      updatedAt: new Date(),
    })
    .where(isStill(id, s))
    .returning({ state: prReviews.state });
  if (!row) return;
  const state = row.state as PrReviewState;
  await db.insert(prReviewEvents).values({
    prReviewId: id,
    fromState: state,
    toState: state,
    trigger: "submit_unconfirmed",
    message: UNCONFIRMED,
  });
  await publishEvent({
    type: "pr_review:state_changed" as never,
    prReviewId: id,
    fromState: state,
    toState: state,
    trigger: "submit_unconfirmed",
    timestamp: new Date().toISOString(),
  }).catch(() => {});
}

/**
 * Claims nobody finished: whoever held one is gone, or got no answer. Looks for
 * each on its platform, and never posts anything. Every write names the claim
 * it is about, so several instances doing this change nothing twice.
 */
export async function settleSubmissions(): Promise<void> {
  const rows = await db
    .select()
    .from(prReviews)
    .where(
      and(
        isNotNull(prReviews.submission),
        lapsed(),
        or(
          sql`NOT (${prReviews.submission} ? 'unconfirmed')`,
          sql`(${prReviews.submission}->>'at')::timestamptz > now() - ${LOOK_AGAIN_MS} * interval '1 millisecond'`,
        ),
      ),
    );
  for (const review of rows) {
    const s = review.submission!;
    try {
      const git = await platformOf(review);
      const posted = await findPosted(git, review, s);
      if (posted) {
        await confirm(git, review, s, posted.url);
        continue;
      }
    } catch (err) {
      logger.warn({ err, prReviewId: review.id }, "Couldn't look for a submitted review");
    }
    if (!s.unconfirmed) await markUnconfirmed(review.id, s);
  }
}
