import { expect, test } from "@playwright/test";
import { API } from "./fake-daemon";

test("repo setup keeps pod and worktree commands separate and reviews opt in", async ({
  page,
  request,
}) => {
  const fullName = `e2e-org/worktree-setup-${Date.now()}`;
  const created = await request.post(`${API}/api/repos`, {
    data: { repoUrl: `https://github.com/${fullName}`, fullName },
  });
  expect(created.ok()).toBe(true);
  const { repo } = await created.json();
  const url = `/api/repos/${repo.id}`;
  const save = async () => {
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(url) && r.request().method() === "PATCH",
    );
    await page.getByRole("button", { name: "Save Settings" }).click();
    expect((await saved).ok()).toBe(true);
  };

  try {
    await page.goto(`/repos/${repo.id}`);
    await page.getByRole("button", { name: "Setup commands and custom Dockerfile" }).click();
    const shared = page.getByLabel("Pod setup commands");
    const commands = page.getByLabel("Worktree setup commands");
    const reviews = page.getByRole("checkbox", { name: "Also prepare new review worktrees" });
    await expect(reviews).toBeDisabled();
    await shared.fill("mkdir -p ~/.cache/npm");
    await commands.fill("npm ci --ignore-scripts");
    await expect(reviews).not.toBeChecked();
    await reviews.check();
    await save();

    await page.reload();
    await expect(shared).toHaveValue("mkdir -p ~/.cache/npm");
    await expect(commands).toHaveValue("npm ci --ignore-scripts");
    await expect(reviews).toBeChecked();
    await commands.clear();
    await expect(reviews).not.toBeChecked();
    await save();
    const updated = (await (await request.get(`${API}${url}`)).json()).repo;
    expect(updated.setupCommands).toBe("mkdir -p ~/.cache/npm");
    expect(updated.worktreeSetup).toBeNull();
  } finally {
    await request.delete(`${API}${url}`);
  }
});
