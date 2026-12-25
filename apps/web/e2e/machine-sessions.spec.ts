/**
 * "Continue a session": the sessions a paired machine lists, reached from the
 * Machines page and the Work page, against the real API and a fake daemon.
 * Resume claims the session; once Optio has it, the row opens it instead. A
 * pasted id that isn't listed can still be claimed, with the claim's errors.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { API, fakeDaemon } from "./fake-daemon";

const DIR = "/Users/e2e/notes";

test("sessions on a machine are listed, searched and resumed", async ({ page, request }) => {
  const { hosts } = await (await request.get(`${API}/api/local/hosts`)).json();
  const laptop = hosts.find((h: { name: string }) => h.name === "E2E laptop");
  const row = (over: Record<string, unknown>) => ({
    agent: "claude-code",
    sessionId: randomUUID(),
    dir: DIR,
    branch: "main",
    lastActivityAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    open: false,
    ...over,
  });
  const all = [
    row({
      agent: "codex",
      title: "Investigate the slow search query on the reports page",
      open: true,
      live: "Codex (pid 4242) has this session open",
      branch: "perf/reports-search",
    }),
    row({ title: "Fix the flaky login test" }),
    row({
      dir: `${DIR}/archive`,
      branch: undefined,
      lastActivityAt: new Date(Date.now() - 30 * 86_400_000).toISOString(),
    }),
    row({ title: "Nightly changelog", scripted: true }),
  ];
  /** Every search the machine was sent. */
  const asked: string[] = [];
  const daemon = await fakeDaemon(laptop.id, laptop.dirs, {
    screen: "$ claude --resume\r\n",
    sessions: (query) => {
      if (query.search) asked.push(query.search);
      return {
        sessions: all.filter(
          (s) =>
            (query.includeScripted || !("scripted" in s)) &&
            JSON.stringify(s)
              .toLowerCase()
              .includes(query.search ?? ""),
        ),
        nextCursor: null,
        hiddenCount: 12,
        missingCount: 3,
        unverifiedCount: 1,
        titlesHidden: false,
      };
    },
  });
  let terminalId = "";
  try {
    // From the machine's card, already narrowed to that machine.
    await page.goto("/machines");
    const machine = page.getByRole("region", { name: "E2E laptop", exact: true });
    await machine
      .getByRole("link", { name: "Continue a session from E2E laptop" })
      .click({ timeout: 30_000 });
    await page.waitForURL(`**/work?view=machine&host=${laptop.id}`);
    const main = page.locator("main");
    const rows = main.getByRole("listitem");
    await expect(rows).toHaveCount(3, { timeout: 30_000 });
    await expect(main.getByRole("heading", { name: "Earlier" })).toBeVisible();
    await expect(rows.filter({ hasText: "notes/archive" })).toHaveCount(1);
    await main.getByRole("button", { name: "16 sessions not shown · Why?" }).click();
    await expect(main.getByText("12 in folders this machine doesn't share.")).toBeVisible();
    // An open one says why it has to wait, when asked.
    const open = main.getByRole("listitem", { name: /slow search query/ });
    await expect(open.getByText(/pid 4242/)).toHaveCount(0);
    await open.getByRole("button", { name: "Open in another terminal" }).click();
    await expect(open.getByText(/Codex \(pid 4242\) has this session open/)).toBeVisible();
    await expect(open.getByRole("button", { name: /Resume/ })).toHaveCount(0);

    // A machine that can't check what is open says so once, and is asked again.
    const before = { openUnknown: undefined, ...all[0] };
    Object.assign(all[0], { open: false, live: "could not verify", openUnknown: true });
    await main.getByRole("button", { name: "Refresh sessions" }).click();
    await expect(main.getByText(/couldn't check which Codex sessions are open/)).toBeVisible();
    await expect(open.getByRole("button")).toHaveCount(0);
    Object.assign(all[0], before);
    await main.getByRole("button", { name: "Retry" }).click();
    await expect(open.getByRole("button", { name: "Open in another terminal" })).toBeVisible();

    // Filters are in the address, and the menu works from the keyboard.
    await main.getByLabel("More filters").focus();
    await page.keyboard.press("Enter");
    await main.getByLabel(/Scripted runs/).check();
    await page.keyboard.press("Escape");
    await expect(main.getByLabel("More filters, 1 on")).toBeFocused();
    await expect(rows).toHaveCount(4);
    await page.reload();
    await expect(main.getByRole("listitem", { name: "Nightly changelog" })).toBeVisible({
      timeout: 30_000,
    });

    // The same view from Work, at phone width: nothing runs off the side.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/work");
    await main.getByRole("link", { name: "Continue a session" }).click({ timeout: 30_000 });
    await expect(rows).toHaveCount(3, { timeout: 30_000 });
    expect(await main.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    const searchbox = main.getByRole("searchbox");
    await searchbox.fill("login");
    await expect(rows).toHaveCount(1);

    // Pasted text finds its session; one that isn't there can be asked for.
    asked.length = 0;
    await searchbox.fill(`/Users/e2e/.claude/projects/-secret/${all[2].sessionId}.jsonl`);
    await expect(main.getByRole("listitem", { name: "Claude Code in archive" })).toBeVisible();
    expect(asked).toEqual([all[2].sessionId]);
    await searchbox.fill(`claude --resume ${randomUUID()}`);
    const miss = main.getByRole("region", { name: /^Claude Code session/ });
    await searchbox.press("Enter");
    await expect(miss.getByRole("alert")).toContainText("found no such session");

    await searchbox.fill("login");
    await main.getByRole("button", { name: "Resume Fix the flaky login test" }).click();
    await page.waitForURL(/\/work\/[0-9a-f-]{36}/, { timeout: 30_000 });
    terminalId = /\/work\/([0-9a-f-]{36})/.exec(page.url())![1];

    // Now it is work in Optio: opened, not resumed twice.
    await page.goto("/work?view=machine");
    await expect(main.getByRole("link", { name: "Open Fix the flaky login test" })).toHaveAttribute(
      "href",
      `/work/${terminalId}`,
      { timeout: 30_000 },
    );
  } finally {
    if (terminalId) {
      await request.post(`${API}/api/local/terminals/${terminalId}/kill`);
      await expect
        .poll(
          async () =>
            (await (await request.get(`${API}/api/local/terminals/${terminalId}`)).json()).terminal
              .state,
        )
        .toBe("exited");
      await request.delete(`${API}/api/local/terminals/${terminalId}`);
    }
    daemon.close();
  }
});
