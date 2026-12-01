/**
 * A finger scrolls a terminal's history on a touch screen. xterm.js did this
 * itself through 5.5 and lost it in 6.0 (lib/terminal-touch.ts does it now).
 * The seeded laptop's fake daemon prints the history; the touches go in
 * through the browser's own input pipeline.
 */
import { expect, test } from "@playwright/test";
import { liveTerminal } from "./fake-daemon";

test("a finger drag scrolls back through a terminal's history, and forward again", async ({
  browser,
  request,
  baseURL,
}) => {
  const terminal = await liveTerminal(request, { title: "touch", screen: "$ ready\r\n" });
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 700 },
    hasTouch: true,
  });
  try {
    const page = await context.newPage();
    await page.goto(`/local/${terminal.id}`);
    const screen = page.locator(".local-xterm .xterm-screen");
    await screen.waitFor({ timeout: 30_000 });
    await expect.poll(() => terminal.resizes.length, { timeout: 30_000 }).toBeGreaterThan(0);
    terminal.output(Array.from({ length: 200 }, (_, i) => `Output line ${i}\r\n`).join(""));
    const rows = page.locator(".local-xterm .xterm-rows");
    const lastLine = rows.getByText("Output line 199");
    await expect(lastLine).toBeVisible();

    const box = (await screen.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const cdp = await context.newCDPSession(page);
    const drag = async (from: number, to: number) => {
      const point = (py: number) => [{ x, y: py, id: 1 }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(from) });
      for (let step = 1; step <= 10; step++) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: point(from + ((to - from) * step) / 10),
        });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };

    // Finger down the screen: earlier output comes into view.
    await drag(y - 100, y + 100);
    await expect(lastLine).toHaveCount(0);
    await expect(rows.getByText("Output line 180")).toBeVisible();
    // And back up, to the latest line.
    await drag(y + 100, y - 150);
    await expect(lastLine).toBeVisible();
    // Scrolling isn't typing: nothing went to the program.
    expect(terminal.input).toEqual([]);
  } finally {
    await context.close();
    await terminal.done();
  }
});
