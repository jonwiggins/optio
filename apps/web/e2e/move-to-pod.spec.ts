/**
 * "Move to a pod": from a machine's session list, past what the dialog says
 * stays behind, to a pod session with the earlier conversation in its chat.
 * Against the real API with a fake daemon and the fake container runtime.
 */
import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { API, fakeDaemon } from "./fake-daemon";

const DIR = "/Users/e2e/notes";

test("a machine's session is moved to a pod", async ({ page, request }) => {
  const { hosts } = await (await request.get(`${API}/api/local/hosts`)).json();
  const laptop = hosts.find((h: { name: string }) => h.name === "E2E laptop");
  const { repos } = await (await request.get(`${API}/api/repos`)).json();
  const repo = repos[0].repoUrl as string;
  const sessionId = randomUUID();
  const transcript = Buffer.from(JSON.stringify({ type: "user", cwd: DIR, sessionId }) + "\n");
  const exportInfo = {
    agent: "claude-code",
    sessionId,
    dir: DIR,
    lastActivityAt: "2026-12-01T00:00:00.000Z",
    size: transcript.length,
    repoUrl: "https://github.com/someone/else",
    branch: "main",
    commit: "b".repeat(40),
    dirty: true,
    unpushedCommits: 2,
  };
  const at = "2026-12-01T00:00:00.000Z";
  const daemon = await fakeDaemon(laptop.id, laptop.dirs, {
    sessions: () => ({
      sessions: [
        {
          agent: "claude-code",
          sessionId,
          dir: DIR,
          branch: "main",
          title: "Fix the flaky login test",
          lastActivityAt: at,
          open: false,
        },
      ],
      nextCursor: null,
      hiddenCount: 0,
      missingCount: 0,
      unverifiedCount: 0,
      titlesHidden: false,
    }),
    exports: ({ op }) =>
      op === "inspect"
        ? { info: exportInfo }
        : op === "open"
          ? { info: exportInfo, exportId: "e1" }
          : op === "read"
            ? {
                dataB64: transcript.toString("base64"),
                done: true,
                sha256: createHash("sha256").update(transcript).digest("hex"),
              }
            : op === "history"
              ? {
                  entries: [
                    { seq: 1, role: "user", kind: "text", text: "Why does login flake?", at },
                    { seq: 2, role: "assistant", kind: "text", text: "A race in the timer.", at },
                  ],
                  done: true,
                }
              : { done: true },
  });
  let podSession = "";
  const move = async () => {
    await page.goto("/work");
    await page.getByRole("button", { name: "On this machine" }).click({ timeout: 30_000 });
    await page.getByRole("button", { name: "Move Fix the flaky login test to a pod" }).click();
    return page.getByRole("dialog", { name: "Move to a pod" });
  };
  try {
    const dialog = await move();
    await expect(dialog.getByText(/uncommitted changes and 2 unpushed commits/)).toBeVisible();
    await expect(
      dialog.getByText(/kept in Optio's database, even after the pod is gone/),
    ).toBeVisible();
    await expect(dialog.getByText(/Claude Code sign-in, not the one on E2E laptop/)).toBeVisible();
    // The folder's repo isn't in this workspace: nothing is chosen for the person.
    const confirm = dialog.getByRole("button", { name: "Copy and move" });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel("Repo").selectOption(repo);
    await confirm.click();
    await page.waitForURL(/\/work\/[0-9a-f-]{36}/, { timeout: 30_000 });
    podSession = /\/work\/([0-9a-f-]{36})/.exec(page.url())![1];
    await expect(page.getByText("Moved from E2E laptop")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Why does login flake?")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("A race in the timer.")).toBeVisible();

    // Asking again leads to the one that is open.
    await expect((await move()).getByRole("link", { name: "Open it" })).toHaveAttribute(
      "href",
      `/work/${podSession}`,
    );
  } finally {
    if (podSession) await request.post(`${API}/api/sessions/${podSession}/end`);
    daemon.close();
  }
});
