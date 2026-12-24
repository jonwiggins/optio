import { expect, test, type APIRequestContext, type WebSocketRoute } from "@playwright/test";
import { API } from "./stack-ports";

const prompt = "Check whether the new webhook retries once on timeout.";
async function create(request: APIRequestContext) {
  const response = await request.post(`${API}/api/work`, {
    data: {
      name: "Investigate webhook retries",
      when: { type: "manual" },
      where: { runTarget: "cluster", repoUrl: "https://github.com/e2e-org/e2e-repo" },
      who: { runtime: "codex" },
      what: { prompt },
      then: "waits-for-me",
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).id as string;
}

test("Codex waits for an explicit start and reports missing credentials across refresh", async ({
  page,
  request,
}) => {
  const id = await create(request);
  try {
    const starts: string[] = [];
    page.on("websocket", (ws) => {
      if (ws.url().endsWith(`/sessions/${id}/chat`))
        ws.on("framesent", ({ payload }) => starts.push(String(payload)));
    });
    await page.goto(`/work/${id}`);
    await expect(page.getByText("Waiting for input", { exact: true })).toBeVisible();
    await expect(page.getByText(prompt, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open terminal here" })).toBeEnabled();
    await page.reload();
    const start = page.getByRole("button", { name: "Start", exact: true });
    await expect(start).toBeEnabled();
    expect(starts).toEqual([]);
    await start.click();
    await expect(page.getByText("Missing credentials", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Configure credentials" })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Missing credentials", { exact: true })).toBeVisible();
    await expect(start).toHaveCount(0);
    expect(starts).toHaveLength(1);
  } finally {
    await request.post(`${API}/api/sessions/${id}/end`);
  }
});

test("agent output stays distinct from reconnectable checkout shells during a turn", async ({
  page,
  request,
}, info) => {
  const id = await create(request);
  try {
    const messages: string[] = [];
    const shells: WebSocketRoute[] = [];
    let chat!: WebSocketRoute;
    const send = (frame: Record<string, unknown>) => chat.send(JSON.stringify(frame));
    await page.routeWebSocket(`**/ws/sessions/${id}/chat*`, (ws) => {
      chat = ws;
      send({
        type: "status",
        status: messages.length ? "thinking" : "ready",
        runtime: "codex",
        savedPrompt: messages.length ? undefined : prompt,
      });
      ws.onMessage((raw) => {
        messages.push(String(raw));
        send({ type: "user_message", requestId: id, content: prompt });
        send({ type: "status", status: "thinking", provisioning: true });
      });
    });
    await page.routeWebSocket(`**/ws/sessions/${id}/terminal*`, (ws) => {
      shells.push(ws);
    });
    const attach = (ws: WebSocketRoute) => {
      ws.send(JSON.stringify({ type: "terminal_ready" }));
      ws.send(
        Buffer.from("$ pwd\r\n/workspace/repo\r\n$ git status --short\r\n M src/webhook.ts\r\n$ "),
      );
    };
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/work/${id}`);
    const open = page.getByRole("button", { name: "Open terminal here" });
    const draft = page.getByLabel("Message the agent");
    await draft.fill("Check the timeout boundary too.");
    await open.click();
    const shell = page.locator('[data-session-pane="pod-1"]');
    await expect(shell.getByText("Provisioning checkout…")).toBeVisible();
    await expect(draft).toHaveValue("Check the timeout boundary too.");
    expect(messages).toEqual([]);
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(
      page.getByRole("region", { name: "Chat", exact: true }).getByText("Provisioning checkout…"),
    ).toBeVisible();
    attach(shells.at(-1)!);
    await expect(shell.getByText("Provisioning checkout…")).toHaveCount(0);
    send({ type: "status", status: "thinking", provisioning: false });
    for (let i = 0; i < 6; i++) {
      send({
        type: "chat_event",
        event: { timestamp: new Date().toISOString(), type: "tool_use", content: "Running a tool" },
      });
      send({
        type: "chat_event",
        event: {
          timestamp: new Date().toISOString(),
          type: "tool_result",
          content: "Tool returned a result",
        },
      });
    }
    send({
      type: "chat_event",
      event: {
        timestamp: new Date().toISOString(),
        type: "text",
        content: "The retry handler already covers HTTP 503. I’m checking the timeout path now.",
      },
    });
    await expect(page.getByText("Agent working", { exact: true })).toBeVisible();
    await expect(page.getByText(/retry handler already covers/)).toBeVisible();
    const transcript = page.getByTestId("local-transcript");
    await expect(transcript.locator('[data-role="steps"]')).toContainText("6 tool calls");
    await expect(transcript.locator('[data-role="tool"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Expand all steps" }).click();
    await expect(transcript.locator('[data-role="tool"]')).toHaveCount(6);
    await page.getByRole("button", { name: "Collapse all steps" }).click();
    await expect(shell.locator(".xterm-rows")).toContainText("/workspace/repo");
    await page.screenshot({ path: info.outputPath("repo-session.png") });
    const initial = shells.length;
    await shells.at(-1)!.close();
    await expect.poll(() => shells.length).toBeGreaterThan(initial);
    attach(shells.at(-1)!);
    await expect(shell.getByText("Provisioning checkout…")).toHaveCount(0);
    await open.click();
    await expect(
      page.locator('[data-session-pane="pod-2"]').getByText("Provisioning checkout…"),
    ).toBeVisible();
    const failed = shells.at(-1)!;
    failed.send(JSON.stringify({ error: "Could not prepare the checkout." }));
    await failed.close();
    await page.getByRole("button", { name: "Retry terminal" }).click();
    await expect(
      page.locator('[data-session-pane="pod-2"]').getByText("Provisioning checkout…"),
    ).toBeVisible();
    attach(shells.at(-1)!);
    await page.goto("/work");
    await page.goto(`/work/${id}`);
    await expect(page.locator("[data-session-pane]")).toHaveCount(2);
    await expect(page.getByText("Agent working", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.locator("[data-session-pane]")).toHaveCount(2);
    await expect(page.getByText("Agent working", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);
    expect(messages.map((raw) => JSON.parse(raw).type)).toEqual(["start"]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Chat", exact: true }).click();
    await expect(draft).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  } finally {
    await request.post(`${API}/api/sessions/${id}/end`);
  }
});

test("a viewer cannot restore a terminal from an agent session URL", async ({ page, request }) => {
  const id = await create(request);
  try {
    const viewer = "11111111-1111-4111-8111-111111111111";
    await page.route("**/api/auth/me", (route) =>
      route.fulfill({
        json: {
          authDisabled: false,
          user: { id: viewer, displayName: "Read only", workspaceRole: "viewer" },
        },
      }),
    );
    await page.route(`**/api/sessions/${id}`, async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      await route.fulfill({
        json: { ...body, agentTerminal: true, session: { ...body.session, userId: viewer } },
      });
    });
    const sockets: string[] = [];
    page.on("websocket", (ws) => {
      if (ws.url().includes(`/sessions/${id}/`)) sockets.push(ws.url());
    });
    await page.goto(`/work/${id}?terminals=1`);
    await expect(page.getByText("No saved chat history.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Open terminal here" })).toHaveCount(0);
    await expect(page.getByRole("radio", { name: "Terminal" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "End Session" })).toHaveCount(0);
    await expect(page.getByLabel("Message the agent")).toHaveCount(0);
    await expect(page.locator("[data-session-pane]")).toHaveCount(0);
    expect(sockets).toEqual([]);
  } finally {
    await request.post(`${API}/api/sessions/${id}/end`);
  }
});

for (const stop of ["budget", "cancel"] as const) {
  test(`a saved prompt is recoverable after ${stop} without automatic dispatch`, async ({
    page,
    request,
  }) => {
    const id = await create(request);
    const messages: string[] = [];
    let stopped = false;
    try {
      await page.routeWebSocket(`**/ws/sessions/${id}/chat*`, (ws) => {
        const send = (frame: Record<string, unknown>) => ws.send(JSON.stringify(frame));
        const status = () =>
          send({
            type: "status",
            status: "ready",
            runtime: "codex",
            savedPrompt: stopped ? undefined : prompt,
            recoverStart: stopped,
            blocked: stopped && stop === "budget" ? "error" : undefined,
          });
        status();
        send({ type: "queue", messages: [] });
        ws.onMessage((raw) => {
          const { type } = JSON.parse(String(raw));
          messages.push(type);
          if (type === "start") {
            send({ type: "queue", messages: [{ requestId: id, content: prompt }] });
            if (stop === "budget") {
              stopped = true;
              send({ type: "queue", messages: [] });
              status();
            }
          } else if (type === "cancel_queued") {
            stopped = true;
            send({ type: "queue", messages: [], cancelledStart: true });
          }
        });
      });
      await page.goto(`/work/${id}`);
      const start = page.getByRole("button", { name: "Start", exact: true });
      await start.click();
      if (stop === "cancel")
        await page.getByRole("button", { name: /Remove queued message/ }).click();
      const recover = page.getByRole("button", { name: "Copy saved prompt to draft" });
      await expect(recover).toBeVisible();
      await expect(page.getByText("Starting agent…")).toHaveCount(0);
      await expect(start).toHaveCount(0);
      await page.reload();
      await recover.click();
      await expect(page.getByLabel("Message the agent")).toHaveValue(prompt);
      await expect(start).toHaveCount(0);
      expect(messages).toEqual(stop === "budget" ? ["start"] : ["start", "cancel_queued"]);
    } finally {
      await request.post(`${API}/api/sessions/${id}/end`);
    }
  });
}

test("the agent terminal follows the active turn while Chat keeps its draft and controls", async ({
  page,
  request,
}) => {
  const id = await create(request);
  const first = "11111111-1111-4111-8111-111111111111";
  const second = "22222222-2222-4222-8222-222222222222";
  try {
    const messages: string[] = [];
    const sockets: WebSocketRoute[] = [];
    const inputs: string[][] = [];
    const chats: WebSocketRoute[] = [];
    const send = (frame: Record<string, unknown>) => chats.at(-1)!.send(JSON.stringify(frame));
    const state = (turnId: string, state: string) =>
      send({ type: "agent_terminal", turnId, state });
    await page.route(`**/api/sessions/${id}`, async (route) => {
      const body = await (await route.fetch()).json();
      await route.fulfill({ json: { ...body, agentTerminal: true } });
    });
    await page.routeWebSocket(`**/ws/sessions/${id}/chat*`, (ws) => {
      chats.push(ws);
      send({ type: "status", status: "ready", savedPrompt: prompt, runtime: "codex" });
      ws.onMessage((raw) => messages.push(JSON.parse(String(raw)).type));
    });
    await page.routeWebSocket(`**/ws/sessions/${id}/terminal*`, (ws) => {
      sockets.push(ws);
      const input: string[] = [];
      inputs.push(input);
      ws.onMessage((raw) => {
        if (!String(raw).includes('"resize"')) input.push(String(raw));
      });
    });
    await page.goto(`/work/${id}`);
    const terminal = page.getByRole("radio", { name: "Terminal" });
    const chat = page.getByRole("radio", { name: "Chat" });
    const draft = page.getByLabel("Message the agent");
    const screen = page.getByRole("region", { name: "Agent terminal" });
    await expect(chat).toBeChecked();
    await draft.fill("Remember this draft");
    await terminal.click();
    await expect(page.getByText(/Start the saved prompt/)).toBeVisible();
    expect(sockets).toHaveLength(0);
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect.poll(() => messages).toEqual(["start"]);
    send({ type: "status", status: "thinking", runtime: "codex" });
    state(first, "starting");
    await expect(page.getByText("Starting the agent…")).toBeVisible();
    expect(sockets).toHaveLength(0);
    state(first, "working");
    await expect.poll(() => sockets.length).toBe(1);
    expect(new URL(sockets[0]!.url()).search).toBe(`?terminal=agent&turnId=${first}`);
    await expect(screen.getByText(/Attaching/)).toBeVisible();
    await screen.locator("textarea").focus();
    await page.keyboard.type("x");
    expect(inputs[0]).toEqual([]);
    sockets[0]!.send(JSON.stringify({ type: "terminal_ready" }));
    sockets[0]!.send(Buffer.from("Codex interactive terminal\r\n"));
    await expect(screen.locator(".xterm-rows")).toContainText("Codex interactive terminal");
    await screen.locator("textarea").focus();
    await page.keyboard.type("y");
    await expect.poll(() => inputs[0]).toEqual(["y"]);
    await chat.click();
    await expect(screen).toHaveCount(0);
    await expect(draft).toHaveValue("Remember this draft");
    await expect(page.getByText("Live agent terminal")).toBeVisible();
    state(first, "stalled");
    await expect(page.getByText("No recent activity")).toBeVisible();
    state(first, "needs_input");
    await expect(page.getByText("The agent needs input")).toBeVisible();
    await page.getByRole("button", { name: "Open terminal", exact: true }).click();
    await expect.poll(() => sockets.length).toBe(2);
    state(second, "working");
    await expect.poll(() => sockets.length).toBe(3);
    expect(new URL(sockets[2]!.url()).search).toBe(`?terminal=agent&turnId=${second}`);
    sockets[2]!.send(JSON.stringify({ type: "terminal_ready" }));
    sockets[2]!.send(Buffer.from("Second turn\r\n"));
    state(first, "ended");
    await expect(screen.locator(".xterm-rows")).toContainText("Second turn");
    expect(inputs[2]).toEqual([]);
    await page.getByRole("button", { name: "Interrupt", exact: true }).click();
    await expect.poll(() => messages).toEqual(["start", "interrupt"]);
    await sockets[2]!.close({ code: 4403 });
    await expect(screen.getByText("Session access ended")).toBeVisible();
    await expect(screen.locator(".xterm-rows")).not.toContainText("Second turn");
    state(second, "ended");
    send({ type: "status", status: "idle", runtime: "codex" });
    await expect(screen).toHaveCount(0);
    await expect(draft).toHaveValue("Remember this draft");
    expect(chats).toHaveLength(1);
    expect(sockets).toHaveLength(3);
  } finally {
    await request.post(`${API}/api/sessions/${id}/end`);
  }
});
