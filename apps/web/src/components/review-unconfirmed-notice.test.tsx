import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ReviewUnconfirmedNotice } from "./review-unconfirmed-notice";

afterEach(cleanup);
const review = {
  state: "ready",
  prUrl: "https://example.test/pull/1",
  submission: { unconfirmed: true },
  errorMessage: "Optio couldn't confirm that this review was posted.",
};

describe("ReviewUnconfirmedNotice", () => {
  it("says a submitted review may not have arrived, and links to the pull request", () => {
    render(<ReviewUnconfirmedNotice review={review} />);
    expect(screen.getByRole("alert").textContent).toContain("couldn't confirm");
    expect(screen.getByRole("link").getAttribute("href")).toBe(review.prUrl);
  });

  it("says it is about the earlier draft once the review was done again", () => {
    render(
      <ReviewUnconfirmedNotice
        review={{ ...review, submission: { unconfirmed: true, earlier: true }, errorMessage: null }}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("an earlier draft of this review");
  });

  it("shows nothing while it is being submitted, or once it is settled", () => {
    for (const over of [{ submission: {} }, { submission: null }, { state: "submitted" }])
      render(<ReviewUnconfirmedNotice review={{ ...review, ...over }} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
