import { expect, test } from "@playwright/test";

const id = "00000000-0000-4000-8000-0000000000c1";
const review = {
  id,
  workspaceId: null,
  prUrl: "https://github.com/e2e-org/e2e-repo/pull/7",
  prNumber: 7,
  repoOwner: "e2e-org",
  repoName: "e2e-repo",
  repoUrl: "https://github.com/e2e-org/e2e-repo",
  headSha: "abc",
  state: "ready",
  verdict: "comment",
  summary: "The export keeps its column order.",
  fileComments: [],
  origin: "manual",
  userEngaged: true,
  autoSubmitted: false,
  submittedAt: null,
  submission: null as { unconfirmed?: true } | null,
  errorMessage: null as string | null,
  createdBy: null,
  controlIntent: null,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};
const error = "Optio couldn't confirm that this review was posted. Look at the pull request.";

test("a review that got no answer asks the person to look, and says what submitting does", async ({
  page,
}) => {
  let now = review;
  await page.route(`**/api/pr-reviews/${id}**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/submit")) {
      now = { ...review, submission: { unconfirmed: true }, errorMessage: error };
      return route.fulfill({ status: 400, json: { error } });
    }
    if (path.endsWith(id)) return route.fulfill({ json: { review: now } });
    return route.fulfill({ json: { runs: [], messages: [], logs: [], events: [] } });
  });
  await page.goto(`/reviews/${id}`);
  const submit = page.getByRole("button", { name: "Submit Review" });
  await expect(submit).toBeVisible();
  const notice = page.getByRole("alert").filter({ hasText: "couldn't confirm" });
  await expect(notice).toHaveCount(0);
  await submit.click();
  await expect(notice).toBeVisible();
  await expect(notice.getByRole("link")).toHaveAttribute("href", review.prUrl);
  await expect(page.getByRole("button", { name: "Check and submit" })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(notice).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const shots = process.env.OPTIO_TEAM_SHOTS;
  if (!shots) return;
  for (const theme of ["dark", "light"])
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate((t) => {
        document.documentElement.classList.remove("dark", "light");
        document.documentElement.classList.add(t);
      }, theme);
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${shots}/review-unconfirmed-${width}-${theme}.png` });
    }
});
