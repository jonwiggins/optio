import { expect, test, type Page } from "@playwright/test";
import { API } from "./stack-ports";

const layoutButton = (page: Page, name: string) =>
  page.getByRole("group", { name: "New work layout" }).getByRole("button", { name });
const prompt = (page: Page) => page.locator("#work-prompt");
const submit = (page: Page) => page.locator('form button[type="submit"]');

async function open(page: Page, defaults = {}) {
  // Other specs may have saved a machine, agent, and exit mode on this account.
  await page.route("**/api/me/work-defaults", (route) => route.fulfill({ json: { defaults } }));
  await page.goto("/work/new");
  await expect(page.getByLabel("Repository", { exact: true })).toBeVisible({ timeout: 30000 });
  await expect(layoutButton(page, "Standard")).toHaveAttribute("aria-pressed", "true");
}

async function expectLaptopFit(page: Page) {
  for (const [width, height] of [
    [1280, 720],
    [1366, 768],
    [1440, 900],
  ]) {
    await page.setViewportSize({ width, height });
    const main = page.getByRole("main");
    await expect.poll(() => main.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
    await expect(page.locator("#session-who")).toBeInViewport({ ratio: 1 });
    await expect(submit(page)).toBeInViewport({ ratio: 1 });
    await expect(page.locator("form section")).toHaveCount(6);
  }
}

test("a Local run fits on one laptop screen with auth, offline and model warnings", async ({
  page,
}) => {
  await page.route("**/api/auth/status", (route) =>
    route.fulfill({
      json: {
        subscription: { available: true, expired: true, lastValidated: new Date().toISOString() },
      },
    }),
  );
  await page.route("**/api/agents/anthropic/options*", (route) =>
    route.fulfill({ status: 503, json: { error: "Anthropic /v1/models returned 401" } }),
  );
  await open(page, { agentOptions: { "claude-code": { claudeEffort: "high" } } });
  await layoutButton(page, "Compact").click();
  await page.getByRole("button", { name: "My machine" }).click();
  await page.getByLabel("Directory", { exact: true }).selectOption("/Users/e2e/repos/e2e-repo");
  await prompt(page).fill("Look for duplicate checkout receipts.");
  await page.getByLabel("Work name").fill("Check receipts");
  await expect(page.getByText("Claude OAuth token expired")).toBeVisible();
  await expect(page.getByText(/Offline — runs wait/)).toBeVisible();
  await expect(page.getByText(/Live model list unavailable/)).toBeVisible();
  await expect(page.getByTestId("work-last-settings")).toBeVisible();
  await expect(submit(page)).toBeEnabled();
  await expectLaptopFit(page);
});

test("a repo run fits on one laptop screen even when model lookup fails", async ({ page }) => {
  await page.route("**/api/agents/anthropic/options*", (route) =>
    route.fulfill({ status: 503, json: { error: "Unavailable" } }),
  );
  await open(page);
  await layoutButton(page, "Compact").press("Enter");
  await expect(page.getByText(/Live model list unavailable/)).toBeVisible();
  await expect(submit(page)).toBeDisabled();
  await page.getByRole("button", { name: "Add a prompt", exact: true }).click();
  await expect(prompt(page)).toBeFocused();
  await prompt(page).fill("Add a test for the checkout retry.");
  await page.getByLabel("Work name").fill("Retry check");
  await expect(submit(page)).toBeEnabled();
  await expectLaptopFit(page);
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
  await open(page);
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

test("Compact keeps the Codex goal readable and carries the draft back to Standard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await open(page);
  await prompt(page).fill("/goal All tests pass");
  await layoutButton(page, "Compact").click();
  await page.getByLabel("Runtime", { exact: true }).selectOption("codex");
  const model = page.getByLabel("Model", { exact: true });
  const effort = page.getByLabel("Reasoning effort", { exact: true });
  await model.selectOption("gpt-6.3-astra");
  await effort.selectOption("persistent");
  const mark = page.getByTestId("prompt-highlights").locator("mark");
  await expect(mark).toHaveAttribute("data-severity", "warning");
  await page.getByRole("button", { name: "Request goal" }).click();
  await expect(mark).toHaveAttribute("data-severity", "info");
  const goal = page
    .getByRole("list", { name: "Keywords in this prompt" })
    .getByRole("button", { name: /^Goal/ });
  // A long explanation must not squeeze this short label onto a second line.
  expect(
    await goal.evaluate(
      (el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight),
    ),
  ).toBeLessThan(2);
  await layoutButton(page, "Standard").click();
  await expect(prompt(page)).toHaveValue(/^Use the create_goal tool.*\nAll tests pass$/);
  await expect(effort).toHaveValue("persistent");
  await model.selectOption("gpt-6.2-sol");
  await expect(effort).toHaveValue("");
});

test("compact triggers keep their configuration and respect disabled modes", async ({ page }) => {
  await open(page);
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

test("a Local branch shows the checkout's policy even after a different pod repo", async ({
  page,
}) => {
  await page.route("**/api/repos", async (route) => {
    const { repos } = await (await route.fetch()).json();
    const checkout = { ...repos[0], autoMerge: true, cautiousMode: false };
    const other = {
      ...checkout,
      id: "59faca69-900f-4de6-bf37-af3fef4176ad",
      repoUrl: "https://github.com/demo/other",
      fullName: "demo/other",
      autoMerge: false,
    };
    await route.fulfill({ json: { repos: [other, checkout] } });
  });
  await open(page);
  await layoutButton(page, "Compact").click();
  const plan = page.locator("#session-then details");
  await expect(plan).toContainText("Auto-merge off");
  await page.getByRole("button", { name: "My machine" }).click();
  await page.getByLabel("Directory", { exact: true }).selectOption("/Users/e2e/repos/e2e-repo");
  await page.getByRole("button", { name: "New branch" }).click();
  await expect(plan).toContainText("Auto-merge on");
  await plan.locator("summary").click();
  await expect(plan).toContainText("Following e2e-org/e2e-repo's settings");
  await layoutButton(page, "Standard").click();
  await expect(page.locator("#session-then")).toContainText(
    "Following e2e-org/e2e-repo's settings",
  );
});

// Capture the actual request without starting work for the restricted-deployment fixtures.
async function submitDraft(page: Page) {
  await prompt(page).fill("Investigate retry handling.");
  await page.getByLabel("Work name").fill("Check retries");
  await page.route("**/api/work", (route) =>
    route.fulfill({ status: 400, json: { error: "Captured" } }),
  );
  const request = page.waitForRequest(
    (r) => r.method() === "POST" && new URL(r.url()).pathname === "/api/work",
  );
  await submit(page).click();
  return (await request).postDataJSON();
}

for (const type of ["schedule", "webhook", "ticket"]) {
  test(`a ${type}-only deployment starts with a working editor and submits the visible trigger`, async ({
    page,
  }) => {
    await page.route("**/api/features", (route) =>
      route.fulfill({ json: { triggers: [type], ticketSources: ["jira"] } }),
    );
    await open(page);
    await layoutButton(page, "Compact").click();
    const trigger = page.getByLabel("Trigger", { exact: true });
    await expect(trigger.locator("option")).toHaveCount(1);
    await expect(trigger).toHaveValue(type);
    if (type === "schedule") {
      const cron = page.locator('#session-when input[type="text"]');
      await expect(cron).toHaveValue("0 9 * * *");
      await cron.fill("5 2 * * *");
      expect((await submitDraft(page)).when).toEqual({
        type,
        config: { cronExpression: "5 2 * * *" },
      });
    } else if (type === "webhook") {
      const key = page.getByLabel("Webhook signing key");
      const value = await key.inputValue();
      expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
      await layoutButton(page, "Standard").click();
      await expect(key).toHaveValue(value);
      expect((await submitDraft(page)).when).toMatchObject({ type, config: { secret: value } });
    } else {
      await expect(page.getByLabel("Source", { exact: true })).toHaveValue("jira");
      await page.getByLabel("Use an example", { exact: true }).selectOption("assign");
      await expect(page.getByLabel("Source", { exact: true })).toHaveValue("jira");
      expect((await submitDraft(page)).when).toEqual({
        type,
        config: { source: "jira", labels: ["optio"] },
      });
    }
  });
}

for (const layout of ["Compact", "Standard"]) {
  test(`${layout} examples and defaults submit only enabled triggers and runtimes`, async ({
    page,
  }) => {
    await page.route("**/api/features", (route) =>
      route.fulfill({ json: { triggers: ["manual"], runtimes: ["codex"] } }),
    );
    await open(page, layout === "Compact" ? {} : { runtime: "claude-code" });
    if (layout === "Compact") {
      await layoutButton(page, "Compact").click();
      const options = page.getByLabel("Use an example", { exact: true });
      await expect(page.getByLabel("Trigger", { exact: true }).locator("option")).toHaveCount(1);
      await options.selectOption("terminal");
      await expect(options.locator('option[value="schedule"]')).toHaveCount(0);
      await options.selectOption("pr");
      await expect(page.getByLabel("Runtime", { exact: true })).toHaveValue("codex");
      await expect(page.getByLabel("Trigger", { exact: true })).toHaveValue("manual");
    } else {
      const examples = page.getByRole("region", { name: "Starting points" });
      await examples.locator("summary").click();
      const codex = page.getByRole("button", { name: "OpenAI Codex", exact: true });
      await expect(codex).toHaveAttribute("aria-pressed", "true");
      await examples.getByRole("button", { name: "Terminal", exact: true }).click();
      await expect(examples.getByRole("button", { name: "Scheduled run" })).toHaveCount(0);
      await examples.getByRole("button", { name: "Open a PR" }).click();
      await expect(codex).toHaveAttribute("aria-pressed", "true");
      await expect(
        page.locator("#session-when").getByRole("button", { name: "Now" }),
      ).toHaveAttribute("aria-pressed", "true");
    }
    expect(await submitDraft(page)).toMatchObject({
      when: { type: "manual" },
      who: { runtime: "codex" },
    });
  });
}

const savedId = "59faca69-900f-4de6-bf37-af3fef4176ad";
const signIn = (page: Page) => page.getByLabel("Signed in with", { exact: true });
const savedSecret = { credential: `secret:${savedId}` };

for (const kind of ["secret", "provider"] as const) {
  test(`a saved ${kind} stays selected and blocks submission until confirmed in both layouts`, async ({
    page,
  }) => {
    const id = `${kind}:${savedId}`;
    const isProvider = kind === "provider";
    const saved = isProvider ? { modelProvider: savedId } : savedSecret;
    const label = isProvider ? "Bedrock account" : "Service account";
    if (isProvider) {
      await page.route("**/api/model-providers", (route) =>
        route.fulfill({
          json: {
            providers: [
              {
                id: savedId,
                name: label,
                agents: ["codex"],
                ownerUserId: null,
                region: "us-east-1",
                podCredential: "ambient",
                models: { codex: [{ id: "test", label: "Test" }] },
              },
            ],
          },
        }),
      );
    }
    let release!: () => void;
    const delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/agents/credentials?*agentType=codex*", async (route) => {
      await delay;
      await route.fulfill({
        json: {
          credentials: [
            {
              id,
              label,
              kind,
              method: isProvider ? "bedrock" : "api-key",
              providerId: isProvider ? savedId : undefined,
              owner: "workspace",
              default: false,
            },
          ],
          addable: [],
        },
      });
    });
    await open(page, { runtime: "codex", agentOptions: { codex: saved } });
    await layoutButton(page, "Compact").click();
    const selected = signIn(page).locator("option:checked");
    try {
      await expect(signIn(page)).toHaveValue(id);
      await prompt(page).fill("Check the retry.");
      await page.getByLabel("Work name").fill("Retry check");
      await expect(selected).toContainText("Loading saved credential");
      await expect(submit(page)).toBeDisabled();
      await layoutButton(page, "Standard").click();
      await page.getByTestId("credential-loading").click();
      await expect(page.getByTestId("credential-loading")).toHaveAttribute("aria-pressed", "true");
      await expect(submit(page)).toBeDisabled();
      await layoutButton(page, "Compact").click();
    } finally {
      release();
    }
    await expect(selected).toHaveText(label);
    await expect(submit(page)).toBeEnabled();
    expect((await submitDraft(page)).who.agentOptions).toMatchObject(saved);

    if (isProvider) {
      // The seeded machine can't use the pod's provider. Keep it visible
      // until the user explicitly chooses the machine's own sign-in.
      await page.getByRole("button", { name: "My machine" }).click();
      await page.getByLabel("Directory", { exact: true }).selectOption("/Users/e2e/notes");
      await expect(signIn(page)).toHaveValue(id);
      await expect(selected).toContainText("Update Optio Local");
      await expect(
        page.getByRole("status").filter({ hasText: "choose another sign-in" }),
      ).toBeVisible();
      await expect(submit(page)).toBeDisabled();
      await signIn(page).selectOption({ label: "Default" });
      await expect(selected).toHaveText("Default");
      await expect(submit(page)).toBeEnabled();
      expect((await submitDraft(page)).who.agentOptions?.modelProvider).toBeUndefined();
    }
  });
}

test("a failed credential lookup allows retry and explicit clearing without sending the saved key", async ({
  page,
}) => {
  let attempts = 0;
  await page.route("**/api/agents/credentials?*agentType=codex*", async (route) => {
    if (++attempts === 1) await route.fulfill({ status: 503, json: { error: "Offline" } });
    else await route.fulfill({ json: { credentials: [], addable: [] } });
  });
  await open(page, { runtime: "codex", agentOptions: { codex: savedSecret } });
  await layoutButton(page, "Compact").click();
  const selected = signIn(page).locator("option:checked");
  await expect(selected).toContainText("Credential unavailable");
  await prompt(page).fill("Check the retry.");
  await page.getByLabel("Work name").fill("Retry check");
  await expect(submit(page)).toBeDisabled();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText(/The saved credential is unavailable/)).toBeVisible();
  await expect(submit(page)).toBeDisabled();
  await signIn(page).selectOption({ label: "Default" });
  await expect(submit(page)).toBeEnabled();
  expect((await submitDraft(page)).who.agentOptions?.credential).toBeUndefined();
});
