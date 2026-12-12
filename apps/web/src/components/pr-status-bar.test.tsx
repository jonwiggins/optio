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

  it("shows no check control without a PR", () => {
    render(<PrStatusBar checksStatus="none" />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
