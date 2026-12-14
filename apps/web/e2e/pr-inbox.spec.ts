import { expect, test } from "@playwright/test";
import { prInboxFixture } from "./pr-inbox-fixture";

/**
 * The pull-request panel (/reviews) over a fixed /api/pr-inbox answer: the
 * whose-move sections, the view switch, filters, the per-row buttons and the
 * "who are you" step. The derivation itself is unit-tested in @optio/shared.
 */

test("groups PRs by whose move it is, with one next step each", async ({ page }) => {
  await page.route("**/api/pr-inbox?*", (route) => route.fulfill({ json: prInboxFixture() }));
  await page.route("**/api/pr-inbox", (route) => route.fulfill({ json: prInboxFixture() }));
  await page.goto("/reviews");

  await expect(page.getByRole("heading", { name: "Pull requests" })).toBeVisible();
  const you = page.getByTestId("pr-section-you");
  await expect(you.getByTestId("pr-row").first()).toHaveAttribute("data-action", "fix_ci");
  await expect(you.getByText("2 failing: Web E2E (Playwright 3/6), Typecheck")).toBeVisible();
  await expect(you.getByRole("button", { name: "Fix with agent" })).toBeVisible();
  // Reviewing is a person's job first: the diff, with Optio's review beside it.
  const review = you.getByTestId("pr-row").filter({ hasText: "GitLab MR pipelines" });
  await expect(review.getByRole("link", { name: "Review", exact: true })).toHaveAttribute(
    "href",
    "https://github.com/acme/web/pull/745/files",
  );
  await expect(review.getByRole("button", { name: "Draft with Optio" })).toBeVisible();
  await expect(you.getByRole("link", { name: "Optio's draft" })).toHaveAttribute(
    "href",
    "/reviews/44444444-4444-4444-8444-444444444444",
  );
  await expect(you.getByRole("button", { name: "Merge" })).toBeVisible();
  // A draft isn't anyone's move.
  await expect(you.getByText("WIP: Terraform")).toHaveCount(0);
  await expect(
    page.getByTestId("pr-section-agent").getByRole("link", { name: "Watch agent" }),
  ).toHaveAttribute("href", "/work/55555555-5555-4555-8555-555555555555");
  // An unreadable repo is named, not silently missing.
  await expect(page.getByText(/Couldn.t read acme\/legacy/)).toBeVisible();
  // Someone else's PR the viewer has no part in is only under All on my repos.
  await expect(page.getByText("Dark mode for the usage charts")).toHaveCount(0);
  await page.getByRole("button", { name: /All on my repos/ }).click();
  await expect(page).toHaveURL(/lens=all/);
  await expect(page.getByText("Dark mode for the usage charts")).toBeVisible();

  // Filters narrow every section.
  await page.getByRole("searchbox", { name: "Filter pull requests" }).fill("#91");
  await expect(page.getByTestId("pr-row")).toHaveCount(1);
  await expect(page.getByTestId("pr-row")).toHaveAttribute("data-action", "resolve_conflicts");
});

test("headline tiles narrow the list and offer bulk actions; lenses group by relation", async ({
  page,
}) => {
  await page.route("**/api/pr-inbox*", (route) => route.fulfill({ json: prInboxFixture() }));
  const sent: unknown[] = [];
  await page.route("**/api/pr-inbox/actions", async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ json: { message: "Re-running the failed run" } });
  });
  await page.goto("/reviews?lens=all");

  // CI failing: #742, #729 (the agent's), #701 (someone else's).
  const ci = page.getByTestId("pr-tile-ci");
  await expect(ci).toContainText("3");
  await ci.click();
  await expect(page).toHaveURL(/bucket=ci/);
  await expect(ci).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("pr-bucket-ci").getByTestId("pr-row")).toHaveCount(3);

  // Re-run failed checks on all of them, after a confirmation that lists them.
  await page.getByRole("button", { name: "Re-run failed checks (3)" }).click();
  await expect(page.getByText("#701 Dark mode for the usage charts")).toBeVisible();
  await page.getByRole("button", { name: "Re-run failed checks", exact: true }).click();
  await expect(page.getByText(/Re-run failed checks: done for 3 PRs/)).toBeVisible();
  expect(sent).toHaveLength(3);
  expect(sent[0]).toMatchObject({ action: "rerun_checks" });

  // Clicking the tile again clears it.
  await ci.click();
  await expect(page).not.toHaveURL(/bucket=/);

  // Review requested: only what's asked of you.
  await page.getByRole("button", { name: /Review requested/ }).click();
  await expect(page.getByTestId("pr-row")).toHaveCount(2);
  await expect(page.getByText("GitLab MR pipelines")).toBeVisible();
  // Reviewed by me: the PR you asked changes on.
  await page.getByRole("button", { name: /Reviewed by me/ }).click();
  await expect(page.getByTestId("pr-row")).toHaveCount(1);
  await expect(page.getByText("Drop the legacy /api/task-configs alias")).toBeVisible();
});

test("the row menu offers every action the PR's state allows", async ({ page }) => {
  await page.route("**/api/pr-inbox*", (route) => route.fulfill({ json: prInboxFixture() }));
  let sent: unknown = null;
  await page.route("**/api/pr-inbox/actions", async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ json: { message: "Approved #745" } });
  });
  await page.goto("/reviews?lens=requested");
  await page.getByRole("button", { name: "More actions for #745" }).click();
  const menu = page.getByRole("menu", { name: "More actions for #745" });
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Open the diff",
    "Approve",
    "Draft a review with Optio",
    "Copy link",
  ]);
  await menu.getByRole("menuitem", { name: "Approve" }).click();
  await expect(page.getByText("Approved #745")).toBeVisible();
  expect(sent).toEqual({ prUrl: "https://github.com/acme/web/pull/745", action: "approve" });
  await expect(menu).toHaveCount(0);
});

test("send to agent, then merge after confirming", async ({ page }) => {
  await page.route("**/api/pr-inbox*", (route) => route.fulfill({ json: prInboxFixture() }));
  let sent: unknown = null;
  await page.route("**/api/pr-inbox/agent", async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: { taskId: "t-9", mode: "created" } });
  });
  let merged: unknown = null;
  await page.route("**/api/pull-requests/merge", async (route) => {
    merged = route.request().postDataJSON();
    await route.fulfill({ json: { merged: true } });
  });
  await page.goto("/reviews");

  const ci = page.getByTestId("pr-row").filter({ hasText: "Redis cluster pub/sub" });
  await ci.getByRole("button", { name: "Fix with agent" }).click();
  await expect(page.getByText("An agent is on #742")).toBeVisible();
  expect(sent).toEqual({ prUrl: "https://github.com/acme/web/pull/742", action: "fix_ci" });

  const ready = page.getByTestId("pr-row").filter({ hasText: "Fix ⌥↑" });
  await ready.getByRole("button", { name: "Merge" }).click();
  await expect(page.getByText("Squash and merge #733?")).toBeVisible();
  await expect(page.getByText(/Into main · CI green · approved by @kim/)).toBeVisible();
  expect(merged).toBeNull();
  await page.getByRole("button", { name: "Squash and merge", exact: true }).click();
  await expect(page.getByText("Merged #733")).toBeVisible();
  // The head this page saw: the platform refuses if someone pushed since.
  expect(merged).toEqual({
    prUrl: "https://github.com/acme/web/pull/733",
    mergeMethod: "squash",
    expectedHeadSha: "abc123",
  });
});

test("asks who you are when it doesn't know, and remembers", async ({ page }) => {
  let known = false;
  await page.route("**/api/pr-inbox*", (route) =>
    route.fulfill({ json: prInboxFixture(known ? ["jon"] : []) }),
  );
  let saved: unknown = null;
  await page.route("**/api/pr-inbox/handles", async (route) => {
    saved = route.request().postDataJSON();
    known = true;
    await route.fulfill({ json: { handles: ["jon"], source: "linked" } });
  });
  await page.goto("/reviews");

  await expect(page.getByRole("heading", { name: "Who are you on GitHub?" })).toBeVisible();
  // Everything shows meanwhile, and the personal views explain why they're off.
  await expect(page.getByRole("button", { name: "Needs me", exact: true })).toBeDisabled();
  await expect(page.getByText("Dark mode for the usage charts")).toBeVisible();
  // The guess is filled in (not a placeholder), and an empty field can't be saved.
  const login = page.getByRole("textbox", { name: "GitHub login" });
  await expect(login).toHaveValue("jon");
  await login.fill("");
  await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
  await login.fill("jon");
  await page.getByRole("button", { name: "Save" }).click();
  expect(saved).toEqual({ github: "jon" });
  await expect(page.getByRole("heading", { name: "Who are you on GitHub?" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Needs me/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByText("You are @jon")).toBeVisible();
});

test("fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/pr-inbox*", (route) => route.fulfill({ json: prInboxFixture() }));
  await page.goto("/reviews");
  await expect(page.getByTestId("pr-row").first()).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test("individual CI checks load only when expanded and stay open on refresh", async ({ page }) => {
  await page.route("**/api/pr-inbox*", (route) => route.fulfill({ json: prInboxFixture() }));
  const read: string[] = [];
  const job = "https://github.com/acme/web/actions/runs/123/job/456";
  await page.route("**/api/pull-requests/checks?*", (route) => {
    read.push(new URL(route.request().url()).searchParams.get("prUrl") ?? "");
    return route.fulfill({
      json: {
        headSha: "abc1234f",
        partial: false,
        checks: [
          { name: "API integration", status: "success" },
          { name: "Typecheck", status: "failure", url: job },
          { name: "Web E2E (Playwright 3/6)", status: "failure" },
          { name: "Mobile build", status: read.length === 1 ? "in_progress" : "success" },
          { name: "Preview deploy", status: "queued" },
          { name: "Visual regression", status: "pending" },
          { name: "Publish artifacts", status: "skipped" },
          { name: "Canary rollout", status: "cancelled", url: "https://other.example/job/9" },
        ],
      },
    });
  });
  await page.goto("/reviews");
  const trigger = page
    .getByTestId("pr-section-you")
    .getByTestId("pr-row")
    .first()
    .getByRole("button", { name: /CI: 2 failing/ });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(read).toHaveLength(0);
  await trigger.press("Enter");
  const panel = page.getByRole("dialog", { name: "CI checks" });
  await expect(panel.getByRole("listitem")).toHaveCount(8);
  expect(read).toEqual(["https://github.com/acme/web/pull/742"]);
  await expect(panel.getByRole("link")).toHaveAttribute("href", job);
  await expect(panel.getByRole("listitem").first()).toContainText("Typecheck");
  for (const label of ["Running", "Queued", "Pending", "Passed", "Skipped", "Cancelled"]) {
    await expect(panel.getByText(label, { exact: true })).toBeVisible();
  }
  await page.keyboard.press("Tab");
  const refresh = panel.getByRole("button", { name: "Refresh checks" });
  await expect(refresh).toBeFocused();
  await refresh.press("Enter");
  await expect(panel.getByText("Passed", { exact: true })).toHaveCount(2);
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await page.setViewportSize({ width: 375, height: 740 });
  await trigger.click();
  await expect(panel.getByRole("listitem")).toHaveCount(8);
  await expect(panel).toBeInViewport({ ratio: 1 });
  await page.mouse.click(4, 4);
  await expect(panel).toBeHidden();
});

test("CI details distinguish unavailable, empty, and limited provider results", async ({
  page,
}) => {
  await page.route("**/api/pr-inbox*", (route) => route.fulfill({ json: prInboxFixture() }));
  let reads = 0;
  await page.route("**/api/pull-requests/checks?*", (route) => {
    reads++;
    if (reads === 1) return route.fulfill({ status: 502, json: { error: "provider error" } });
    if (reads === 2)
      return route.fulfill({ json: { headSha: "abc1234", partial: false, checks: [] } });
    return route.fulfill({
      json: {
        headSha: "def1234",
        partial: true,
        workflowsOnly: true,
        checks: [{ name: "Smoke test", status: "neutral" }],
      },
    });
  });
  await page.goto("/reviews");
  await page.getByRole("button", { name: "CI passing" }).first().click();
  const panel = page.getByRole("dialog", { name: "CI checks" });
  const refresh = panel.getByRole("button", { name: "Refresh checks" });
  await expect(panel).toContainText("Couldn’t load CI checks");
  await refresh.click();
  await expect(panel).toContainText("No checks reported");
  await refresh.click();
  await expect(panel).toContainText("Some checks may be missing");
  await expect(panel).toContainText("GitHub returned workflows");
  await expect(panel.getByRole("listitem")).toContainText("Neutral");
  await expect(panel).toContainText("def1234");
});

test("missing CI details offer a safe provider link and stop polling until a manual refresh", async ({
  page,
}) => {
  await page.route("**/api/pr-inbox*", (route) => route.fulfill({ json: prInboxFixture() }));
  let reads = 0;
  await page.route("**/api/pull-requests/checks?*", (route) => {
    reads++;
    if (reads === 1)
      return route.fulfill({ status: 404, json: { error: "PR unavailable in this workspace" } });
    if (reads === 2) return route.fulfill({ status: 404, json: { message: "Route not found" } });
    return route.fulfill({
      json: { headSha: "abc1234", partial: false, checks: [{ name: "Build", status: "success" }] },
    });
  });
  await page.clock.install();
  await page.goto("/reviews");
  await page
    .getByRole("button", { name: /CI: 2 failing/ })
    .first()
    .click();
  const panel = page.getByRole("dialog", { name: "CI checks" });
  const refresh = panel.getByRole("button", { name: "Refresh checks" });
  await expect(panel).toContainText("add the repository");
  await expect(panel.getByRole("link", { name: "View checks on GitHub" })).toHaveAttribute(
    "href",
    "https://github.com/acme/web/pull/742/checks",
  );
  await page.clock.fastForward(31_000);
  expect(reads).toBe(1);
  await refresh.click();
  await expect(panel).toContainText("web and API versions");
  await refresh.click();
  await expect(panel.getByRole("listitem")).toContainText("Build");
  await expect(panel.getByRole("link")).toHaveCount(0);
});
