import { test, expect } from "@playwright/test";
import { liveTerminal } from "./fake-daemon";
import type { SubagentBatch } from "@optio/shared";

test("opens a child from the session tree, keeps its parent visible, and restores the selected child", async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  const session = await liveTerminal(request, { title: "Subagent pane parent" });
  const entry = {
    seq: 1,
    kind: "text",
    role: "assistant",
    source: null,
    detail: null,
    toolName: null,
    toolUseId: null,
    isError: false,
    at: null,
  } as const;
  try {
    session.send({ type: "transcript", entries: [{ ...entry, text: "Parent conversation" }] });
    for (const [id, name] of [
      ["reader", "Read the palette"],
      ["checker", "Check the colors"],
    ]) {
      const batch: SubagentBatch = {
        agent: {
          id,
          name,
          parentId: null,
          runtime: "codex",
          status: "completed",
          startedAt: null,
          lastActivityAt: null,
          toolCalls: 0,
          entryCount: 1,
          usage: null,
        },
        entries: [{ ...entry, text: name + " result" }],
      };
      session.send({ type: "subagent", batch });
    }
    await page.goto(`/work/${session.id}`);
    await page.getByRole("radio", { name: "Chat", exact: true }).click();
    const rail = page
      .getByRole("button", { name: "Subagents 2", exact: true })
      .filter({ visible: true });
    // The rail disclosure and toolbar button both announce their count.
    await rail.first().click();
    await page.getByRole("button", { name: /Check the colors/ }).click();
    const pane = page.getByRole("complementary", { name: "Subagent details" });
    await expect(pane).toContainText("Check the colors result");
    await expect(page.getByText("Parent conversation", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await pane.getByLabel("Usage details", { exact: true }).click();
    await expect(pane.getByText("Uncached input")).toBeVisible();
    await page.reload();
    await expect(pane).toContainText("Check the colors result");
    await page.getByRole("button", { name: /Read the palette/ }).click();
    await expect(pane).toContainText("Read the palette result");
    await page.getByRole("separator", { name: "Resize subagent pane" }).focus();
    const initial = (await pane.boundingBox())!.width;
    await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => (await pane.boundingBox())!.width).toBeGreaterThan(initial);
    await page.keyboard.press("Escape");
    await expect(pane).toHaveCount(0);
    await expect(page).not.toHaveURL(/subagents=/);
  } finally {
    await session.done();
  }
});
