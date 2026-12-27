/**
 * A run whose pod couldn't be started waits to be tried again: its page says
 * so as a notice, not as a failure, and offers Retry, which starts it now.
 * The run is one the API made, shown as waiting (the stack's pods always start).
 */
import { expect, test, type Page } from "@playwright/test";
import { API } from "./stack-ports";

// Its cause reads like a sign-in error, which has a form of its own on a failed run.
const REASON =
  "Couldn't start: HTTP-Code: 401 Unauthorized. Trying again at 14:05 UTC (retry 2 of 5).";

async function showWaiting(page: Page, path: string, key: "run" | "task", retry: string) {
  let retried = false;
  await page.route(`**${path}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const waiting = {
      state: "queued",
      errorMessage: null,
      startedAt: null,
      finishedAt: null,
      completedAt: null,
      provisioningRetryAt: retried ? null : new Date(Date.now() + 300_000).toISOString(),
    };
    const pendingReason = retried ? null : REASON;
    await route.fulfill({
      response,
      json:
        key === "run"
          ? { run: { ...body.run, ...waiting, pendingReason } }
          : { ...body, task: { ...body.task, ...waiting }, pendingReason },
    });
  });
  await page.route(`**${retry}`, async (route) => {
    retried = true;
    const response = await page.request.get(`${API}${path}`);
    const body = await response.json();
    await route.fulfill({ json: { [key]: { ...body[key], state: "queued", errorMessage: null } } });
  });
}

async function expectNotice(page: Page) {
  await expect(page.getByText(REASON)).toBeVisible();
  await expect(page.getByText(/task failed|job failed|suggested fix/i)).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: /token/i })).toHaveCount(0);
  for (const [theme, width] of [
    ["light", 1280],
    ["dark", 1280],
    ["light", 390],
  ] as const) {
    await page.evaluate((t) => localStorage.setItem("optio_theme", t), theme);
    await page.setViewportSize({ width, height: 800 });
    await page.reload();
    await expect(page.getByText(REASON)).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    if (process.env.OPTIO_E2E_SHOTS)
      await page.screenshot({
        path: `${process.env.OPTIO_E2E_SHOTS}/${test.info().title.split(" ")[1]}-${theme}-${width}.png`,
      });
  }
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText(REASON)).toHaveCount(0);
}

test("a Job run waiting to be tried again shows a notice and Retry", async ({ page, request }) => {
  const { workflows } = await (await request.get(`${API}/api/jobs`)).json();
  const job = workflows.find((w: { name: string }) => w.name === "E2E seed job");
  const { runs } = await (await request.get(`${API}/api/jobs/${job.id}/runs`)).json();
  const path = `/api/workflow-runs/${runs[0].id}`;
  await showWaiting(page, path, "run", `${path}/retry`);
  await page.goto(`/jobs/${job.id}/runs/${runs[0].id}`);
  await expectNotice(page);
});

test("a task waiting to be tried again shows a notice and Retry", async ({ page, request }) => {
  const { tasks } = await (await request.get(`${API}/api/tasks`)).json();
  const task = tasks.find((t: { title: string }) => t.title === "E2E: opens a PR");
  const path = `/api/tasks/${task.id}`;
  await showWaiting(page, path, "task", `${path}/retry`);
  await page.goto(`/work/${task.id}`);
  await expectNotice(page);
});
