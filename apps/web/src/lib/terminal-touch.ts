import type { Terminal as XTerm } from "@xterm/xterm";

/**
 * A finger on the terminal scrolls it, a line per line moved.
 *
 * - A program that tracks the mouse (Claude Code, vim, less) gets the drag as
 *   wheel events, as it would from a trackpad: xterm.js doesn't turn touches
 *   into wheel reports itself.
 * - Otherwise the drag scrolls the terminal's own history. xterm.js did this
 *   itself through 5.5; 6.0 moved to another scrollbar and lost it (fixed
 *   upstream after 6.0), so it is done here with `scrollLines`.
 */
export function installTouchWheel(term: XTerm, container: HTMLElement): () => void {
  let lastY: number | null = null;
  let lastX = 0;
  let pending = 0;
  const cellHeight = () => {
    const h = (term as any)._core?._renderService?.dimensions?.css?.cell?.height;
    return h > 0 ? h : 17;
  };
  const onStart = (e: TouchEvent) => {
    lastY = e.touches.length === 1 ? e.touches[0]!.clientY : null;
    lastX = e.touches.length === 1 ? e.touches[0]!.clientX : 0;
    pending = 0;
  };
  const onMove = (e: TouchEvent) => {
    if (lastY === null || e.touches.length !== 1) return;
    const y = e.touches[0]!.clientY;
    // Finger up = further down the conversation, as with native scrolling.
    pending += lastY - y;
    lastY = y;
    const step = cellHeight();
    if (term.modes.mouseTrackingMode === "none") {
      // Nothing to scroll through (a fresh terminal, a full-screen program):
      // the touch is the page's.
      if (term.buffer.active.baseY === 0) return;
      e.preventDefault();
      const lines = Math.trunc(pending / step);
      if (lines !== 0) {
        pending -= lines * step;
        term.scrollLines(lines);
      }
      return;
    }
    e.preventDefault();
    const target = term.element?.querySelector(".xterm-screen") ?? term.element;
    // One wheel event per line moved, a few at most per frame. A wheel event
    // of one *line*: xterm.js sends the program a report for each of those,
    // where it scales small pixel deltas down (a cell's worth of pixels
    // becomes a third of a line since 6.0, so most would send nothing).
    for (let n = 0; Math.abs(pending) >= step && n < 5; n++) {
      const direction = pending > 0 ? 1 : -1;
      pending -= direction * step;
      target?.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: direction,
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          clientX: lastX,
          clientY: y,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  };
  const onEnd = () => {
    lastY = null;
  };
  container.addEventListener("touchstart", onStart, { passive: true });
  container.addEventListener("touchmove", onMove, { passive: false });
  container.addEventListener("touchend", onEnd, { passive: true });
  container.addEventListener("touchcancel", onEnd, { passive: true });
  return () => {
    container.removeEventListener("touchstart", onStart);
    container.removeEventListener("touchmove", onMove);
    container.removeEventListener("touchend", onEnd);
    container.removeEventListener("touchcancel", onEnd);
  };
}
