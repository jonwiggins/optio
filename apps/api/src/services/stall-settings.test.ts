import { afterEach, describe, expect, it, vi } from "vitest";
import {
  quietWorkMinCpuFraction,
  quietWorkProbeIntervalMs,
  stallLimits,
  stallQuietWorkLimitMs,
  stallThresholdMs,
} from "./stall-settings.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("stallThresholdMs", () => {
  it("is the repo's override, else the deployment's, else five minutes", () => {
    expect(stallThresholdMs(null)).toBe(300_000);
    expect(stallThresholdMs({ stallThresholdMs: null })).toBe(300_000);
    expect(stallThresholdMs({ stallThresholdMs: 1_200_000 })).toBe(1_200_000);
    vi.stubEnv("OPTIO_STALL_THRESHOLD_MS", "60000");
    expect(stallThresholdMs(undefined)).toBe(60_000);
    expect(stallThresholdMs({ stallThresholdMs: 1_200_000 })).toBe(1_200_000);
  });

  it("ignores a value that would fail every run at once", () => {
    expect(stallThresholdMs({ stallThresholdMs: 0 })).toBe(300_000);
    expect(stallThresholdMs({ stallThresholdMs: -5 })).toBe(300_000);
    vi.stubEnv("OPTIO_STALL_THRESHOLD_MS", "soon");
    expect(stallThresholdMs(null)).toBe(300_000);
    vi.stubEnv("OPTIO_STALL_THRESHOLD_MS", "0");
    expect(stallThresholdMs(null)).toBe(300_000);
  });
});

describe("stallQuietWorkLimitMs", () => {
  it("defaults to thirty minutes, takes the deployment's, and 0 turns the allowance off", () => {
    expect(stallQuietWorkLimitMs()).toBe(1_800_000);
    vi.stubEnv("OPTIO_STALL_QUIET_WORK_LIMIT_MS", "3600000");
    expect(stallQuietWorkLimitMs()).toBe(3_600_000);
    vi.stubEnv("OPTIO_STALL_QUIET_WORK_LIMIT_MS", "0");
    expect(stallQuietWorkLimitMs()).toBe(0);
    vi.stubEnv("OPTIO_STALL_QUIET_WORK_LIMIT_MS", "forever");
    expect(stallQuietWorkLimitMs()).toBe(1_800_000);
    vi.stubEnv("OPTIO_STALL_QUIET_WORK_LIMIT_MS", "-1");
    expect(stallQuietWorkLimitMs()).toBe(1_800_000);
  });
});

describe("stallLimits", () => {
  it("pairs a repo's threshold with the deployment's quiet-work limit", () => {
    expect(stallLimits({ stallThresholdMs: 900_000 })).toEqual({
      thresholdMs: 900_000,
      quietWorkLimitMs: 1_800_000,
    });
    expect(stallLimits(null)).toEqual({ thresholdMs: 300_000, quietWorkLimitMs: 1_800_000 });
  });
});

describe("quietWorkProbeIntervalMs", () => {
  it("fits several readings into the threshold, at most every 30 s and at least every second", () => {
    expect(quietWorkProbeIntervalMs(300_000)).toBe(30_000);
    expect(quietWorkProbeIntervalMs(3_600_000)).toBe(30_000);
    expect(quietWorkProbeIntervalMs(60_000)).toBe(12_000);
    expect(quietWorkProbeIntervalMs(3_000)).toBe(1_000);
    vi.stubEnv("OPTIO_STALL_PROBE_INTERVAL_MS", "10000");
    expect(quietWorkProbeIntervalMs(300_000)).toBe(10_000);
    expect(quietWorkProbeIntervalMs(20_000)).toBe(4_000);
  });
});

describe("quietWorkMinCpuFraction", () => {
  it("is 5% of one core unless the deployment says otherwise", () => {
    expect(quietWorkMinCpuFraction()).toBe(0.05);
    vi.stubEnv("OPTIO_STALL_PROBE_MIN_CPU_PERCENT", "20");
    expect(quietWorkMinCpuFraction()).toBe(0.2);
    for (const bad of ["0", "-3", "lots", "500"]) {
      vi.stubEnv("OPTIO_STALL_PROBE_MIN_CPU_PERCENT", bad);
      expect(quietWorkMinCpuFraction()).toBe(0.05);
    }
  });
});
