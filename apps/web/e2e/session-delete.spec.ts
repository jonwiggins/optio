import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { API, liveTerminal } from "./fake-daemon";

test("session rail ends a live row first, deletes it once stopped after confirming, and moves to the next row", async ({
  page,
  request,
}) => {
  const fixture = `session-delete-${randomUUID()}`;
  const liveTitle = `Keep this session open ${fixture}`;
  const live = await liveTerminal(request, {
    title: liveTitle,
    screen: "$ ready\r\n",
  });
  const { hosts } = await (await request.get(`${API}/api/local/hosts`)).json();
  const host = hosts.find((h: { name: string }) => h.name === "E2E laptop");
  const create = async (title: string, stop = false) => {
    const response = await request.post(`${API}/api/local/terminals`, {
      data: { hostId: host.id, dir: "/Users/e2e/notes", title, spec: { kind: "shell" } },
    });
    expect(response.ok()).toBe(true);
    const { terminal } = await response.json();
    const state = async () =>
      (await (await request.get(`${API}/api/local/terminals/${terminal.id}`)).json()).terminal
        .state;
    await expect.poll(state).toBe("running");
    if (stop) {
      await request.post(`${API}/api/local/terminals/${terminal.id}/kill`);
      await expect.poll(state).toBe("exited");
    }
    return terminal;
  };
  const target = await create(`Delete from sidebar ${fixture}`);
  const current = await create(`Delete current session ${fixture}`, true);
  const unrelated = await create("Unrelated session", true);
  try {
    await page.goto(`/work/${live.id}`);
    // The rail is global: isolate this fixture through the same search users use.
    await page.getByRole("searchbox", { name: "Search sessions", exact: true }).fill(fixture);
    await expect(page.locator(`[data-terminal-id="${unrelated.id}"]`)).toHaveCount(0);
    // A running row offers End session, not Delete; ending turns it into Delete.
    const kill = page.getByRole("button", { name: `End ${target.title}`, exact: true });
    await expect(kill).toBeEnabled();
    await expect(
      page.getByRole("button", { name: `Delete ${target.title}`, exact: true }),
    ).toHaveCount(0);
    await expect(page.getByRole("button", { name: `End ${liveTitle}`, exact: true })).toBeEnabled();
    await kill.click();
    const remove = page.getByRole("button", { name: `Delete ${target.title}`, exact: true });
    await expect(remove).toBeEnabled();
    expect(
      (await (await request.get(`${API}/api/local/terminals/${target.id}`)).json()).terminal.state,
    ).toBe("exited");
    // Deleting asks first: Cancel keeps the row, Delete in the card removes it.
    await remove.click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.locator(`[data-terminal-id="${target.id}"]`)).toHaveCount(1);
    await remove.click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page.locator(`[data-terminal-id="${target.id}"]`)).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/work/${live.id}$`));
    expect((await request.get(`${API}/api/local/terminals/${target.id}`)).status()).toBe(404);

    // Deleting the open session moves to the next row in the rail, not /work.
    // Simulate a cold load. Search must belong to the resolved workspace,
    // even when identity loads after the session page.
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/auth/me", async (route) => {
      await ready;
      await route.continue();
    });
    const search = page.getByRole("searchbox", { name: "Search sessions", exact: true });
    try {
      await page.goto(`/work/${current.id}`);
      await expect(page.getByRole("complementary", { name: "Session sidebar" })).toBeVisible();
      expect(await search.count()).toBe(0);
    } finally {
      release();
    }
    await search.fill(fixture);
    await expect(search).toHaveValue(fixture);
    await expect(page.getByRole("button", { name: `End ${liveTitle}`, exact: true })).toBeEnabled();
    await page.getByRole("button", { name: `Delete ${current.title}`, exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/work/${live.id}$`));
    expect((await request.get(`${API}/api/local/terminals/${current.id}`)).status()).toBe(404);
  } finally {
    await request.delete(`${API}/api/local/terminals/${target.id}`);
    await request.delete(`${API}/api/local/terminals/${current.id}`);
    await request.delete(`${API}/api/local/terminals/${unrelated.id}`);
    await live.done();
  }
});
