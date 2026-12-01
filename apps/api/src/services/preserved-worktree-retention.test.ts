import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../logger.js", () => ({ logger: { warn, info: vi.fn(), error: vi.fn() } }));

import {
  MIN_PRESERVED_WORKTREE_RETENTION_MS,
  preservedWorktreeExpired,
  preservedWorktreeRetentionMs,
} from "./preserved-worktree-retention.js";

const ENV = "OPTIO_PRESERVED_WORKTREE_RETENTION_MS";
const DAY = 24 * 60 * 60_000;

describe("OPTIO_PRESERVED_WORKTREE_RETENTION_MS", () => {
  beforeEach(() => warn.mockClear());
  afterEach(() => vi.unstubAllEnvs());

  it("is off when unset, empty or 0, without a warning", () => {
    for (const value of [undefined, "", "   ", "0"]) {
      vi.stubEnv(ENV, value);
      expect(preservedWorktreeRetentionMs()).toBe(0);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("reads a whole number of milliseconds", () => {
    vi.stubEnv(ENV, String(DAY));
    expect(preservedWorktreeRetentionMs()).toBe(DAY);
    vi.stubEnv(ENV, ` ${MIN_PRESERVED_WORKTREE_RETENTION_MS} `);
    expect(preservedWorktreeRetentionMs()).toBe(MIN_PRESERVED_WORKTREE_RETENTION_MS);
    expect(warn).not.toHaveBeenCalled();
  });

  // A value that deletes work must not be guessed at: `24h` used to be read
  // as 24 ms, which released every cancelled or failed task's worktree on
  // the next sweep.
  it.each(["24h", "7d", "30m", "86400000ms", "1.5", "1e9", "-60000", "0x5265c00", "one day"])(
    "stays off for %j and says so",
    (value) => {
      vi.stubEnv(ENV, value);
      expect(preservedWorktreeRetentionMs()).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatchObject({ value });
      expect(warn.mock.calls[0][1]).toContain(ENV);
      expect(warn.mock.calls[0][1]).toContain("retention stays off");
    },
  );

  it("stays off below the minimum (a value meant as seconds or hours)", () => {
    for (const value of ["1", "24", "3600", String(MIN_PRESERVED_WORKTREE_RETENTION_MS - 1)]) {
      vi.stubEnv(ENV, value);
      expect(preservedWorktreeRetentionMs()).toBe(0);
    }
    expect(warn).toHaveBeenCalledTimes(4);
    expect(warn.mock.calls[0][1]).toContain("minimum");
  });

  it("stays off for a number too large to be exact", () => {
    vi.stubEnv(ENV, "9".repeat(30));
    expect(preservedWorktreeRetentionMs()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns once per refused value, not on every read", () => {
    vi.stubEnv(ENV, "48h");
    for (let i = 0; i < 5; i++) expect(preservedWorktreeRetentionMs()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    vi.stubEnv(ENV, "2d");
    expect(preservedWorktreeRetentionMs()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("a refused value releases nothing, however old the task", () => {
    const task = {
      state: "failed",
      worktreeState: "preserved",
      recoveryRequired: false,
      updatedAt: new Date(Date.now() - 365 * DAY),
    };
    vi.stubEnv(ENV, "24h");
    expect(preservedWorktreeExpired(task)).toBe(false);
    vi.stubEnv(ENV, String(DAY));
    expect(preservedWorktreeExpired(task)).toBe(true);
  });
});
