import { describe, it, expect } from "vitest";
import { assessStall, describeStall, isTaskStalled, getSilentDuration } from "./is-stalled.js";

describe("isTaskStalled", () => {
  const now = new Date("2026-04-07T12:00:00Z");

  it("returns false for non-running tasks", () => {
    expect(
      isTaskStalled({ state: "completed", lastActivityAt: new Date("2026-04-07T11:00:00Z") }, now),
    ).toBe(false);
  });

  it("returns false when lastActivityAt is not set", () => {
    expect(isTaskStalled({ state: "running", lastActivityAt: null }, now)).toBe(false);
    expect(isTaskStalled({ state: "running" }, now)).toBe(false);
  });

  it("does not infer a Local stall from its old task-row timestamp", () => {
    const task = {
      state: "running",
      runTarget: "local",
      lastActivityAt: new Date("2026-04-07T11:00:00Z"),
    };
    expect(isTaskStalled(task, now)).toBe(false);
    expect(getSilentDuration(task, now)).toBe(0);
    expect(isTaskStalled({ ...task, runTarget: "cluster" }, now)).toBe(true);
  });

  it("returns false when within threshold", () => {
    // 4 minutes silent, 5 min threshold
    const lastActivity = new Date("2026-04-07T11:56:00Z");
    expect(isTaskStalled({ state: "running", lastActivityAt: lastActivity }, now, 300_000)).toBe(
      false,
    );
  });

  it("returns true when past threshold", () => {
    // 6 minutes silent, 5 min threshold
    const lastActivity = new Date("2026-04-07T11:54:00Z");
    expect(isTaskStalled({ state: "running", lastActivityAt: lastActivity }, now, 300_000)).toBe(
      true,
    );
  });

  it("returns true when exactly at threshold", () => {
    // Exactly 5 minutes
    const lastActivity = new Date("2026-04-07T11:55:00Z");
    expect(isTaskStalled({ state: "running", lastActivityAt: lastActivity }, now, 300_000)).toBe(
      true,
    );
  });

  it("accepts string dates", () => {
    const lastActivity = "2026-04-07T11:54:00Z";
    expect(isTaskStalled({ state: "running", lastActivityAt: lastActivity }, now, 300_000)).toBe(
      true,
    );
  });

  it("uses default threshold when not provided", () => {
    // 4 minutes silent — should not be stalled (default is 5 min)
    const lastActivity = new Date("2026-04-07T11:56:00Z");
    expect(isTaskStalled({ state: "running", lastActivityAt: lastActivity }, now)).toBe(false);

    // 6 minutes silent — should be stalled
    const staleActivity = new Date("2026-04-07T11:54:00Z");
    expect(isTaskStalled({ state: "running", lastActivityAt: staleActivity }, now)).toBe(true);
  });

  it("respects custom threshold", () => {
    // 2 minutes silent, 1 min threshold → stalled
    const lastActivity = new Date("2026-04-07T11:58:00Z");
    expect(isTaskStalled({ state: "running", lastActivityAt: lastActivity }, now, 60_000)).toBe(
      true,
    );
  });

  it("handles per-repo 15-minute threshold", () => {
    // 10 minutes silent, 15 min threshold → NOT stalled
    const lastActivity = new Date("2026-04-07T11:50:00Z");
    expect(isTaskStalled({ state: "running", lastActivityAt: lastActivity }, now, 900_000)).toBe(
      false,
    );

    // 16 minutes silent, 15 min threshold → stalled
    const veryStale = new Date("2026-04-07T11:44:00Z");
    expect(isTaskStalled({ state: "running", lastActivityAt: veryStale }, now, 900_000)).toBe(true);
  });
});

describe("getSilentDuration", () => {
  const now = new Date("2026-04-07T12:00:00Z");

  it("returns 0 for non-running tasks", () => {
    expect(
      getSilentDuration(
        { state: "completed", lastActivityAt: new Date("2026-04-07T11:50:00Z") },
        now,
      ),
    ).toBe(0);
  });

  it("returns 0 when lastActivityAt is not set", () => {
    expect(getSilentDuration({ state: "running" }, now)).toBe(0);
  });

  it("returns correct duration", () => {
    const lastActivity = new Date("2026-04-07T11:55:00Z");
    expect(getSilentDuration({ state: "running", lastActivityAt: lastActivity }, now)).toBe(
      300_000,
    );
  });

  it("never returns negative", () => {
    // lastActivityAt in the future (clock skew)
    const future = new Date("2026-04-07T12:05:00Z");
    expect(getSilentDuration({ state: "running", lastActivityAt: future }, now)).toBe(0);
  });
});

describe("assessStall", () => {
  const now = new Date("2026-04-07T12:00:00Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const limits = { thresholdMs: 300_000, quietWorkLimitMs: 1_800_000 };

  it("is healthy without a recorded activity, and within the threshold", () => {
    expect(assessStall({ lastActivityAt: null }, now, limits)).toEqual({
      isStale: false,
      silentForMs: 0,
      quietWork: false,
      staleReason: null,
    });
    expect(assessStall({ lastActivityAt: ago(299_999) }, now, limits)).toMatchObject({
      isStale: false,
      silentForMs: 299_999,
      quietWork: false,
    });
  });

  it("a silent run with no working processes is stale at the threshold", () => {
    expect(assessStall({ lastActivityAt: ago(300_000) }, now, limits)).toEqual({
      isStale: true,
      silentForMs: 300_000,
      quietWork: false,
      staleReason: "silent",
    });
  });

  it("issue #1014: a commit hook silent for 572s with its typechecks working is not stale", () => {
    const assessment = assessStall(
      { lastActivityAt: ago(572_000), lastProgressAt: ago(20_000) },
      now,
      limits,
    );
    expect(assessment).toEqual({
      isStale: false,
      silentForMs: 572_000,
      quietWork: true,
      staleReason: null,
    });
  });

  it("work that stopped a threshold ago no longer keeps a silent run alive", () => {
    expect(
      assessStall({ lastActivityAt: ago(900_000), lastProgressAt: ago(300_000) }, now, limits),
    ).toMatchObject({ isStale: true, staleReason: "silent" });
    expect(
      assessStall({ lastActivityAt: ago(900_000), lastProgressAt: ago(299_000) }, now, limits),
    ).toMatchObject({ isStale: false, quietWork: true });
  });

  it("a process that stays busy without output is bounded by the quiet-work limit", () => {
    expect(
      assessStall({ lastActivityAt: ago(1_799_000), lastProgressAt: ago(5_000) }, now, limits),
    ).toMatchObject({ isStale: false, quietWork: true });
    expect(
      assessStall({ lastActivityAt: ago(1_800_000), lastProgressAt: ago(5_000) }, now, limits),
    ).toEqual({
      isStale: true,
      silentForMs: 1_800_000,
      quietWork: false,
      staleReason: "quiet_work_limit",
    });
  });

  it("work seen before the last output belongs to an earlier silence or attempt", () => {
    // A retry's first sign of life is its claim: the previous attempt's
    // working processes say nothing about this one.
    expect(
      assessStall({ lastActivityAt: ago(400_000), lastProgressAt: ago(400_000) }, now, limits),
    ).toMatchObject({ isStale: true, staleReason: "silent" });
    expect(
      assessStall({ lastActivityAt: ago(400_000), lastProgressAt: ago(500_000) }, now, limits),
    ).toMatchObject({ isStale: true, staleReason: "silent" });
  });

  it("honors the configured threshold, which the quiet-work limit never shortens", () => {
    const long = { thresholdMs: 3_600_000, quietWorkLimitMs: 1_800_000 };
    expect(assessStall({ lastActivityAt: ago(3_599_000) }, now, long).isStale).toBe(false);
    expect(assessStall({ lastActivityAt: ago(3_600_000) }, now, long)).toMatchObject({
      isStale: true,
      staleReason: "silent",
    });
    // Working or not, a threshold above the limit is the whole allowance.
    expect(
      assessStall({ lastActivityAt: ago(3_600_000), lastProgressAt: ago(1_000) }, now, long),
    ).toMatchObject({ isStale: true, staleReason: "silent" });
  });

  it("with the allowance off (0 or unset) only output counts", () => {
    for (const quietWorkLimitMs of [0, undefined]) {
      expect(
        assessStall({ lastActivityAt: ago(300_000), lastProgressAt: ago(1_000) }, now, {
          thresholdMs: 300_000,
          quietWorkLimitMs,
        }),
      ).toMatchObject({ isStale: true, staleReason: "silent" });
    }
  });

  it("reads ISO strings as dates", () => {
    expect(
      assessStall(
        {
          lastActivityAt: ago(572_000).toISOString(),
          lastProgressAt: ago(20_000).toISOString(),
        },
        now,
        limits,
      ),
    ).toMatchObject({ isStale: false, quietWork: true });
  });
});

describe("describeStall", () => {
  it("names the silence, and the limit when the processes were still working", () => {
    expect(
      describeStall({ silentForMs: 572_400, staleReason: "silent" }, { quietWorkLimitMs: 1 }),
    ).toBe("Agent stalled: no activity for 572s");
    expect(
      describeStall(
        { silentForMs: 1_800_000, staleReason: "quiet_work_limit" },
        { quietWorkLimitMs: 1_800_000 },
      ),
    ).toBe(
      "Agent stalled: no output for 1800s. Its processes were still working, past the quiet-work limit of 1800s",
    );
  });
});

describe("isTaskStalled with quiet work", () => {
  const now = new Date("2026-04-07T12:00:00Z");
  const task = {
    state: "running",
    lastActivityAt: new Date("2026-04-07T11:50:00Z"),
    lastProgressAt: new Date("2026-04-07T11:59:30Z"),
  };

  it("does not flag a silent task whose processes are working", () => {
    expect(isTaskStalled(task, now, 300_000, 1_800_000)).toBe(false);
    // Without the allowance, silence alone decides (as before).
    expect(isTaskStalled(task, now, 300_000)).toBe(true);
    expect(getSilentDuration(task, now)).toBe(600_000);
  });
});
