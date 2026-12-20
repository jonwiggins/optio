import { describe, it, expect } from "vitest";
import { determineCheckStatus, determineReviewStatus } from "./pr-watcher-worker.js";

describe("determineCheckStatus", () => {
  it("returns none for empty check runs", () => {
    expect(determineCheckStatus([])).toBe("none");
  });

  it("returns pending when some checks are still running", () => {
    expect(
      determineCheckStatus([
        { status: "completed", conclusion: "success" },
        { status: "in_progress", conclusion: null },
      ]),
    ).toBe("pending");
  });

  it("returns passing when all checks succeed", () => {
    expect(
      determineCheckStatus([
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "success" },
      ]),
    ).toBe("passing");
  });

  it("treats skipped as passing", () => {
    expect(
      determineCheckStatus([
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "skipped" },
      ]),
    ).toBe("passing");
  });

  it("treats neutral as passing (e.g. a scanner reporting non-blocking findings)", () => {
    expect(
      determineCheckStatus([
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "neutral" },
      ]),
    ).toBe("passing");
  });

  it("returns failing when a check is cancelled", () => {
    expect(
      determineCheckStatus([
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "cancelled" },
      ]),
    ).toBe("failing");
  });

  it("returns failing when any check fails", () => {
    expect(
      determineCheckStatus([
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "failure" },
      ]),
    ).toBe("failing");
  });
});

describe("determineReviewStatus", () => {
  it("returns none for no reviews", () => {
    expect(determineReviewStatus([])).toEqual({
      status: "none",
      comments: "",
      changesRequestedReviewId: null,
    });
  });

  it("returns approved for APPROVED review", () => {
    expect(determineReviewStatus([{ state: "APPROVED", body: "LGTM" }])).toEqual({
      status: "approved",
      comments: "",
      changesRequestedReviewId: null,
    });
  });

  it("returns changes_requested with body and no identity when absent", () => {
    expect(determineReviewStatus([{ state: "CHANGES_REQUESTED", body: "Fix the tests" }])).toEqual({
      status: "changes_requested",
      comments: "Fix the tests",
      changesRequestedReviewId: null,
    });
  });

  it("ignores COMMENTED and DISMISSED reviews for status", () => {
    expect(
      determineReviewStatus([{ state: "COMMENTED", body: "Nice work" }, { state: "DISMISSED" }]),
    ).toEqual({ status: "pending", comments: "", changesRequestedReviewId: null });
  });

  it("uses latest substantive review", () => {
    expect(
      determineReviewStatus([
        { state: "CHANGES_REQUESTED", body: "Fix X" },
        { state: "APPROVED", body: "Fixed" },
      ]),
    ).toEqual({ status: "approved", comments: "", changesRequestedReviewId: null });
  });

  it("returns the id of the open change request", () => {
    expect(
      determineReviewStatus([
        { state: "CHANGES_REQUESTED", body: "Fix", id: "101" },
        { state: "APPROVED", body: "", author: "bob" },
      ]),
    ).toMatchObject({ status: "changes_requested", changesRequestedReviewId: "101" });
  });

  it("takes the latest review per author, ignoring later COMMENTED reviews", () => {
    expect(
      determineReviewStatus([
        { author: "alice", state: "CHANGES_REQUESTED", body: "Fix", id: "101" },
        { author: "alice", state: "COMMENTED", body: "nit", id: "102" },
      ]).changesRequestedReviewId,
    ).toBe("101");
  });

  it("drops a change request whose author later approved or dismissed it", () => {
    for (const state of ["APPROVED", "DISMISSED"]) {
      expect(
        determineReviewStatus([
          { author: "alice", state: "CHANGES_REQUESTED", body: "Fix", id: "101" },
          { author: "alice", state, body: "", id: "102" },
        ]).changesRequestedReviewId,
      ).toBeNull();
    }
  });

  it("picks the latest open change request deterministically for numeric ids", () => {
    const reviews = [
      { author: "alice", state: "CHANGES_REQUESTED", body: "Fix A", id: "100" },
      { author: "bob", state: "CHANGES_REQUESTED", body: "Fix B", id: "200" },
    ];
    expect(determineReviewStatus(reviews).changesRequestedReviewId).toBe("200");
    expect(determineReviewStatus([...reviews].reverse()).changesRequestedReviewId).toBe("200");
  });

  it("returns the remaining older request when the newest one is dismissed", () => {
    expect(
      determineReviewStatus([
        { author: "alice", state: "CHANGES_REQUESTED", body: "Fix A", id: "100" },
        { author: "bob", state: "CHANGES_REQUESTED", body: "Fix B", id: "200" },
        { author: "bob", state: "DISMISSED", body: "", id: "201" },
      ]),
    ).toMatchObject({ status: "changes_requested", changesRequestedReviewId: "100" });
  });

  it("returns null when the open change request has no id", () => {
    expect(
      determineReviewStatus([
        { author: "alice", state: "CHANGES_REQUESTED", body: "Fix", id: "101" },
        { author: "bob", state: "CHANGES_REQUESTED", body: "Fix" },
      ]).changesRequestedReviewId,
    ).toBeNull();
  });
});
