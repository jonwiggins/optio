/**
 * Posting a review to its platform. The review is claimed in one short
 * transaction, posted with none open, and the result is recorded in another,
 * so a slow platform holds nothing up and two people, or a person and an
 * agent, can't both post it.
 *
 * When nobody can tell whether it was posted (the platform didn't answer, or
 * the API stopped meanwhile) the claim stays, marked `unconfirmed`. It is
 * looked for on the platform; if it isn't there only a person can submit again,
 * and it is looked for once more before anything is posted. The one exception:
 * the repo's automatic posting tries once more after the platform answered 5xx.
 */
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { PrReviewState } from "@optio/shared";
import { db } from "../db/client.js";
import { transact, type Transact } from "../db/transact.js";
import { prReviewEvents, prReviews } from "../db/schema.js";
import { logger } from "../logger.js";
import { publishEvent } from "./event-bus.js";
import { REVIEW_POST_TIMEOUT_MS, REVIEW_REQUEST_TIMEOUT_MS } from "./git-platform/review-post.js";
import { getGitPlatformForRepo } from "./git-token-service.js";
import { underPollerLease } from "./poller-lease.js";
import { transitionPrReview, type PrReview } from "./pr-review-service.js";
import { enqueueReconcile } from "./reconcile-queue.js";

type Submission = NonNullable<PrReview["submission"]>;
type Git = Awaited<ReturnType<typeof getGitPlatformForRepo>>;

/** After this nobody is posting it any more: every platform gives up well before. */
const LEASE_MS = REVIEW_POST_TIMEOUT_MS + 3 * 60_000;
/** A request the platform was still working on can show up a little later. */
const LOOK_AGAIN_MS = 15 * 60_000;
/** For one of them, sign-in and all. Every write names its claim, so a late one does no harm. */
const SETTLE_TIMEOUT_MS = 2 * REVIEW_REQUEST_TIMEOUT_MS;
/** How soon the repo's automatic posting may try once more after a 5xx. */
const RETRY_AFTER_MS = 60_000;
const SUBMITTABLE: PrReviewState[] = [PrReviewState.READY, PrReviewState.STALE];

/** Shown to people as it is. */
export class ReviewSubmitError extends Error {}
const BUSY = "This review is being submitted right now.";
const PLATFORMS: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  codecommit: "CodeCommit",
};
/** Says what the platform answered by its status alone, never its words. */
const unconfirmed = (type?: string, status?: number) => {
  const why = type
    ? ` (${PLATFORMS[type] ?? type} ${status ? `answered ${status}` : "didn't answer"})`
    : "";
  return `Optio couldn't confirm that this review was posted${why}. Look at the pull request. If you submit it again, Optio checks for it there first.`;
};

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

/** Whether the repo's automatic posting may submit it: a new draft, or its one more try. */
export function repoMaySubmit(review: PrReview): boolean {
  const s = review.submission;
  if (!s) return true;
  if (beingPosted(s)) return false;
  return (
    s.digest !== digestOf(review) || (!!s.retryAfter && Date.now() >= Date.parse(s.retryAfter))
  );
}

function statusOf(err: unknown): number | undefined {
  const e = err as { status?: number; $metadata?: { httpStatusCode?: number } };
  return e?.status ?? e?.$metadata?.httpStatusCode;
}

/** The platform answered that it won't take it, or was never reached: nothing was posted. */
function wasRefused(err: unknown): boolean {
  const status = statusOf(err);
  if (status) return status >= 400 && status < 500 && status !== 408;
  const { cause } = (err ?? {}) as { cause?: { code?: string } };
  return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(cause?.code ?? "");
}

const platformOf = (review: PrReview, userId?: string) =>
  getGitPlatformForRepo(review.repoUrl, {
    userId,
    server: !userId,
    workspaceId: review.workspaceId ?? null,
  });

type Posted = { url: string; sure: boolean };
/** The review as the platform has it, if it got there. Throws when that can't be read. */
async function findPosted(
  { platform, ri }: Git,
  review: PrReview,
  s: Submission,
): Promise<Posted | null> {
  const found = await platform.findPostedReview?.(ri, review.prNumber, {
    event: s.event,
    body: s.body,
    // The platform's clock isn't ours.
    since: new Date(Date.parse(s.since ?? s.at) - 2 * 60_000),
    account: s.account ?? null,
  });
  const blank = !s.body.trim();
  // With no text, only a plain approval says enough to be told from another.
  if (found)
    return blank && (s.lineComments || s.event !== "APPROVE") ? { ...found, sure: false } : found;
  // Line comments sent one by one with no text above them aren't looked for.
  if (s.lineComments && blank && platform.type !== "github")
    return { url: review.prUrl, sure: false };
  return null;
}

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
  if (before && (by === "agent" || (by === "repo" && !repoMaySubmit(review))))
    throw new ReviewSubmitError(
      "It isn't known whether this review was already posted. Only a person can submit it again.",
    );
  const git = await platformOf(review, userId);
  // A draft changed since then is another review, and is posted.
  const again = before?.digest === digestOf(review);
  if (before && again) {
    const posted = await findPosted(git, review, before).catch((err) => {
      logger.warn({ err, prReviewId: id }, "Couldn't look for a submitted review");
      throw new ReviewSubmitError(
        "Optio couldn't check whether this review was already posted. Try again in a moment.",
      );
    });
    if (posted?.sure) return confirm(git, review, before, posted, userId);
    if (posted)
      throw new ReviewSubmitError(
        "Optio can't tell whether this review is already on the pull request. Look there. If it isn't, change the draft and submit it again.",
      );
  }

  const { claimed, submission } = await within(async (tx) => {
    const [row] = await tx.select().from(prReviews).where(eq(prReviews.id, id)).for("update");
    const claimed = submittable(row);
    if (claimed.submission?.id !== before?.id) throw new ReviewSubmitError(BUSY);
    // Automatic posting is of the draft it was decided on, not of an edit made since.
    if (by === "repo" && (claimed.userEngaged || digestOf(claimed) !== digestOf(review)))
      throw new ReviewSubmitError("The draft was changed before it was posted.");
    const { event, body, comments } = payloadOf(claimed);
    const submission: Submission = {
      id: randomUUID(),
      at: new Date().toISOString(),
      event,
      body,
      digest: digestOf(claimed),
      lineComments: comments?.length ?? 0,
      // Until it is known, the first try can still turn up.
      ...(before && before.digest === digestOf(claimed)
        ? { since: before.since ?? before.at }
        : {}),
    };
    await tx
      .update(prReviews)
      .set({ submission, updatedAt: new Date(), ...(before ? { errorMessage: null } : {}) })
      .where(eq(prReviews.id, id));
    return { claimed, submission };
  });

  const account = noteAccount(git, id, submission);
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
        .set({
          // What an earlier try may have posted is no better known than before.
          submission: before ? { ...before, unconfirmed: true, retryAfter: undefined } : null,
          ...(before
            ? {
                errorMessage: shownWhile(
                  before.unconfirmed || before.earlier ? review.errorMessage : unconfirmed(),
                ),
              }
            : {}),
          updatedAt: new Date(),
        })
        .where(isStill(id, submission));
      throw err;
    }
    submission.account = (await account) ?? undefined;
    logger.warn({ err, prReviewId: id }, "No answer to a submitted review");
    const posted = await findPosted(git, claimed, submission).catch(() => null);
    if (posted?.sure) return confirm(git, claimed, submission, posted, userId);
    const status = statusOf(err);
    const message = unconfirmed(git.platform.type, status);
    const onceMore = by === "repo" && !again && !!status && status >= 500;
    await markUnconfirmed(id, submission, message, onceMore);
    throw new ReviewSubmitError(message);
  }
  return { review: (await record(id, submission, { userId })) ?? claimed, reviewUrl: url };
}

/**
 * Who it is posted as, kept with the claim: whoever looks for it later may be
 * signed in as someone else. Asked while it is posted, so it holds nothing up.
 */
async function noteAccount({ platform, ri }: Git, id: string, s: Submission) {
  try {
    const account = (await platform.postingAccount?.(ri)) ?? null;
    if (account)
      await db
        .update(prReviews)
        .set({
          submission: sql`jsonb_set(${prReviews.submission}, '{account}', to_jsonb(${account}::text))`,
        })
        .where(isStill(id, s));
    return account;
  } catch (err) {
    logger.warn({ err, prReviewId: id }, "Couldn't tell who a review is posted as");
    return null;
  }
}

/** The message, on a review that can still be submitted. */
const shownWhile = (message: string | null) =>
  sql`CASE WHEN ${inArray(prReviews.state, SUBMITTABLE)} THEN ${message}::text ELSE ${prReviews.errorMessage} END`;

const isStill = (id: string, s: Submission) =>
  and(eq(prReviews.id, id), sql`${prReviews.submission}->>'id' = ${s.id}`);

/** It was found on the platform. */
async function confirm(
  { platform }: Git,
  review: PrReview,
  s: Submission,
  { url: reviewUrl }: Posted,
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

async function markUnconfirmed(
  id: string,
  s: Submission,
  message = unconfirmed(),
  onceMore = false,
): Promise<void> {
  const known = {
    unconfirmed: true,
    ...(s.account ? { account: s.account } : {}),
    ...(onceMore ? { retryAfter: new Date(Date.now() + RETRY_AFTER_MS).toISOString() } : {}),
  };
  const [row] = await db
    .update(prReviews)
    .set({
      submission: sql`${prReviews.submission} || ${JSON.stringify(known)}::jsonb`,
      // It isn't about the draft of a review done again since.
      errorMessage: sql`CASE WHEN ${prReviews.submission} ? 'earlier' THEN ${prReviews.errorMessage} ELSE ${shownWhile(message)} END`,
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
    message,
  });
  if (onceMore)
    await enqueueReconcile(
      { kind: "pr-review", id },
      { reason: "submit_once_more", delayMs: RETRY_AFTER_MS + 1000 },
    ).catch((err) => logger.warn({ err, prReviewId: id }, "Couldn't queue another submit"));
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
  // A few at a time: one platform that doesn't answer keeps no other waiting for long.
  const settleNext = async () => {
    for (let review = rows.shift(); review; review = rows.shift())
      await Promise.race([settle(review), sleep(SETTLE_TIMEOUT_MS, null, { ref: false })]);
  };
  await Promise.all(Array.from({ length: 5 }, settleNext));
}

async function settle(review: PrReview): Promise<void> {
  const s = review.submission!;
  try {
    const git = await platformOf(review);
    const posted = await findPosted(git, review, s);
    if (posted?.sure) {
      await confirm(git, review, s, posted);
      return;
    }
  } catch (err) {
    logger.warn({ err, prReviewId: review.id }, "Couldn't look for a submitted review");
  }
  if (!s.unconfirmed) await markUnconfirmed(review.id, s);
}

let settling = false;
/** Starts that and returns at once: the PR watcher never waits for it. */
export function settleSubmissionsAside(): void {
  if (settling) return;
  settling = true;
  void underPollerLease("pr-review-submissions", settleSubmissions)
    .catch((err) => logger.warn({ err }, "Failed to settle submitted reviews"))
    .finally(() => (settling = false));
}
