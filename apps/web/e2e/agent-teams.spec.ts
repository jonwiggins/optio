import { expect, test, type Locator, type Page } from "@playwright/test";
import type { AgentTeam, AgentTeamMember, TeamPlan } from "@optio/shared";
import { API } from "./stack-ports";

const SHOTS = process.env.OPTIO_TEAM_SHOTS;
const shot = async (page: Page, name: string, part: Page | Locator = page) => {
  if (!SHOTS) return;
  for (const theme of ["dark", "light"]) {
    await page.evaluate((t) => {
      document.documentElement.classList.remove("dark", "light");
      document.documentElement.classList.add(t);
    }, theme);
    await page.waitForTimeout(400);
    await part.screenshot({ path: `${SHOTS}/${name}-${theme}.png` });
  }
};

const plan: TeamPlan = {
  summary: "Move the billing export to streaming and check it",
  members: [
    {
      name: "Export research",
      role: "researcher",
      goal: "Find every caller of the billing export and what each one expects back.",
      acceptance: "A list of callers with file and line",
      runtime: "claude-code",
      lifetime: "finite",
      expiresInHours: 24,
      controllerAccess: "off",
      whereText: "github.com/e2e-org/e2e-repo",
      connectionNames: [],
    },
    {
      name: "Export verifier",
      role: "verifier",
      goal: "Compare the old and new exports on the sample accounts.",
      acceptance: "Both files are identical, or each difference is explained",
      runtime: "codex",
      lifetime: "persistent",
      expiresInHours: 6,
      controllerAccess: "read",
      whereText: "Optio pod",
      connectionNames: ["Warehouse"],
      podSecrets: ["WAREHOUSE_TOKEN"],
    },
  ],
  limits: { members: 10, active: 0, depth: 2, spendUsd: 25, spent: "$0.00" },
};

const root = { kind: "session" as const, id: "", name: "Billing export", href: "/work" };
const member = (over: Partial<AgentTeamMember>): AgentTeamMember => ({
  id: "m1",
  parentMemberId: null,
  startedBy: root,
  kind: "standalone",
  workId: "00000000-0000-4000-8000-000000000001",
  href: "/work",
  name: "Export engineer",
  role: "engineer",
  goal: "Write the export as a stream and keep the column order.",
  acceptance: "The export tests pass",
  runtime: "claude-code",
  onMachine: false,
  depth: 1,
  lifetime: "finite",
  status: "active",
  state: "running",
  blockedOn: null,
  result: null,
  spendUsd: "2.1400",
  unpricedUsage: 0,
  createdAt: new Date(Date.now() - 1_200_000).toISOString(),
  expiresAt: new Date(Date.now() + 20 * 3_600_000).toISOString(),
  endedAt: null,
  ...over,
});
const team = (): AgentTeam => ({
  id: "00000000-0000-4000-8000-0000000000aa",
  root,
  createdAt: new Date(Date.now() - 1_500_000).toISOString(),
  closedAt: null,
  limits: { teamMaxMembers: 10, teamMaxDepth: 2, teamMaxSpendUsd: 25, teamDefaultExpiryHours: 24 },
  activeMembers: 3,
  spendUsd: "3.9200",
  unpricedUsage: 2,
  pendingReports: 0,
  reportsHeld: null,
  canStop: true,
  members: [
    member({
      id: "m0",
      name: "Export research",
      role: "researcher",
      goal: "Find every caller of the billing export and what each one expects back.",
      status: "done",
      state: "completed",
      result: "Four callers. Only the invoice job depends on column order.",
      spendUsd: "0.6300",
      endedAt: new Date(Date.now() - 600_000).toISOString(),
    }),
    member({}),
    member({
      id: "m2",
      parentMemberId: "m1",
      depth: 2,
      name: "Column order check",
      role: "verifier",
      goal: "Compare column order across the three sample files.",
      spendUsd: null,
      unpricedUsage: 2,
      startedBy: { kind: "run", id: "x", name: "Export engineer", href: "/work" },
    }),
    member({
      id: "m3",
      name: "Export verifier",
      role: "verifier",
      kind: "persistent-agent",
      runtime: "codex",
      goal: "Compare the old and new exports on the sample accounts.",
      lifetime: "persistent",
      state: "waiting for a message",
      blockedOn: "Which sample accounts should I use?",
      spendUsd: "1.1500",
    }),
  ],
});

test("a plan is approved on one card, and the team can be seen and stopped", async ({ page }) => {
  const sent: any[] = [];
  const stops: string[] = [];
  let approved = false;
  await page.route("**/api/teams/**", (route) => {
    const url = route.request().url();
    if (route.request().method() === "POST") {
      stops.push(new URL(url).pathname);
      return route.fulfill({ json: { stopping: ["m1", "m2"] } });
    }
    return route.fulfill({ json: { teams: approved ? [team()] : [] } });
  });
  await page.routeWebSocket("**/ws/optio/chat*", (ws) => {
    const send = (frame: unknown) => ws.send(JSON.stringify(frame));
    send({ type: "status", status: "ready" });
    ws.onMessage((raw) => {
      const frame = JSON.parse(String(raw));
      sent.push(frame);
      if (frame.type === "message") {
        send({ type: "user_message", content: frame.content, origin: "person" });
        send({
          type: "action_proposal",
          actionId: "plan-1",
          description: `Start 2 agents: ${plan.summary}`,
          items: ["the same, for older clients"],
          work: [],
          plan,
        });
        send({ type: "status", status: "waiting_for_approval" });
      }
      if (frame.type === "approve") {
        approved = true;
        send({ type: "text", content: "I started a researcher and a verifier." });
        send({
          type: "action_result",
          success: true,
          origin: "team",
          summary: "Report from your agent team:\n\nFour callers.",
        });
        send({ type: "status", status: "ready" });
      }
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: /Optio Agent/ }).click();
  const panel = page.getByRole("dialog", { name: "Optio assistant" });
  await expect(panel.getByRole("button", { name: /^Team/ })).toHaveCount(0);
  await panel.getByRole("textbox", { name: "Message Optio" }).fill("Make the export stream");
  await panel.getByRole("button", { name: "Send message" }).click();
  await expect(panel.getByText("A list of callers with file and line")).toBeVisible();
  await expect(panel.getByText("Can read work in Optio")).toBeVisible();
  await expect(panel.getByText("WAREHOUSE_TOKEN")).toBeVisible();
  await expect(panel.getByText("the same, for older clients")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Approve", exact: true })).toHaveCount(1);
  await shot(page, "plan");
  await panel.getByRole("button", { name: "Approve", exact: true }).click();
  expect(sent.map((f) => f.type)).toEqual(["message", "approve"]);

  // What agents reported isn't drawn as something the person said.
  await expect(panel.getByRole("region", { name: "Team report" })).toContainText("Four callers.");

  await panel.getByRole("button", { name: /^Team/ }).click({ timeout: 30_000 });
  const dialog = page.getByRole("dialog", { name: "Agent team" });
  await expect(dialog.getByText("Which sample accounts should I use?")).toBeVisible();
  await expect(dialog.getByText("Price unknown")).toBeVisible();
  await shot(page, "team");
  await dialog.getByRole("button", { name: "Stop Export engineer" }).click();
  const confirm = page.getByRole("dialog", { name: "Stop Export engineer?" });
  await expect(confirm.getByRole("listitem")).toHaveText([
    "Export engineer (engineer)",
    "Column order check (verifier)",
  ]);
  await shot(page, "team-stop");
  expect(stops).toEqual([]);
  await confirm.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Agent team" })).toBeVisible();
  expect(stops).toEqual([`/api/teams/${team().id}/members/m1/stop`]);
});

test("a member's page shows its team without overflowing a phone; other work shows none", async ({
  page,
  request,
}) => {
  const { rows } = await (await request.get(`${API}/api/work`)).json();
  const agent = rows.find((r: any) => r.source === "persistent-agent");
  expect(agent.startedBy).toBeUndefined();
  await page.goto(`/agents/${agent.id}`);
  await expect(page.getByRole("heading", { name: agent.name })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Team/ })).toHaveCount(0);

  await page.route("**/api/teams/about/**", (route) => {
    const t = team();
    t.members[3].workId = agent.id;
    return route.fulfill({ json: { teams: [t] } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole("button", { name: /^Team/ }).click();
  const dialog = page.getByRole("dialog", { name: "Agent team" });
  await expect(dialog.getByText("Column order check")).toBeVisible();
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await shot(page, "team-narrow");
});

test("Work says who started a member", async ({ page }) => {
  await page.route("**/api/work", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const row = body.rows.find((r: any) => r.source === "persistent-agent");
    row.startedBy = { name: "Billing export", href: "/work", role: "verifier" };
    await route.fulfill({ response, json: body });
  });
  await page.goto("/work?view=agents");
  await expect(page.getByText(/verifier, started by/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Billing export" })).toBeVisible();
  await shot(page, "work-row");
});

test("a person's Job says an agent changed it, on its row and its page", async ({
  page,
  request,
}) => {
  const made = await request.post(`${API}/api/jobs`, {
    data: { name: "Nightly export check", promptTemplate: "Compare last night's export" },
  });
  expect(made.ok()).toBe(true);
  const { id } = (await made.json()).workflow;
  const startedBy = {
    name: "Export dispatcher",
    href: "/work",
    role: null,
    changedUntil: new Date(Date.now() + 5 * 3_600_000).toISOString(),
  };
  const changed = (row: { id: string }) => (row.id === id ? { ...row, startedBy } : row);
  await page.route("**/api/work", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({ response, json: { ...body, rows: body.rows.map(changed) } });
  });
  await page.route(`**/api/work/${id}`, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    return route.fulfill({ response, json: { ...body, row: changed(body.row) } });
  });

  await page.goto("/work?view=recurring");
  const said = "Changed by Export dispatcher, limited with its team until you save it";
  await expect(page.getByText(said)).toBeVisible();
  await shot(page, "changed-row");

  await page.goto(`/jobs/${id}`);
  const note = page.getByRole("note").filter({ hasText: said });
  await expect(note).toContainText("it goes back to how it was");
  await expect(note.getByRole("link", { name: "Review and save" })).toHaveAttribute(
    "href",
    `/work/${id}/edit`,
  );
  await shot(page, "changed-page");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(note).toBeVisible();
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(wide).toBeLessThanOrEqual(0);
  await shot(page, "changed-page-narrow");
});

test("an admin changes the team limits in Settings", async ({ page, request }) => {
  await page.goto("/settings#agents");
  const members = page.getByLabel("Agents working at once");
  await expect(members).toHaveValue("10");
  await members.fill("4");
  await members.blur();
  await shot(page, "settings", page.getByTestId("team-limits"));
  await page.getByRole("button", { name: "Save Settings" }).last().click();
  await expect(page.getByText("Optio agent settings saved")).toBeVisible();
  const { settings } = await (await request.get(`${API}/api/optio/settings`)).json();
  expect(settings).toMatchObject({ teamMaxMembers: 4, teamMaxDepth: 2, teamMaxSpendUsd: 25 });
  await request.put(`${API}/api/optio/settings`, { data: { teamMaxMembers: 10 } });
});
