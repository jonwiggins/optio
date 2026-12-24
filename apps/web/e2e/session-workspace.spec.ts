import { expect, test } from "@playwright/test";
import { API, liveTerminal } from "./fake-daemon";
import type { WorkRow } from "@/lib/work-feed";

test("Local, pods and all runs share the session workspace and keep their own actions", async ({
  page,
  request,
}) => {
  test.setTimeout(120000);
  const { rows }: { rows: WorkRow[] } = await (await request.get(API + "/api/work")).json();
  const task = rows.find((r) => r.source === "repo-task" && r.name === "E2E: opens a PR")!;
  const job = rows.find((r) => r.source === "standalone" && !r.recurring)!;
  const agent = rows.find((r) => r.source === "persistent-agent")!;
  const local = await liveTerminal(request, { title: "Release notes", screen: "$ ready\r\n" });
  const { session: pod } = await (
    await request.post(API + "/api/sessions", {
      data: { repoUrl: "https://github.com/e2e-org/e2e-repo", title: "Release checks" },
    })
  ).json();
  try {
    local.send({
      type: "transcript",
      entries: [
        {
          seq: 1,
          role: "assistant",
          kind: "text",
          text: "I checked the release notes against the merged changes.",
          at: new Date().toISOString(),
          detail: null,
          toolName: null,
          toolUseId: null,
          isError: false,
        },
      ],
    });
    // The fake runtime has no git provider to generate an actual review draft.
    const review = {
      id: "46e38528-da25-4c82-8364-a4019ca53bea",
      repoOwner: "e2e-org",
      repoName: "e2e-repo",
      prUrl: "https://github.com/e2e-org/e2e-repo/pull/42",
      prNumber: 42,
      summary: "Ready for review",
      verdict: "comment",
      state: "ready",
      origin: "manual",
      fileComments: [],
      updatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };
    await page.route("**/api/pr-reviews/" + review.id + "**", (route) =>
      route.fulfill({ json: { review, runs: [], logs: [], messages: [] } }),
    );
    for (const [name, url] of Object.entries({
      local: "/work/" + local.id,
      pod: "/work/" + pod.id,
      task: task.href,
      job: job.href,
      agent: agent.href,
      review: "/reviews/" + review.id,
    })) {
      await page.setViewportSize({ width: 1440, height: 920 });
      await page.goto(url);
      const header = page.locator("main [data-session-workspace] > [data-session-header]").first();
      await expect(header.getByRole("button", { name: "Switch work" })).toBeVisible();
      await expect(page.getByRole("complementary", { name: "Session sidebar" })).toBeVisible();
      if (name === "local") {
        await header.getByRole("radio", { name: "Chat" }).click();
        await expect(
          page.getByText("I checked the release notes against the merged changes."),
        ).toBeVisible();
      } else {
        const views = header.getByRole("group", { name: "Session view", exact: true });
        await views.getByRole("button", { name: "Split", exact: true }).waitFor();
        await expect(views.getByRole("button").first()).toHaveAttribute("aria-pressed", "true");
        await expect(page.getByRole("separator", { name: /^Resize .* and / })).toHaveCount(0);
        await views.getByRole("button", { name: "Split", exact: true }).click();
        await expect(page.getByRole("separator", { name: /^Resize .* and / })).toBeVisible();
        await views.getByRole("button").first().click();
      }
      if (name === "review")
        await page.getByPlaceholder("Review summary...").fill("Keep this draft");
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 920 });
        if (width === 390 && name !== "local")
          await expect(header.getByRole("button", { name: "Split", exact: true })).toHaveCount(0);
        await expect
          .poll(() => header.evaluate((el) => el.scrollWidth - el.clientWidth))
          .toBeLessThanOrEqual(1);
        if (process.env.OPTIO_PREVIEW_DIR)
          await page.screenshot({
            path: process.env.OPTIO_PREVIEW_DIR + "/" + name + "-" + width + ".png",
            animations: "disabled",
          });
      }
      if (name === "review") {
        await header.getByRole("button", { name: "Details", exact: true }).click();
        await header.getByRole("button", { name: "Session", exact: true }).click();
        await expect(page.getByPlaceholder("Review summary...")).toHaveValue("Keep this draft");
      }
    }
  } finally {
    await request.post(API + "/api/sessions/" + pod.id + "/end");
    await local.done();
  }
});
