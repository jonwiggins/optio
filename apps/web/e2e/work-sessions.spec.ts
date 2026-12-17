/**
 * The Work list has a way into the session screen (`/work/:id`, the
 * terminal with every session in its rail): the Sessions button, which opens
 * on the session that most needs you.
 */
import { expect, test } from "@playwright/test";
import { liveTerminal } from "./fake-daemon";

import { API } from "./stack-ports";

// Headless Chromium normally hides native scrollbars. These interaction tests
// need the real thumb visible and draggable, as it is in the user's browser.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

test("the Work list opens the session screen", async ({ page, request }) => {
  const { hosts } = await (await request.get(`${API}/api/local/hosts`)).json();
  const laptop = hosts.find((h: { name: string }) => h.name === "E2E laptop");
  // A session on the seeded laptop (offline, so it waits for the machine).
  const created = await request.post(`${API}/api/local/terminals`, {
    data: {
      hostId: laptop.id,
      dir: "/Users/e2e/notes",
      title: "via Sessions",
      spec: { kind: "shell" },
    },
  });
  expect(created.ok()).toBe(true);
  const { terminal } = await created.json();
  const { rows } = await (await request.get(`${API}/api/work`)).json();
  expect(rows.find((r: { id: string }) => r.id === terminal.id)?.origin).toMatchObject({
    spawnedBy: "manual",
  });

  try {
    await page.goto("/work");
    const workRow = page
      .locator("article")
      .filter({ has: page.getByRole("link", { name: "via Sessions", exact: true }) });
    await expect(
      workRow
        .getByRole("img", { name: "Terminal · manual", exact: true })
        .getByTitle("Started by manual"),
    ).toBeVisible();
    await page.getByRole("link", { name: /^Sessions/ }).click();
    await expect(page).toHaveURL(/\/work\/[0-9a-f-]{36}$/, { timeout: 30_000 });
    // The session screen: its rail lists the sessions. The row is found by its
    // id: its pin and side-by-side buttons carry the title in their names too.
    const search = page.getByRole("searchbox", { name: "Search sessions" });
    await expect(search).toBeVisible();
    const row = page.locator(`[data-terminal-id="${terminal.id}"]`);
    await expect(row).toBeVisible();
    // The existing source belongs in the avatar; status belongs beside the title.
    const avatar = row.getByRole("img", { name: "Terminal · manual", exact: true });
    await expect(avatar.getByTitle("Started by manual")).toBeVisible();
    await expect(row.getByTitle("Started by manual")).toHaveCount(1);
    const harness = await avatar.locator(":scope > svg").boundingBox();
    const status = await row.locator(`[data-session-status="${terminal.id}"]`).boundingBox();
    expect(harness!.width).toBeGreaterThanOrEqual(24);
    expect(status!.x).toBeGreaterThan(harness!.x + harness!.width);
    await expect(row.locator(`[data-session-status="${terminal.id}"]`)).not.toHaveCSS(
      "position",
      "absolute",
    );

    // Typing filters the rail; the × that appears clears the search again and
    // keeps the focus in the box.
    const clear = page.getByRole("button", { name: "Clear search sessions", exact: true });
    await expect(clear).toBeHidden();
    await search.fill("no such session");
    await expect(row).toBeHidden();
    await clear.click();
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    await expect(clear).toBeHidden();
    await expect(row).toBeVisible();
  } finally {
    await request.delete(`${API}/api/local/terminals/${terminal.id}`);
  }
});

test("the session sidebar resizes, remembers its width and keeps the mobile drawer", async ({
  page,
  request,
}) => {
  const { hosts } = await (await request.get(`${API}/api/local/hosts`)).json();
  const laptop = hosts.find((h: { name: string }) => h.name === "E2E laptop");
  const created = await request.post(`${API}/api/local/terminals`, {
    data: {
      hostId: laptop.id,
      dir: "/Users/e2e/notes",
      title: "Resize sidebar",
      spec: { kind: "shell" },
    },
  });
  expect(created.ok()).toBe(true);
  const { terminal } = await created.json();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/work/${terminal.id}`);
    const rail = page.getByRole("complementary", { name: "Session sidebar" });
    const handle = page.getByRole("separator", { name: "Resize session sidebar" });
    await expect(handle).toBeVisible();
    await expect(rail).toHaveCSS("width", "240px");
    const dragTo = async (x: number) => {
      const box = (await handle.boundingBox())!;
      const start = box.x + box.width - 1;
      const currentWidth = (await rail.boundingBox())!.width;
      await page.mouse.move(start, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(start + x - currentWidth, box.y + box.height / 2, { steps: 12 });
      await page.mouse.up();
    };
    await dragTo(360);
    await expect(rail).toHaveCSS("width", "360px");
    await page.reload();
    await expect(rail).toHaveCSS("width", "360px");
    await dragTo(800);
    await expect(rail).toHaveCSS("width", "440px");
    await dragTo(80);
    await expect(rail).toHaveCSS("width", "200px");
    await expect(page.locator("body")).not.toHaveCSS("user-select", "none");

    await handle.focus();
    await page.keyboard.press("ArrowRight");
    await expect(rail).toHaveCSS("width", "216px");
    await page.keyboard.press("End");
    await expect(rail).toHaveCSS("width", "440px");
    await page.setViewportSize({ width: 800, height: 900 });
    await expect(rail).toHaveCSS("width", "360px");
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(rail).toHaveCSS("width", "440px");
    await page.keyboard.press("Control+Shift+b");
    await expect(rail).toBeHidden();
    await page.keyboard.press("Control+Shift+b");
    await expect(rail).toBeVisible();
    await expect(rail).toHaveCSS("width", "440px");
    await handle.dblclick({ position: { x: (await handle.boundingBox())!.width - 1, y: 12 } });
    await expect(rail).toHaveCSS("width", "240px");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
    await expect(rail).toHaveCSS("width", "240px");
    await expect(page.getByRole("searchbox", { name: "Search sessions" })).toBeVisible();
    await expect(handle).toBeHidden();
  } finally {
    await request.delete(`${API}/api/local/terminals/${terminal.id}`);
  }
});

test("the session scrollbar and resize handle have independent drag targets", async ({
  page,
  request,
}) => {
  const { hosts } = await (await request.get(`${API}/api/local/hosts`)).json();
  const laptop = hosts.find((h: { name: string }) => h.name === "E2E laptop");
  const ids: string[] = [];
  try {
    for (let i = 0; i < 12; i++) {
      const created = await request.post(`${API}/api/local/terminals`, {
        data: {
          hostId: laptop.id,
          dir: "/Users/e2e/notes",
          title: `Scroll session ${i + 1}`,
          spec: { kind: "shell" },
        },
      });
      expect(created.ok()).toBe(true);
      ids.push((await created.json()).terminal.id);
    }
    await page.setViewportSize({ width: 1280, height: 620 });
    await page.goto(`/work/${ids.at(-1)}`);
    const rail = page.getByRole("complementary", { name: "Session sidebar" });
    const list = rail.getByRole("region", { name: "Sessions", exact: true });
    const handle = rail.getByRole("separator", { name: "Resize session sidebar" });
    const search = page.getByRole("searchbox", { name: "Search sessions" });
    await expect(list.locator(`[data-terminal-id="${ids[0]}"]`)).toBeAttached();
    await expect(rail).toHaveCSS("width", "240px");
    const headerY = (await search.boundingBox())!.y;
    await list.evaluate((el) => {
      el.scrollTop = 0;
    });
    const metrics = await list.evaluate((el: HTMLElement) => ({
      height: el.clientHeight,
      content: el.scrollHeight,
      gutter: el.offsetWidth - el.clientWidth,
    }));
    expect(metrics.content).toBeGreaterThan(metrics.height);
    expect(metrics.gutter).toBe(0);
    const box = (await list.boundingBox())!;
    const activeRow = list.locator('[aria-current="page"]');
    const rowBox = (await activeRow.boundingBox())!;
    const leftInset = rowBox.x - box.x;
    const rightInset = box.x + box.width - (rowBox.x + rowBox.width);
    expect(leftInset).toBe(6);
    expect(rightInset).toBe(leftInset);
    await expect(activeRow).toHaveCSS("border-top-right-radius", "12px");
    const scrollbar = rail.getByRole("scrollbar", { name: "Scroll sessions" });
    const scrollBox = (await scrollbar.boundingBox())!;
    const resizeBox = (await handle.boundingBox())!;
    const railBox = (await rail.boundingBox())!;
    expect(resizeBox.x + resizeBox.width).toBeLessThanOrEqual(railBox.x + railBox.width);
    expect(scrollBox.x + scrollBox.width).toBeLessThanOrEqual(resizeBox.x + resizeBox.width - 2);
    expect(scrollBox.x).toBeLessThan(rowBox.x + rowBox.width);

    // The overlay thumb scrolls the native viewport without catching the resizer.
    const thumb = (await scrollbar.locator("[data-session-scroll-thumb]").boundingBox())!;
    expect(box.x + box.width - (thumb.x + thumb.width)).toBe(2);
    const thumbX = thumb.x + thumb.width / 2;
    const thumbY = thumb.y + thumb.height / 2;
    // Overlapping hit boxes resolve to the scroll overlay, then the outer
    // resize edge. Neither reaches over the terminal's first character.
    expect(
      await page.evaluate(
        ({ x, y }) =>
          document
            .elementFromPoint(x, y)
            ?.closest('[role="scrollbar"]')
            ?.getAttribute("aria-label"),
        { x: thumbX, y: thumbY },
      ),
    ).toBe("Scroll sessions");
    expect(
      await page.evaluate(
        ({ x, y }) =>
          document
            .elementFromPoint(x, y)
            ?.closest('[role="separator"]')
            ?.getAttribute("aria-label"),
        { x: resizeBox.x + resizeBox.width - 1, y: thumbY },
      ),
    ).toBe("Resize session sidebar");
    await page.mouse.move(thumbX, thumbY);
    await page.mouse.down();
    await page.mouse.move(thumbX, thumbY + 120, { steps: 12 });
    await page.mouse.up();
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
    await expect(rail).toHaveCSS("width", "240px");
    expect((await search.boundingBox())!.y).toBe(headerY);

    await scrollbar.focus();
    await page.keyboard.press("Home");
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(0);
    await page.mouse.move(thumbX, thumbY);
    await page.mouse.wheel(0, 120);
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press("End");
    await expect
      .poll(() => list.evaluate((el) => el.scrollTop + el.clientHeight))
      .toBe(metrics.content);
    await list.focus();
    await page.keyboard.press("Home");
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(0);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 150);
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

    await handle.focus();
    await page.keyboard.press("ArrowRight");
    await expect(rail).toHaveCSS("width", "256px");
    // Filtering removes the scrollable content without shifting the rows.
    const listWidth = (await list.boundingBox())!.width;
    await search.fill("Scroll session 12");
    await expect(list.locator("[data-terminal-id]")).toHaveCount(1);
    expect((await list.boundingBox())!.width).toBe(listWidth);
    expect(await list.evaluate((el: HTMLElement) => el.offsetWidth - el.clientWidth)).toBe(
      metrics.gutter,
    );
    await expect(scrollbar).toHaveCount(0);
    await page.screenshot({ path: "/tmp/optio-session-balanced-sidebar.png" });
  } finally {
    for (const id of ids) await request.delete(`${API}/api/local/terminals/${id}`);
  }
});

test("terminal history scrolls inside the session without an extra page scrollbar", async ({
  page,
  request,
}) => {
  const terminal = await liveTerminal(request, {
    title: "Session scrolling",
    screen: "$ ready\r\n",
  });
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/work/${terminal.id}`);
    const viewport = page.locator(".local-xterm .xterm-viewport");
    await expect(viewport).toBeVisible();
    await expect.poll(() => terminal.resizes.length).toBeGreaterThan(0);
    // No native scrollbar takes room beside the terminal, and xterm.js's own
    // (drawn over the terminal's right edge) shows only with history to scroll.
    const gutter = () => viewport.evaluate((el: HTMLElement) => el.offsetWidth - el.clientWidth);
    const scrollbar = page.locator(".local-xterm .xterm-scrollable-element > .scrollbar.vertical");
    const lastLine = page.locator(".local-xterm .xterm-rows").getByText("Output line 119");
    const pageOverflow = () =>
      page.evaluate(() => {
        const main = document.querySelector("main")!;
        return {
          document: document.documentElement.scrollHeight - document.documentElement.clientHeight,
          page: main.scrollHeight - main.clientHeight,
          horizontal: main.scrollWidth - main.clientWidth,
          offset: main.scrollTop,
        };
      });
    // No scrollbar for a fresh terminal with no history to scroll through.
    await expect.poll(gutter).toBe(0);
    await page.locator(".local-xterm").hover();
    await expect(scrollbar).not.toHaveClass(/(^| )visible( |$)/);
    const headerY = (await page.getByRole("textbox", { name: "Session title" }).boundingBox())!.y;
    terminal.output(Array.from({ length: 120 }, (_, i) => `Output line ${i}\r\n`).join(""));
    // The terminal follows its output to the last line; the wheel scrolls
    // back through the history, inside the terminal.
    await expect(lastLine).toBeVisible();
    await page.locator(".local-xterm").hover();
    await page.mouse.wheel(0, -300);
    await expect(lastLine).toHaveCount(0);
    await expect(scrollbar).toHaveClass(/(^| )visible( |$)/);
    await expect.poll(gutter).toBe(0);
    await expect.poll(pageOverflow).toEqual({ document: 0, page: 0, horizontal: 0, offset: 0 });
    expect((await page.getByRole("textbox", { name: "Session title" }).boundingBox())!.y).toBe(
      headerY,
    );

    // Full-screen TUIs use the alternate buffer, which has no scrollback.
    terminal.output("\x1b[?1049h\x1b[2J\x1b[HFull-screen session");
    for (const size of [
      { width: 1000, height: 500 },
      { width: 390, height: 700 },
    ]) {
      await page.setViewportSize(size);
      await expect.poll(gutter).toBe(0);
      await expect(scrollbar).not.toHaveClass(/(^| )visible( |$)/);
      await expect.poll(pageOverflow).toEqual({ document: 0, page: 0, horizontal: 0, offset: 0 });
    }
  } finally {
    await terminal.done();
  }
});

test("switching sessions preserves the rail while work resolves and restores normal navigation on exit", async ({
  page,
  request,
}) => {
  const { hosts } = await (await request.get(`${API}/api/local/hosts`)).json();
  const laptop = hosts.find((h: { name: string }) => h.name === "E2E laptop");
  const ids: string[] = [];
  let release = () => {};
  try {
    for (const title of ["Stable rail first", "Stable rail second"]) {
      const response = await request.post(`${API}/api/local/terminals`, {
        data: { hostId: laptop.id, dir: "/Users/e2e/notes", title, spec: { kind: "shell" } },
      });
      expect(response.ok()).toBe(true);
      ids.push((await response.json()).terminal.id);
    }
    await page.goto(`/work/${ids[0]}`);
    const rail = page.getByRole("complementary", { name: "Session sidebar" });
    const search = page.getByRole("searchbox", { name: "Search sessions" });
    await expect(rail).toBeVisible();
    await search.fill("Stable rail");
    await expect(rail.locator("[data-terminal-id]")).toHaveCount(2);
    const originalRail = await rail.elementHandle();
    const order = await rail
      .locator("[data-terminal-id]")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-terminal-id")));
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`**/api/work/${ids[1]}`, async (route) => {
      await blocked;
      await route.continue();
    });
    await rail.locator(`[data-terminal-id="${ids[1]}"]`).click();
    await expect(page).toHaveURL(`/work/${ids[1]}`);
    await expect(page.getByRole("status", { name: "Loading work" })).toBeVisible();
    await expect(rail).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Sidebar", exact: true })).toHaveCount(0);
    await expect(search).toHaveValue("Stable rail");
    expect(await originalRail!.evaluate((el) => el.isConnected)).toBe(true);
    release();
    await expect(rail.locator(`[data-terminal-id="${ids[1]}"]`)).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(await originalRail!.evaluate((el) => el.isConnected)).toBe(true);
    expect(
      await rail
        .locator("[data-terminal-id]")
        .evaluateAll((els) => els.map((el) => el.getAttribute("data-terminal-id"))),
    ).toEqual(order);
    await page.goBack();
    await expect(rail.locator(`[data-terminal-id="${ids[0]}"]`)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(search).toHaveValue("Stable rail");
    expect(await originalRail!.evaluate((el) => el.isConnected)).toBe(true);
    await rail.getByRole("link", { name: "All work", exact: true }).click();
    await expect(page).toHaveURL("/work");
    await expect(page.getByRole("complementary", { name: "Sidebar", exact: true })).toBeVisible();
  } finally {
    release();
    for (const id of ids) await request.delete(`${API}/api/local/terminals/${id}`);
  }
});

test("Local CI details follow the terminal through refresh and navigation for a resolved GitHub ref", async ({
  page,
  request,
}) => {
  const { hosts } = await (await request.get(`${API}/api/local/hosts`)).json();
  const host = hosts.find((h: { name: string }) => h.name === "E2E laptop");
  const response = await request.post(`${API}/api/local/terminals`, {
    data: {
      hostId: host.id,
      dir: "/Users/e2e/notes",
      title: "Session checks",
      spec: { kind: "shell" },
    },
  });
  expect(response.ok()).toBe(true);
  const { terminal } = await response.json();
  const ref = "https://github.com/acme/private/issues/4";
  const pr = "https://github.com/acme/private/pull/4";
  const reads: URLSearchParams[] = [];
  try {
    await page.route(`**/api/local/terminals/${terminal.id}`, (route) =>
      route.fulfill({
        json: {
          terminal: {
            ...terminal,
            links: [{ url: ref, label: "#4", provider: "github", kind: "ref" }],
          },
        },
      }),
    );
    await page.route("**/api/work-links/status?*", (route) =>
      route.fulfill({
        json: { statuses: [{ url: ref, state: "open", checks: "pending" }] },
      }),
    );
    await page.route("**/api/pull-requests/checks?*", (route) => {
      reads.push(new URL(route.request().url()).searchParams);
      return route.fulfill({
        json: {
          headSha: reads.length === 1 ? "abc1234" : "def1234",
          partial: reads.length === 1,
          sessionSnapshot: reads.length === 1,
          checks:
            reads.length === 1
              ? [{ name: "CI", status: "in_progress" }]
              : [
                  {
                    name: "CI / Compile",
                    status: "success",
                    url: "https://github.com/acme/private/actions/runs/9/job/10",
                  },
                ],
        },
      });
    });
    await page.goto(`/work/${terminal.id}`);
    const button = page.getByRole("button", { name: "CI checks for #4, pending" }).first();
    await button.click();
    const panel = page.getByRole("dialog", { name: "CI checks" });
    await expect(panel.getByRole("listitem")).toContainText("Running");
    await expect(panel.getByRole("link", { name: "View checks on GitHub" })).toHaveAttribute(
      "href",
      pr + "/checks",
    );
    await panel.getByRole("button", { name: "Refresh checks" }).click();
    await expect(panel.getByRole("listitem")).toContainText("Passed");
    await expect(panel).toContainText("def1234");
    await expect(panel.getByRole("link", { name: "CI / Compile" })).toHaveAttribute(
      "href",
      "https://github.com/acme/private/actions/runs/9/job/10",
    );
    await expect(panel.getByText("Showing the session badge", { exact: false })).toHaveCount(0);
    await page.goto("/work");
    await expect(panel).toBeHidden();
    await page.goBack();
    await button.click();
    await expect(panel.getByRole("listitem")).toContainText("Passed");
    expect(reads).toHaveLength(3);
    for (const query of reads) {
      expect(query.get("sessionId")).toBe(terminal.id);
      expect(query.get("prUrl")).toBe(pr);
    }
  } finally {
    await request.delete(`${API}/api/local/terminals/${terminal.id}`);
  }
});
