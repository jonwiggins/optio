/**
 * How far a wheel scrolls a terminal, in the three places it can: the
 * history, a full-screen program that reads arrow keys, and a program that
 * tracks the mouse. The distances are xterm.js 5.5's (a delta of so many
 * pixels is that many pixels), which Optio keeps (lib/terminal-wheel.ts);
 * xterm.js 6 on its own moves 50px per wheel event in the history, sends one
 * arrow per event, and drops most of a trackpad's small deltas.
 *
 * The seeded laptop's fake daemon prints the screen and records what the
 * program would receive.
 */
import { expect, test, type Page } from "@playwright/test";
import { liveTerminal } from "./fake-daemon";

async function open(page: Page, id: string, first: string) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/local/${id}`);
  const rows = page.locator(".local-xterm .xterm-rows > div");
  await expect(rows.first()).toContainText(first, { timeout: 30_000 });
  await page.waitForTimeout(500);
  const rowHeight = (await rows.first().boundingBox())!.height;
  await page.locator(".local-xterm").hover();
  return { rows, rowHeight };
}

/** Record, for each real wheel event from now on, whether anything cancelled it. */
async function watchWheels(page: Page) {
  await page.evaluate(() => {
    const seen: boolean[] = [];
    (window as unknown as { wheelsCancelled: boolean[] }).wheelsCancelled = seen;
    window.addEventListener(
      "wheel",
      (e) => {
        if (e.isTrusted) setTimeout(() => seen.push(e.defaultPrevented));
      },
      { capture: true, passive: true },
    );
  });
  return () =>
    page.evaluate(() => (window as unknown as { wheelsCancelled: boolean[] }).wheelsCancelled);
}

test("the wheel moves the history by its delta", async ({ page, request }) => {
  const terminal = await liveTerminal(request, { title: "wheel-history", screen: "L0\r\n" });
  try {
    const { rows, rowHeight } = await open(page, terminal.id, "L0");
    terminal.output(Array.from({ length: 400 }, (_, i) => `L${i + 1}\r\n`).join(""));
    await expect(page.locator(".local-xterm .xterm-rows").getByText("L400")).toBeVisible();
    const top = async () => Number((await rows.first().textContent())!.replace("L", ""));
    const start = await top();
    // At the bottom already, a wheel further down is the page's to use; one
    // back into the history is the terminal's, however small.
    const cancelled = await watchWheels(page);
    await page.mouse.wheel(0, 2);
    await page.mouse.wheel(0, -2);
    await expect.poll(cancelled).toEqual([false, true]);
    await page.mouse.wheel(0, 2);
    await expect.poll(cancelled).toEqual([false, true, false]);
    expect(await top()).toBe(start);
    // A trackpad's nudge, two mouse-wheel notches, a flick: the top line is
    // always the one nearest to where that many pixels lead.
    let pixels = 0;
    for (const delta of [-30, -100, -100, -300, -15, -15]) {
      await page.mouse.wheel(0, delta);
      pixels += delta;
      await expect.poll(top).toBe(start + Math.round(pixels / rowHeight));
    }
    // And forward again, a notch.
    await page.mouse.wheel(0, 100);
    pixels += 100;
    await expect.poll(top).toBe(start + Math.round(pixels / rowHeight));
    // Scrolling the history sends the program nothing.
    expect(terminal.input).toEqual([]);
  } finally {
    await terminal.done();
  }
});

test("the wheel sends a full-screen program an arrow key per line", async ({ page, request }) => {
  // less, man: the alternate screen, no mouse reports.
  const terminal = await liveTerminal(request, {
    title: "wheel-arrows",
    screen: "\x1b[?1049h\x1b[2J\x1b[Hpager\r\n",
  });
  try {
    const { rowHeight } = await open(page, terminal.id, "pager");
    terminal.input.length = 0;
    const sent = () => terminal.input.join("");
    // One mouse-wheel notch down, then two up.
    const notch = Math.trunc(100 / rowHeight);
    await page.mouse.wheel(0, 100);
    await expect.poll(sent).toBe("\x1b[B".repeat(notch));
    terminal.input.length = 0;
    await page.mouse.wheel(0, -100);
    await page.mouse.wheel(0, -100);
    // The part of a line left over from each event counts toward the next.
    const up = Math.trunc((100 - notch * rowHeight - 200) / rowHeight);
    await expect.poll(sent).toBe("\x1b[A".repeat(-up));
  } finally {
    await terminal.done();
  }
});

test("a trackpad's small deltas reach a program that tracks the mouse, a report per line", async ({
  page,
  request,
}) => {
  const terminal = await liveTerminal(request, {
    title: "wheel-reports",
    screen: "\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[Htui\r\n",
  });
  try {
    const { rowHeight } = await open(page, terminal.id, "tui");
    terminal.input.length = 0;
    const reports = (button: 64 | 65) =>
      terminal.input.join("").match(new RegExp(`\\x1b\\[<${button};\\d+;\\d+M`, "g"))?.length ?? 0;
    // The program has the wheel: no event is left for the page to scroll
    // with, not even one too small to make a line (a pane that scrolls, like
    // one sized for another device, would otherwise creep under the pointer).
    const cancelled = await watchWheels(page);
    for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 1);
    await expect.poll(cancelled).toEqual([true, true, true, true]);
    expect(reports(65)).toBe(0);
    // Twenty events of 10px: a report each time another whole line has gone by.
    for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 10);
    await expect.poll(() => reports(65)).toBe(Math.trunc(204 / rowHeight));
    // One mouse-wheel notch the other way is one report, however many lines it is.
    await page.mouse.wheel(0, -100);
    await expect.poll(() => reports(64)).toBe(1);
    await page.waitForTimeout(300);
    expect(reports(65)).toBe(Math.trunc(204 / rowHeight));
  } finally {
    await terminal.done();
  }
});
