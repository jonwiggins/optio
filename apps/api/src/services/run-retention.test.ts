import { afterEach, describe, expect, it, vi } from "vitest";

const execute = vi.fn();
vi.mock("../db/client.js", () => ({ db: { execute: (...a: unknown[]) => execute(...a) } }));
const warn = vi.fn();
vi.mock("../logger.js", () => ({
  logger: { warn: (...a: unknown[]) => warn(...a), debug: vi.fn(), info: vi.fn() },
}));

import { RUN_RETENTION, pruneRunData, runRetentionDays } from "./run-retention.js";
import { isPromptPruned } from "./pruned-run.js";
import { limitPolicy } from "./deployment-settings.js";

afterEach(() => vi.unstubAllEnvs());

describe("runRetentionDays", () => {
  const days = (value: string | undefined) => {
    vi.stubEnv(RUN_RETENTION.env, value);
    return runRetentionDays();
  };

  it("keeps everything when unset, blank or 0", async () => {
    for (const raw of [undefined, "", "  ", "0"]) {
      expect(await days(raw)).toBeNull();
      expect((await limitPolicy(RUN_RETENTION)).source).toBe(
        raw === "0" ? "config" : "environment",
      );
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("reads whole days from 1 to the maximum", async () => {
    expect(await days("1")).toBe(1);
    expect(await days(" 90 ")).toBe(90);
    expect(await days("36500")).toBe(36_500);
  });

  it("keeps everything for a value it can't read, and says so once", async () => {
    for (const bad of ["-5", "1.5", "30d", "abc", "36501", "1e3"]) {
      expect(await days(bad)).toBeNull();
      expect(await limitPolicy(RUN_RETENTION)).toMatchObject({
        value: null,
        source: "config",
        configEnv: RUN_RETENTION.env,
      });
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("isPromptPruned", () => {
  it("is true only for a run the retention cleared", () => {
    expect(isPromptPruned({ metadata: { retention: { prunedAt: "2026-01-01T00:00:00Z" } } })).toBe(
      true,
    );
    expect(isPromptPruned({ metadata: null })).toBe(false);
    expect(isPromptPruned({ metadata: { run: {} } })).toBe(false);
    expect(isPromptPruned({})).toBe(false);
  });
});

describe("pruneRunData", () => {
  it("does nothing at all when retention is off", async () => {
    expect(await pruneRunData(new Date(), null)).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });
});
