import { describe, expect, it } from "vitest";
import { takeLines, wheelPixels } from "./terminal-wheel";

const wheel = (deltaY: number, more: Partial<WheelEvent> = {}) => ({
  deltaY,
  deltaMode: 0,
  altKey: false,
  shiftKey: false,
  ...more,
});

/** Feed deltas through, as the handler does, and say what each event produced. */
function run(deltas: number[], cell: number, whole: "trunc" | "round"): number[] {
  let carried = 0;
  return deltas.map((d) => {
    const taken = takeLines(carried, wheelPixels(wheel(d), cell, 48), cell, whole);
    carried = taken.carried;
    return taken.lines;
  });
}

describe("wheel distance, as xterm.js 5.5 scrolled", () => {
  it("reads a delta in pixels, lines or pages", () => {
    expect(wheelPixels(wheel(-100), 15, 48)).toBe(-100);
    expect(wheelPixels(wheel(3, { deltaMode: 1 }), 15, 48)).toBe(45);
    expect(wheelPixels(wheel(-1, { deltaMode: 2 }), 15, 48)).toBe(-720);
  });

  it("scrolls five times as far with Alt, and not at all with Shift", () => {
    expect(wheelPixels(wheel(20, { altKey: true }), 15, 48)).toBe(100);
    expect(wheelPixels(wheel(20, { shiftKey: true }), 15, 48)).toBe(0);
    expect(wheelPixels(wheel(0), 15, 48)).toBe(0);
  });

  it("moves the history by the delta: the lines xterm.js 5.5 moved for the same wheel", () => {
    // Measured on main (xterm 5.5, 15px cells) for these deltas in turn.
    expect(run([-30, -100, -100, -300, -15, -15, -15, -15], 15, "round")).toEqual([
      -2, -7, -6, -20, -1, -1, -1, -1,
    ]);
  });

  it("gives a program a line once a whole one has gone by", () => {
    // A trackpad's 20 events of 10px over 15px cells: 13 of them reach a line
    // (xterm.js 5.5 sent 13 reports; 6.0 sends 3).
    const lines = run(Array(20).fill(10), 15, "trunc");
    expect(lines.filter((n) => n !== 0)).toHaveLength(13);
    expect(lines.reduce((a, b) => a + b, 0)).toBe(13);
    // A mouse-wheel notch of 100px is 6 lines (6 arrow keys to less; one report).
    expect(run([100], 15, "trunc")).toEqual([6]);
    expect(run([-100, -100, -100], 15, "trunc")).toEqual([-6, -7, -7]);
  });

  it("never reports a negative zero", () => {
    expect(Object.is(takeLines(0, -3, 15, "round").lines, 0)).toBe(true);
    expect(Object.is(takeLines(0, -3, 15, "trunc").lines, 0)).toBe(true);
  });
});
