/**
 * "On this machine": the sessions a paired machine lists, from the Machines
 * page and the Work page, against the real API and a fake daemon. Resume
 * claims the session; once Optio has it, the row opens it instead.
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
    row({ dir: `${DIR}/archive`, branch: undefined }),
    row({ title: "Nightly changelog", scripted: true }),
  ];
  const daemon = await fakeDaemon(laptop.id, laptop.dirs, {
    screen: "$ claude --resume\r\n",
    sessions: (query) => ({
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
      titlesHidden: false,
    }),
  });
  let terminalId = "";
  try {
    await page.goto("/machines");
    const machine = page.getByRole("region", { name: "E2E laptop", exact: true });
    await machine.getByRole("button", { name: /On this machine/ }).click({ timeout: 30_000 });
    const list = machine.getByRole("list", { name: "Sessions on E2E laptop" });
    await expect(list.getByRole("listitem")).toHaveCount(3);
    await expect(machine.getByText(/12 more sessions in folders/)).toBeVisible();
    // An open one says why it has to wait.
    const open = list.getByRole("listitem", { name: /slow search query/ });
    await expect(open.getByText("Open now")).toBeVisible();
    await expect(open.getByText(/Codex \(pid 4242\) has this session open/)).toBeVisible();
    await expect(open.getByRole("button", { name: /Resume/ })).toBeDisabled();
    await expect(list.getByRole("listitem", { name: "Claude Code in archive" })).toBeVisible();

    await machine.getByLabel("Scripted runs").check();
    await expect(list.getByRole("listitem", { name: "Nightly changelog" })).toBeVisible();

    const shots = process.env.OPTIO_E2E_SHOTS;
    if (shots) {
      for (const [name, width, scheme] of [
        ["light", 1280, "light"],
        ["dark", 1280, "dark"],
        ["narrow", 390, "dark"],
      ] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.evaluate((s) => {
          document.documentElement.classList.toggle("dark", s === "dark");
          document.documentElement.classList.toggle("light", s === "light");
          document.documentElement.dataset.theme = s;
        }, scheme);
        await page.setViewportSize({ width, height: 900 });
        await list.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${shots}/machines-${name}.png` });
      }
      await page.setViewportSize({ width: 1280, height: 900 });
    }

    // The same list from Work, searched on the machine.
    await page.goto("/work");
    await page.getByRole("button", { name: "On this machine" }).click({ timeout: 30_000 });
    const dialog = page.getByRole("dialog", { name: "On this machine" });
    await expect(dialog.getByRole("listitem")).toHaveCount(3);
    if (shots) await page.screenshot({ path: `${shots}/work-dialog.png` });
    await dialog.getByRole("searchbox").fill("login");
    await expect(dialog.getByRole("listitem")).toHaveCount(1);
    await dialog.getByRole("button", { name: "Resume Fix the flaky login test" }).click();
    await page.waitForURL(/\/work\/[0-9a-f-]{36}/, { timeout: 30_000 });
    terminalId = /\/work\/([0-9a-f-]{36})/.exec(page.url())![1];

    // Now it is work in Optio: opened, not resumed twice.
    await page.goto("/work");
    await page.getByRole("button", { name: "On this machine" }).click({ timeout: 30_000 });
    await expect(
      dialog.getByRole("link", { name: "Open Fix the flaky login test" }),
    ).toHaveAttribute("href", `/work/${terminalId}`);
    await dialog.getByRole("button", { name: "Paste a session id" }).click();
    await expect(page.getByRole("dialog", { name: "Claim a session" })).toBeVisible();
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
