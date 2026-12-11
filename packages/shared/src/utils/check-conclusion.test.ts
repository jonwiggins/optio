import { describe, expect, it } from "vitest";
import {
  classifyCheckConclusion,
  summarizeCheckOutcomes,
  type CheckOutcome,
  type ChecksSummary,
} from "./check-conclusion.js";

describe("classifyCheckConclusion", () => {
  it.each<[string | null | undefined, string | null | undefined, CheckOutcome]>([
    ["success", "completed", "passing"],
    ["neutral", "completed", "passing"],
    ["skipped", "completed", "passing"],
    ["failure", "completed", "failing"],
    ["cancelled", "completed", "failing"],
    ["timed_out", "completed", "failing"],
    ["action_required", "completed", "failing"],
    ["startup_failure", "completed", "failing"],
    ["stale", "completed", "failing"],
    // GraphQL's upper case reads the same.
    ["SUCCESS", "COMPLETED", "passing"],
    ["NEUTRAL", "COMPLETED", "passing"],
    ["STALE", "COMPLETED", "failing"],
    ["STARTUP_FAILURE", "COMPLETED", "failing"],
    // A conclusion nobody knows yet fails, and so does a completed check without one.
    ["something_new", "completed", "failing"],
    [null, "completed", "failing"],
    // Not completed: pending, whatever the conclusion.
    [null, "queued", "pending"],
    [null, "in_progress", "pending"],
    [null, "IN_PROGRESS", "pending"],
    [null, "waiting", "pending"],
    ["failure", "in_progress", "pending"],
    // No status: pending, whatever the conclusion.
    ["success", undefined, "pending"],
    ["success", null, "pending"],
    ["timed_out", undefined, "pending"],
    [null, undefined, "pending"],
    [undefined, null, "pending"],
  ])("%s / %s is %s", (conclusion, status, expected) => {
    expect(classifyCheckConclusion(conclusion, status)).toBe(expected);
  });
});

describe("summarizeCheckOutcomes", () => {
  const ok = { status: "completed", conclusion: "success" };
  const neutral = { status: "completed", conclusion: "neutral" };
  const stale = { status: "completed", conclusion: "stale" };
  const timedOut = { status: "completed", conclusion: "timed_out" };
  const running = { status: "in_progress", conclusion: null };

  it.each<[string, { status: string; conclusion: string | null }[], ChecksSummary, ChecksSummary]>([
    // name, checks, default (wait for all), failEarly
    ["no checks", [], "none", "none"],
    ["all passing", [ok, neutral], "passing", "passing"],
    ["one still running", [ok, running], "pending", "pending"],
    ["one stale", [ok, stale], "failing", "failing"],
    ["one timed out", [neutral, timedOut], "failing", "failing"],
    ["a failure while one still runs", [timedOut, running], "pending", "failing"],
  ])("%s", (_name, checks, waiting, early) => {
    expect(summarizeCheckOutcomes(checks)).toBe(waiting);
    expect(summarizeCheckOutcomes(checks, { failEarly: true })).toBe(early);
  });
});
