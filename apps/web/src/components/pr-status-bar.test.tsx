import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PrStatusBar } from "./pr-status-bar";

const prUrl = "https://github.com/acme/web/pull/742";

describe("PrStatusBar", () => {
  afterEach(cleanup);

  it.each(["none", "unknown", null, undefined])(
    "offers neutral check details for a PR when the watcher reports %s",
    (status) => {
      render(<PrStatusBar prUrl={prUrl} checksStatus={status} />);
      expect(screen.getByRole("button", { name: "CI checks" }).getAttribute("aria-expanded")).toBe(
        "false",
      );
      expect(screen.queryByText("No CI")).toBeNull();
    },
  );

  it.each(["passing", "failing", "pending"])("preserves the %s aggregate", (status) => {
    render(<PrStatusBar prUrl={prUrl} checksStatus={status} />);
    expect(screen.getByRole("button", { name: `CI: ${status}` })).toBeTruthy();
  });

  it("keeps the neutral control on GitLab and omits it for CodeCommit", () => {
    const { rerender } = render(
      <PrStatusBar prUrl="https://gitlab.com/acme/web/-/merge_requests/7" checksStatus="none" />,
    );
    expect(screen.getByRole("button", { name: "CI checks" })).toBeTruthy();
    rerender(
      <PrStatusBar
        prUrl="https://us-east-1.console.aws.amazon.com/codesuite/codecommit/repositories/web/pull-requests/7"
        checksStatus="none"
        reviewStatus="approved"
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText("CI checks")).toBeNull();
    expect(screen.getByText("Review: approved")).toBeTruthy();
  });

  it("shows no check control without a PR", () => {
    render(<PrStatusBar checksStatus="none" />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
