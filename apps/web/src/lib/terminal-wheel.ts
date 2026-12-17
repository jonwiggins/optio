import type { Terminal as XTerm } from "@xterm/xterm";

/**
 * How far a wheel or trackpad scrolls a terminal: what xterm.js 5.5 did,
 * which is what people's hands know. xterm.js 6 changed all three cases:
 *
 * - **history** (no full-screen program): 6 moves 50px per wheel "notch"
 *   whatever the delta (a mouse-wheel notch of 100px moved 7 lines and now
 *   moves 3); 5.5 moved by the delta itself;
 * - **a full-screen program that doesn't track the mouse** (less, man): 6
 *   sends one arrow key per wheel event; 5.5 sent one per line;
 * - **a program that tracks the mouse** (Claude Code, vim): 6 counts a small
 *   pixel delta as 0.3 of a line, so a trackpad sends a third of the reports.
 *
 * The arithmetic below is xterm.js 5.5's (`Viewport.getLinesScrolled` and
 * `handleWheel`): a delta in pixels is that many pixels, fractions of a line
 * carry over to the next event, Alt scrolls five times as far, Shift doesn't
 * scroll. This handler takes real wheel events before xterm.js sees them and
 * acts through its public API; events made by Optio itself (the touch
 * handler's, and the reports sent from here) are not trusted events and go
 * straight to xterm.js.
 */

/** A wheel event's vertical delta in pixels, as xterm.js 5.5 read it. */
export function wheelPixels(
  e: Pick<WheelEvent, "deltaY" | "deltaMode" | "altKey" | "shiftKey">,
  cellHeight: number,
  rows: number,
): number {
  if (e.deltaY === 0 || e.shiftKey) return 0;
  const delta = e.deltaY * (e.altKey ? FAST_SCROLL : 1);
  if (e.deltaMode === 1 /* DOM_DELTA_LINE */) return delta * cellHeight;
  if (e.deltaMode === 2 /* DOM_DELTA_PAGE */) return delta * cellHeight * rows;
  return delta;
}

const FAST_SCROLL = 5;

/**
 * Whole lines out of a running total of pixels, the rest carried over.
 * `whole` is the way a fraction counts: programs get a line once a whole one
 * has gone by (`trunc`, 5.5's reports and arrow keys), the history shows the
 * nearest line to where the pixels are (`round`, 5.5's scroll position).
 */
export function takeLines(
  carried: number,
  pixels: number,
  cellHeight: number,
  whole: "trunc" | "round",
): { lines: number; carried: number } {
  const total = carried + pixels;
  const lines = (whole === "round" ? Math.round : Math.trunc)(total / cellHeight);
  // `|| 0`: never -0, which would read as "scrolled" to a caller comparing.
  return { lines: lines || 0, carried: total - lines * cellHeight };
}

export function installWheel(term: XTerm, container: HTMLElement): () => void {
  let carried = 0;
  const cellHeight = () => {
    const h = (term as any)._core?._renderService?.dimensions?.css?.cell?.height;
    return h > 0 ? h : 17;
  };
  const onWheel = (e: WheelEvent) => {
    // Optio's own events (see above) and sideways scrolling are xterm.js's.
    if (!e.isTrusted || e.deltaY === 0) return;
    e.stopPropagation();
    const cell = cellHeight();
    const pixels = wheelPixels(e, cell, term.rows);
    if (pixels === 0) return;
    const mode = term.modes.mouseTrackingMode;
    const tracksWheel = mode !== "none" && mode !== "x10";
    // Arrow keys or scrolling: xterm.js asks whether the buffer has
    // scrollback; this asks whether it is the alternate screen. The two agree
    // while the `scrollback` option is above zero, as it is in Optio.
    const fullScreen = term.buffer.active.type === "alternate";

    if (!tracksWheel && !fullScreen) {
      const buffer = term.buffer.active;
      const taken = takeLines(carried, pixels, cell, "round");
      carried = taken.carried;
      if (taken.lines !== 0) term.scrollLines(taken.lines);
      // Still short of the top (or bottom) it is heading for: the wheel is
      // the terminal's. At that edge the page may scroll instead, as in 5.5.
      const room = pixels < 0 ? buffer.viewportY > 0 : buffer.viewportY < buffer.baseY;
      if (room) e.preventDefault();
      else carried = 0;
      return;
    }

    // A program that tracks the wheel takes every wheel event, whether or
    // not this one completes a line: nothing behind the terminal scrolls.
    if (tracksWheel) e.preventDefault();
    const taken = takeLines(carried, pixels, cell, "trunc");
    carried = taken.carried;
    if (taken.lines === 0) return;
    e.preventDefault();
    if (tracksWheel) {
      // One report per wheel event that amounts to a line or more, as 5.5 sent.
      e.target?.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: Math.sign(taken.lines),
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          clientX: e.clientX,
          clientY: e.clientY,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          bubbles: true,
          cancelable: true,
        }),
      );
      return;
    }
    // A full-screen program without mouse reports reads arrow keys.
    const arrow = `\x1b${term.modes.applicationCursorKeysMode ? "O" : "["}${taken.lines < 0 ? "A" : "B"}`;
    term.input(arrow.repeat(Math.abs(taken.lines)), true);
  };
  container.addEventListener("wheel", onWheel, { capture: true, passive: false });
  return () => container.removeEventListener("wheel", onWheel, { capture: true });
}
