/**
 * How long posting a review may take in all. GitLab and CodeCommit take its
 * line comments one by one, so this covers many requests.
 */
export const REVIEW_POST_TIMEOUT_MS = 120_000;
/** A read, or GitHub's single request. */
export const REVIEW_REQUEST_TIMEOUT_MS = 30_000;

const plain = (text: string) => text.replace(/\r\n/g, "\n").trim();
/** Whether something on the platform is the review that was sent. */
export const isPostedReview = (
  posted: { body?: string | null; at?: string | Date | null },
  sent: { body: string; since: Date },
) =>
  plain(posted.body ?? "") === plain(sent.body) &&
  !!posted.at &&
  +new Date(posted.at) >= +sent.since;
