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
      rejectedCommitSha: null,
    });
  });

  it("returns approved for APPROVED review", () => {
    expect(determineReviewStatus([{ state: "APPROVED", body: "LGTM" }])).toEqual({
      status: "approved",
      comments: "",
      rejectedCommitSha: null,
    });
  });

  it("returns changes_requested with body and no commit when absent", () => {
    expect(determineReviewStatus([{ state: "CHANGES_REQUESTED", body: "Fix the tests" }])).toEqual({
      status: "changes_requested",
      comments: "Fix the tests",
      rejectedCommitSha: null,
    });
  });

  it("ignores COMMENTED and DISMISSED reviews for status", () => {
    expect(
      determineReviewStatus([{ state: "COMMENTED", body: "Nice work" }, { state: "DISMISSED" }]),
    ).toEqual({ status: "pending", comments: "", rejectedCommitSha: null });
  });

  it("uses latest substantive review", () => {
    expect(
      determineReviewStatus([
        { state: "CHANGES_REQUESTED", body: "Fix X" },
        { state: "APPROVED", body: "Fixed" },
      ]),
    ).toEqual({ status: "approved", comments: "", rejectedCommitSha: null });
  });

  it("returns the commit of the open change request", () => {
    expect(
      determineReviewStatus([
        { state: "CHANGES_REQUESTED", body: "Fix", commitId: "commit-1" },
        { state: "APPROVED", body: "", author: "bob" },
      ]),
    ).toMatchObject({ status: "changes_requested", rejectedCommitSha: "commit-1" });
  });

  it("takes the latest review per author, ignoring later COMMENTED reviews", () => {
    expect(
      determineReviewStatus([
        { author: "alice", state: "CHANGES_REQUESTED", body: "Fix", commitId: "commit-1" },
        { author: "alice", state: "COMMENTED", body: "nit", commitId: "commit-2" },
      ]).rejectedCommitSha,
    ).toBe("commit-1");
  });

  it("drops a change request whose author later approved or dismissed it", () => {
    for (const state of ["APPROVED", "DISMISSED"]) {
      expect(
        determineReviewStatus([
          { author: "alice", state: "CHANGES_REQUESTED", body: "Fix", commitId: "commit-1" },
          { author: "alice", state, body: "", commitId: "commit-2" },
        ]).rejectedCommitSha,
      ).toBeNull();
    }
  });

  it("picks deterministically the latest open change request among several", () => {
    expect(
      determineReviewStatus([
        { author: "alice", state: "CHANGES_REQUESTED", body: "Fix A", commitId: "commit-1" },
        { author: "bob", state: "CHANGES_REQUESTED", body: "Fix B", commitId: "commit-2" },
      ]).rejectedCommitSha,
    ).toBe("commit-2");
  });

  it("returns null when the open change request has no commitId", () => {
    expect(
      determineReviewStatus([
        { author: "alice", state: "CHANGES_REQUESTED", body: "Fix", commitId: "commit-1" },
        { author: "bob", state: "CHANGES_REQUESTED", body: "Fix" },
      ]).rejectedCommitSha,
    ).toBeNull();
  });
});
