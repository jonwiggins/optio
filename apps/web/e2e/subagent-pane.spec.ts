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
  const transcript = (reply: string) => [
    { ...entry, text: "Reading the palette." },
    {
      ...entry,
      seq: 2,
      kind: "tool_use" as const,
      toolName: "Shell",
      toolUseId: "read",
      text: "cat palette.txt",
      detail: "palette.txt",
    },
    {
      ...entry,
      seq: 3,
      kind: "tool_result" as const,
      role: "tool" as const,
      toolUseId: "read",
      text: "Indigo",
    },
    { ...entry, seq: 4, text: reply },
  ];
  try {
    session.send({ type: "transcript", entries: transcript("Parent conversation") });
    for (const [id, name] of [
      ["reader", "Read the palette"],
      ["checker", "Check the colors"],
    ]) {
      const batch: SubagentBatch = {
        agent: {
          id,
          name,
          parentId: id === "checker" ? "reader" : null,
          runtime: "codex",
          status: "completed",
          startedAt: null,
          lastActivityAt: null,
          toolCalls: 1,
          entryCount: 4,
          usage: null,
        },
        entries: transcript(name + " result"),
      };
      session.send({ type: "subagent", batch });
    }
    await page.goto(`/work/${session.id}`);
    await page.getByRole("radio", { name: "Chat", exact: true }).click();
    const rail = page
      .getByRole("button", { name: "Subagents 2", exact: true })
      .filter({ visible: true });
    // The rail disclosure and toolbar button both announce their count.
    const disclosure = rail.first();
    const parent = page
      .locator(`[data-terminal-id="${session.id}"]`)
      .filter({ visible: true })
      .first();
    const row = (await parent.boundingBox())!;
    const toggle = (await disclosure.boundingBox())!;
    expect(toggle.y).toBeGreaterThanOrEqual(row.y);
    expect(toggle.y + toggle.height).toBeLessThanOrEqual(row.y + row.height);
    await disclosure.press("Enter");
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    await disclosure.press("Space");
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await disclosure.click();
    await page.getByRole("button", { name: /Check the colors/ }).click();
    const pane = page.getByRole("complementary", { name: "Subagent details" });
    await expect(pane).toContainText("Check the colors result");
    await expect(page.getByText("Parent conversation", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    for (const view of [page.getByRole("main"), pane]) {
      const steps = view.locator('[data-role="steps"]');
      await steps.getByRole("button", { name: "1 tool call · 1 message" }).click();
      const message = steps.locator('[data-role="assistant"]');
      await expect(message).toContainText("Reading the palette.");
      await expect(message.locator("svg")).toHaveCount(0);
      expect((await message.boundingBox())!.x).toBeGreaterThan((await steps.boundingBox())!.x);
      await steps.getByRole("button", { name: /Shell/ }).click();
      await expect(steps.getByText("Indigo", { exact: true })).toBeVisible();
    }
    await expect(pane.locator('[data-role="assistant"] > span svg path')).toHaveCount(1);
    await pane.getByLabel("Usage details", { exact: true }).click();
    await expect(pane.getByText("Uncached input")).toBeVisible();
    await page.reload();
    await page.getByRole("radio", { name: "Chat", exact: true }).click();
    await expect(pane).toContainText("Check the colors result");
    await page.getByRole("button", { name: /Read the palette/ }).click();
    await expect(pane).toContainText("Read the palette result");
    const picker = pane.getByRole("combobox", { name: "Subagent session" });
    await picker.click();
    const checker = pane.getByRole("option", { name: /Check the colors/ });
    await expect(checker).toContainText("From Read the palette");
    await expect(checker).toContainText("1 tool call");
    await expect(pane.getByRole("option", { selected: true })).toContainText("Read the palette");
    await picker.press("Escape");
    await expect(pane.getByRole("listbox")).toHaveCount(0);
    await expect(picker).toBeFocused();
    await picker.press("Enter");
    await picker.press("ArrowUp");
    await expect(page).toHaveURL(/subagents=reader/);
    await picker.press("Enter");
    await expect(pane).toContainText("Check the colors result");
    await expect(page).toHaveURL(/subagents=checker/);
    await expect(page).toHaveURL(new RegExp(`childOf=${session.id}`));
    await expect(page.getByText("Parent conversation", { exact: true })).toBeVisible();
    await page.getByRole("separator", { name: "Resize subagent pane" }).focus();
    const initial = (await pane.boundingBox())!.width;
    await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => (await pane.boundingBox())!.width).toBeGreaterThan(initial);
    await page.keyboard.press("Escape");
    await expect(pane).toHaveCount(0);
    await expect(page).not.toHaveURL(/subagents=/);
    await page.getByRole("main").getByRole("button", { name: "Subagents 2" }).click();
    await page.setViewportSize({ width: 390, height: 744 });
    await picker.click();
    await pane.getByRole("option", { name: /Read the palette/, selected: false }).click();
    await expect(pane).toContainText("Read the palette result");
    await picker.click();
    await pane.getByRole("option", { name: "Main session" }).click();
    await expect(pane).toHaveCount(0);
    await expect(page).not.toHaveURL(/subagents=|childOf=/);
  } finally {
    await session.done();
  }
});
