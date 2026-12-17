import { describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { installTouchWheel } from "./terminal-touch";

/** As much of a terminal as a finger drag touches. Cells are 17px high (no renderer here). */
function fakeTerminal(opts: { tracking?: boolean; history?: number } = {}) {
  const screen = document.createElement("div");
  screen.className = "xterm-screen";
  const element = document.createElement("div");
  element.appendChild(screen);
  const scrollLines = vi.fn();
  const term = {
    element,
    modes: { mouseTrackingMode: opts.tracking ? "any" : "none" },
    buffer: { active: { baseY: opts.history ?? 100 } },
    scrollLines,
  } as unknown as Terminal;
  return { term, screen, scrollLines };
}

function touch(target: HTMLElement, type: string, y?: number): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", {
    value: y === undefined ? [] : [{ clientX: 40, clientY: y }],
  });
  target.dispatchEvent(event);
  return event;
}

describe("a finger on a terminal", () => {
  it("scrolls the history a line per line moved, back and forth", () => {
    const { term, scrollLines } = fakeTerminal();
    const container = document.createElement("div");
    const uninstall = installTouchWheel(term, container);
    touch(container, "touchstart", 300);
    // Finger down the screen: back through the history.
    expect(touch(container, "touchmove", 310).defaultPrevented).toBe(true);
    expect(scrollLines).not.toHaveBeenCalled();
    touch(container, "touchmove", 340);
    expect(scrollLines).toHaveBeenLastCalledWith(-2);
    // The rest of a line is kept for the next move.
    touch(container, "touchmove", 352);
    expect(scrollLines).toHaveBeenLastCalledWith(-1);
    // Finger back up: toward the latest output.
    touch(container, "touchmove", 250);
    expect(scrollLines).toHaveBeenLastCalledWith(5);
    expect(scrollLines.mock.calls.flat().reduce((a, b) => a + b, 0)).toBe(2);

    touch(container, "touchend");
    scrollLines.mockClear();
    touch(container, "touchmove", 100);
    expect(scrollLines).not.toHaveBeenCalled();

    uninstall();
    touch(container, "touchstart", 300);
    touch(container, "touchmove", 400);
    expect(scrollLines).not.toHaveBeenCalled();
  });

  it("leaves the touch to the page when there is no history to scroll", () => {
    const { term, scrollLines } = fakeTerminal({ history: 0 });
    const container = document.createElement("div");
    installTouchWheel(term, container);
    touch(container, "touchstart", 300);
    expect(touch(container, "touchmove", 400).defaultPrevented).toBe(false);
    expect(scrollLines).not.toHaveBeenCalled();
  });

  it("ignores a second finger", () => {
    const { term, scrollLines } = fakeTerminal();
    const container = document.createElement("div");
    installTouchWheel(term, container);
    touch(container, "touchstart", 300);
    const pinch = new Event("touchmove", { bubbles: true, cancelable: true });
    Object.defineProperty(pinch, "touches", {
      value: [
        { clientX: 40, clientY: 400 },
        { clientX: 90, clientY: 200 },
      ],
    });
    container.dispatchEvent(pinch);
    expect(pinch.defaultPrevented).toBe(false);
    expect(scrollLines).not.toHaveBeenCalled();
  });

  it("sends wheel events, not scrolling, to a program that tracks the mouse", () => {
    const { term, screen, scrollLines } = fakeTerminal({ tracking: true });
    const container = document.createElement("div");
    installTouchWheel(term, container);
    const wheels: [number, number][] = [];
    screen.addEventListener("wheel", (e) => {
      const wheel = e as WheelEvent;
      wheels.push([wheel.deltaY, wheel.deltaMode]);
    });
    touch(container, "touchstart", 300);
    expect(touch(container, "touchmove", 260).defaultPrevented).toBe(true);
    // One event of one line per line moved (40px over 17px cells), finger up = down.
    const line = WheelEvent.DOM_DELTA_LINE;
    expect(wheels).toEqual([
      [1, line],
      [1, line],
    ]);
    touch(container, "touchmove", 300);
    expect(wheels.slice(2)).toEqual([
      [-1, line],
      [-1, line],
    ]);
    expect(scrollLines).not.toHaveBeenCalled();
  });
});
