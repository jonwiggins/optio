export const REVIEW_CLAIM_LEASE_MS = 5 * 60_000;

export interface ReviewEpisodeMarker {
  ciPassReviewed?: unknown;
  ciPassReviewedHead?: unknown;
  ciPassReviewLeaseUntil?: unknown;
  ciPassReviewClaimId?: unknown;
}

export function reviewClaimLeaseUntil(now: Date = new Date()): string {
  return new Date(now.getTime() + REVIEW_CLAIM_LEASE_MS).toISOString();
}

export function reviewClaimExpired(
  metadata: ReviewEpisodeMarker | null | undefined,
  now: Date,
): boolean {
  const lease = metadata?.ciPassReviewLeaseUntil;
  if (typeof lease !== "string") return false;
  const until = Date.parse(lease);
  return !Number.isFinite(until) || until <= now.getTime();
}

export function reviewCatchupDone(
  metadata: ReviewEpisodeMarker | null | undefined,
  currentHeadSha: string | null,
  completedReviewSubtask: boolean,
  now: Date,
): boolean {
  if (metadata?.ciPassReviewed !== true) {
    return metadata?.ciPassReviewed === false ? false : completedReviewSubtask;
  }
  const markerHead =
    typeof metadata.ciPassReviewedHead === "string" ? metadata.ciPassReviewedHead : null;
  if (markerHead !== null && currentHeadSha !== null && markerHead !== currentHeadSha) return false;
  if (reviewClaimExpired(metadata, now)) return completedReviewSubtask;
  return true;
}
