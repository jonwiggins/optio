import { AlertCircle } from "lucide-react";

/** A review that was submitted without an answer: a person has to look whether it arrived. */
export function ReviewUnconfirmedNotice({
  review,
}: {
  review: {
    state: string;
    prUrl: string;
    submission?: { unconfirmed?: boolean; earlier?: boolean } | null;
    errorMessage: string | null;
  };
}) {
  if (!review.submission?.unconfirmed || !["ready", "stale"].includes(review.state)) return null;
  return (
    <div role="alert" className="shrink-0 border-b border-warning/20 bg-warning/5">
      <div className="page-column flex items-start gap-3 py-3 text-sm">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        <p className="min-w-0">
          {review.submission.earlier
            ? "Optio couldn't confirm that an earlier draft of this review was posted."
            : (review.errorMessage ?? "Optio couldn't confirm that this review was posted.")}{" "}
          <a href={review.prUrl} target="_blank" rel="noreferrer" className="underline">
            Open the pull request
          </a>
        </p>
      </div>
    </div>
  );
}
