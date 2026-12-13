/** Capture the real web UI. Run seed + playback in the private demo lab first. */
import { installQueueFixtures } from "./queue-fixtures.mjs";
import { createRequire } from "node:module";
import { readFileSync, mkdirSync } from "node:fs";
const require = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { chromium, expect } = require("@playwright/test");
const m = JSON.parse(readFileSync("/tmp/optio-showcase-4965.json", "utf8"));
const out = "/tmp/optio-showcase-shots";
mkdirSync(out, { recursive: true });
// Chromium can capture blank WebGL canvases at 2×. Use xterm’s DOM renderer
// and check that the simulated shell has actually painted before capturing it.
const browser = await chromium.launch({ args: ["--disable-webgl"] });
const page = await browser.newPage({
  viewport: { width: 1440, height: 1000 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
async function shot(name, path, ready, prepare) {
  await page.goto(`http://localhost:30311${path}`);
  await expect(page.getByText(ready, { exact: false }).first()).toBeVisible({ timeout: 15000 });
  if (prepare) await prepare();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(700);
  await expect(page).not.toHaveURL(/\/setup|\/login/);
  await page.screenshot({ path: `${out}/${name}.png` });
  console.log(name);
}
try {
  await installQueueFixtures(page);
  await page.setViewportSize({ width: 1440, height: 1050 });
  await shot("web-overview", "/", "Payment retry test failed");
  await shot("web-board", "/work?layout=board", "Update the payments SDK", async () => {
    const board = page.getByRole("group", { name: "Active work board" });
    await expect(board.getByRole("article")).toHaveCount(11);
    const bounds = await board.boundingBox();
    await page.setViewportSize({ width: 1440, height: Math.ceil(bounds.y + bounds.height + 30) });
  });
  await page.setViewportSize({ width: 1440, height: 1180 });
  await shot("web-checks", "/reviews", "Prevent duplicate orders", async () => {
    await page
      .getByTestId("pr-row")
      .filter({ hasText: "Prevent duplicate orders" })
      .getByRole("button", { name: /CI failing/ })
      .click();
    await expect(page.getByRole("dialog", { name: "CI checks" }).getByRole("listitem")).toHaveCount(
      6,
    );
    await page.mouse.move(0, 0);
  });
  await page.setViewportSize({ width: 1440, height: 990 });
  await shot("web-work", "/work?view=recurring", "Keep dependencies current");
  await page.setViewportSize({ width: 1560, height: 910 });
  await shot(
    "web-sessions",
    `/work/${m.live.claude}?split=${m.live.terminal}`,
    "Polish the checkout experience",
    async () => {
      const rail = page.getByRole("separator", { name: "Resize session sidebar" });
      for (let i = 0; i < 9; i++) await rail.press("ArrowRight");
      await page.getByRole("radio", { name: "Chat", exact: true }).click();
      await expect(page.getByText("Ready for your review", { exact: false }).first()).toBeVisible();
      await expect(page.locator(".xterm-screen")).toContainText("2 files changed");
      await expect(page.getByText("Disconnected.", { exact: false })).toHaveCount(0);
      await page.mouse.move(0, 0);
    },
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  await shot("web-agents", "/work?view=agents", "Engineering coordinator");
  await shot("web-history", "/work?view=history", "Add keyboard navigation");
  await shot("web-new-work", `/work/${m.examples.dependencies}/edit`, "Edit work", async () => {
    await expect(page.getByRole("textbox", { name: "Work name", exact: true })).toHaveValue(
      "Keep dependencies current",
    );
  });
  await shot("web-agent", `/agents/${m.agents.coordinator}`, "Engineering coordinator");
  await shot("web-task", `/tasks/${m.tasks.checkout}`, "Add keyboard navigation");
  await shot(
    "web-conversations",
    `/local/${m.live.claude}?split=${m.live.codex}`,
    "Polish the checkout experience",
    async () => {
      const chats = page.getByRole("radio", { name: "Chat", exact: true });
      await expect(chats).toHaveCount(2);
      for (const chat of await chats.all()) await chat.click();
      await expect(
        page.getByText("I’ve added request cancellation", { exact: false }),
      ).toBeVisible();
    },
  );
  await shot("web-trigger", `/jobs/${m.examples.incident}`, "Investigate a production incident");
  if (errors.length) throw new Error(errors.join("\n"));
} finally {
  await browser.close();
}
