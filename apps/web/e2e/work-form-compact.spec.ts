import { expect, test, type Page } from "@playwright/test";
import { API } from "./stack-ports";

const layoutButton = (page: Page, name: string) =>
  page.getByRole("group", { name: "New work layout" }).getByRole("button", { name });
const prompt = (page: Page) => page.locator("#work-prompt");
const submit = (page: Page) => page.locator('form button[type="submit"]');

test.beforeEach(async ({ page }) => {
  // Other specs may have saved a machine, agent, and exit mode on this account.
  await page.route("**/api/me/work-defaults", (route) => route.fulfill({ json: { defaults: {} } }));
  await page.goto("/work/new");
  await expect(page.getByLabel("Repository", { exact: true })).toBeVisible({ timeout: 30000 });
  await expect(layoutButton(page, "Standard")).toHaveAttribute("aria-pressed", "true");
});

test("a repo run fits on one laptop screen even when model lookup fails", async ({ page }) => {
  await page.route("**/api/agents/anthropic/options*", (route) =>
    route.fulfill({ status: 503, json: { error: "Unavailable" } }),
  );
  await layoutButton(page, "Compact").press("Enter");
  await expect(page.getByText(/Live model list unavailable/)).toBeVisible();
  await expect(submit(page)).toBeDisabled();
  await page.getByRole("button", { name: "Add a prompt", exact: true }).click();
  await expect(prompt(page)).toBeFocused();
  await prompt(page).fill("Add a test for the checkout retry.");
  await page.getByLabel("Work name").fill("Retry check");
  await expect(submit(page)).toBeEnabled();
  for (const [width, height] of [
    [1280, 720],
    [1366, 768],
    [1440, 900],
  ]) {
    await page.setViewportSize({ width, height });
    const main = page.getByRole("main");
    await expect.poll(() => main.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
    await expect(submit(page)).toBeInViewport({ ratio: 1 });
    await expect(page.locator("form section")).toHaveCount(6);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() => page.getByRole("main").evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBe(0);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect(page.getByPlaceholder("Why does this exist? Who asked for it?")).toBeVisible();
  await page.reload();
  await expect(layoutButton(page, "Compact")).toHaveAttribute("aria-pressed", "true");
  await expect(prompt(page)).toHaveValue("");
  await layoutButton(page, "Standard").click();
  await page.reload();
  await expect(layoutButton(page, "Standard")).toHaveAttribute("aria-pressed", "true");
});

test("switch layouts without dropping the draft, then open a pod session", async ({ page }) => {
  const name = `Compact ${Date.now().toString(36)}`;
  await prompt(page).fill("Check how this repo handles retries.");
  await page.getByLabel("Work name").fill(name);
  await layoutButton(page, "Compact").click();
  await page.getByLabel("Runtime", { exact: true }).selectOption("codex");
  await page.getByLabel("After a turn").selectOption("waits-for-me");
  await layoutButton(page, "Standard").click();
  await expect(page.getByRole("button", { name: "OpenAI Codex", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(prompt(page)).toHaveValue("Check how this repo handles retries.");
  await layoutButton(page, "Compact").click();
  await expect(submit(page)).toHaveText(/Open session/);
  await submit(page).click();
  await expect(page).toHaveURL(/\/work\/[0-9a-f-]{36}$/);
  const response = await fetch(`${API}/api/sessions/${page.url().split("/").pop()}`);
  expect((await response.json()).session).toMatchObject({
    title: name,
    agentRuntime: "codex",
    initialPrompt: "Check how this repo handles retries.",
  });
});

test("compact triggers keep their configuration and respect disabled modes", async ({ page }) => {
  await layoutButton(page, "Compact").click();
  const trigger = page.getByLabel("Trigger", { exact: true });
  await trigger.selectOption("webhook");
  const signingKey = page.getByLabel("Webhook signing key");
  const value = await signingKey.inputValue();
  expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await expect(
    page.getByLabel("Runtime", { exact: true }).locator('option[value=""]'),
  ).toBeDisabled();
  await layoutButton(page, "Standard").click();
  await expect(signingKey).toHaveValue(value);
  await layoutButton(page, "Compact").click();
  await expect(signingKey).toHaveValue(value);
  await trigger.selectOption("linear");
  await expect(page.getByRole("button", { name: "about you" })).toBeVisible();
  await trigger.selectOption("schedule");
  await expect(page.locator('#session-when input[type="text"]')).toHaveValue("0 9 * * *");
  await page.getByLabel("Use an example", { exact: true }).selectOption("chat");
  await expect(trigger).toHaveValue("manual");
  await page.getByRole("button", { name: "My machine" }).click();
  await page.getByLabel("Directory", { exact: true }).selectOption("/Users/e2e/notes");
  await expect(page.getByLabel("Permissions", { exact: true })).toBeVisible();
  await expect(
    page.getByLabel("After a turn").locator('option[value="waits-for-messages"]'),
  ).toBeDisabled();
});
