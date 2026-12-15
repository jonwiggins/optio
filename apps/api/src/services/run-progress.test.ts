import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunProbe } from "@optio/container-runtime";
import { QuietWorkJudge, watchQuietWork } from "./run-progress.js";

const PID = 14274;

/** A probe of supervisor `PID` at `atMs` on the pod's clock, its tree having used `cpuMs` of CPU. */
function probe(atMs: number, cpuMs: number, over: Partial<RunProbe> = {}): RunProbe {
  return {
    pid: PID,
    startTime: "13722091",
    cpuTicks: Math.round(cpuMs / 10),
    ticksPerSecond: 100,
    uptimeMs: 1_000_000 + atMs,
    ...over,
  };
}

describe("QuietWorkJudge", () => {
  const judge = () => new QuietWorkJudge({ pid: PID, minCpuFraction: 0.05 });

  it("needs two readings: the first is only a baseline", () => {
    const j = judge();
    expect(j.observe(probe(0, 86_000))).toBe(false);
    expect(j.observe(probe(30_000, 116_000))).toBe(true);
  });

  it("a typecheck burning CPU is work; an agent waiting on a stuck command is not", () => {
    const working = judge();
    working.observe(probe(0, 0));
    // A whole core for the 30 s between readings.
    expect(working.observe(probe(30_000, 30_000))).toBe(true);

    const stuck = judge();
    stuck.observe(probe(0, 0));
    // What an idle harness burns waiting on `sleep`: ~1.3% of a core.
    expect(stuck.observe(probe(30_000, 390))).toBe(false);
    // No CPU at all.
    expect(stuck.observe(probe(60_000, 390))).toBe(false);
  });

  it("counts work at the threshold share of one core, not below", () => {
    const j = judge();
    j.observe(probe(0, 0));
    expect(j.observe(probe(10_000, 490))).toBe(false);
    expect(j.observe(probe(20_000, 490 + 500))).toBe(true);
  });

  it("each reading is judged against the one before it, not the first", () => {
    const j = judge();
    j.observe(probe(0, 0));
    expect(j.observe(probe(30_000, 30_000))).toBe(true);
    // The work stopped: the CPU used before says nothing about now.
    expect(j.observe(probe(60_000, 30_100))).toBe(false);
  });

  it("another attempt's supervisor gives no credit, and resets the baseline", () => {
    const j = judge();
    j.observe(probe(0, 0));
    // A newer attempt runs in the same run directory.
    expect(j.observe(probe(30_000, 30_000, { pid: PID + 1 }))).toBe(false);
    // Back to this attempt's: a baseline again, not a comparison across the gap.
    expect(j.observe(probe(60_000, 90_000))).toBe(false);
    expect(j.observe(probe(90_000, 120_000))).toBe(true);
  });

  it("a reused pid (another start time) is another process", () => {
    const j = new QuietWorkJudge({ pid: null, minCpuFraction: 0.05 });
    j.observe(probe(0, 0));
    expect(j.observe(probe(30_000, 30_000, { startTime: "99" }))).toBe(false);
    expect(j.observe(probe(60_000, 60_000, { startTime: "99" }))).toBe(true);
  });

  it("no reading (the run ended, the pod is gone) is no evidence", () => {
    const j = judge();
    j.observe(probe(0, 0));
    expect(j.observe(null)).toBe(false);
    expect(j.observe(probe(60_000, 60_000))).toBe(false);
  });

  it("a total that went down (a process left the tree) or a clock that did not move is no evidence", () => {
    const j = judge();
    j.observe(probe(0, 50_000));
    expect(j.observe(probe(30_000, 20_000))).toBe(false);
    expect(j.observe(probe(30_000, 80_000))).toBe(false);
  });

  it("reset forgets the baseline", () => {
    const j = judge();
    j.observe(probe(0, 0));
    j.reset();
    expect(j.observe(probe(30_000, 30_000))).toBe(false);
  });
});

describe("watchQuietWork", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A pod whose run uses `cpuShare()` of a core; its clock is the test's. */
  function pod(cpuShare: () => number) {
    const start = Date.now();
    let last = start;
    let cpuMs = 0;
    const read = vi.fn(async (): Promise<RunProbe | null> => {
      cpuMs += (Date.now() - last) * cpuShare();
      last = Date.now();
      return probe(Date.now() - start, cpuMs);
    });
    return read;
  }

  function watch(read: () => Promise<RunProbe | null>) {
    const record = vi.fn(async (_at: Date) => {});
    const watching = watchQuietWork({
      probe: read,
      record,
      pid: PID,
      intervalMs: 30_000,
      minCpuFraction: 0.05,
    });
    return { record, watching };
  }

  it("issue #1014: a commit hook silent for ten minutes with typechecks running keeps recording work", async () => {
    const read = pod(() => 1.5);
    const { record, watching } = watch(read);
    await vi.advanceTimersByTimeAsync(600_000);
    watching.stop();
    // The first reading is the baseline; every one after it found work.
    expect(read).toHaveBeenCalledTimes(20);
    expect(record).toHaveBeenCalledTimes(19);
    expect(record.mock.calls[0][0]).toEqual(new Date("2026-12-15T12:01:00Z"));
    expect(record.mock.calls.at(-1)![0]).toEqual(new Date("2026-12-15T12:10:00Z"));
  });

  it("a genuinely stuck command records nothing, however long the stream stays open", async () => {
    const read = pod(() => 0.013);
    const { record, watching } = watch(read);
    await vi.advanceTimersByTimeAsync(3_600_000);
    watching.stop();
    expect(read).toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("work that stops stops being recorded", async () => {
    let share = 1;
    const { record, watching } = watch(pod(() => share));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(record).toHaveBeenCalledTimes(3);
    share = 0;
    await vi.advanceTimersByTimeAsync(600_000);
    watching.stop();
    expect(record).toHaveBeenCalledTimes(3);
  });

  it("does not probe a run that is printing: its output is its sign of life", async () => {
    const read = pod(() => 1);
    const { record, watching } = watch(read);
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      watching.noteOutput();
    }
    expect(read).not.toHaveBeenCalled();
    // The output stops: the next whole silent interval is the baseline.
    await vi.advanceTimersByTimeAsync(90_000);
    watching.stop();
    expect(read).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("output during a reading discards it", async () => {
    const read = pod(() => 1);
    const { record, watching } = watch(read);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(1);
    // The second reading is in flight when a line arrives.
    read.mockImplementationOnce(async () => {
      watching.noteOutput();
      return probe(60_000, 60_000);
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(record).not.toHaveBeenCalled();
    watching.stop();
  });

  it("stops with the stream: no reading, no write afterwards", async () => {
    const read = pod(() => 1);
    const { record, watching } = watch(read);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(record).toHaveBeenCalledTimes(1);
    watching.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("a reading that lands after the stop writes nothing (a cancelled run stays cancelled)", async () => {
    let answer: (p: RunProbe) => void = () => {};
    const read = vi
      .fn<() => Promise<RunProbe | null>>()
      .mockResolvedValueOnce(probe(0, 0))
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const { record, watching } = watch(read);
    await vi.advanceTimersByTimeAsync(60_000);
    watching.stop();
    answer(probe(30_000, 30_000));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(record).not.toHaveBeenCalled();
  });

  it("a failing probe or write is survived: the next reading starts over", async () => {
    const read = pod(() => 1);
    read.mockRejectedValueOnce(new Error("exec failed"));
    const { record, watching } = watch(read);
    record.mockRejectedValueOnce(new Error("database down"));
    await vi.advanceTimersByTimeAsync(150_000);
    watching.stop();
    // Failed, baseline, work (write failed), work, work.
    expect(read).toHaveBeenCalledTimes(5);
    expect(record).toHaveBeenCalledTimes(3);
  });

  it("one reading at a time: a slow probe is not overlapped", async () => {
    let answer: (p: RunProbe | null) => void = () => {};
    const read = vi.fn(() => new Promise<RunProbe | null>((resolve) => (answer = resolve)));
    const { watching } = watch(read);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(1);
    answer(null);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(2);
    watching.stop();
  });
});
