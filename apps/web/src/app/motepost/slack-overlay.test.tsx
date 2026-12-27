import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SlackOverlay } from "./slack-overlay";
import { secureSlackOrigin, slackQuote } from "./slack-client";
import { wakePreview, mentionTargets } from "./mentions";

const request = vi.hoisted(() => vi.fn());
const publish = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ request, api: { publishMotePost: publish } }));
const board = {
  id: "optio",
  board: "team",
  channel: "general",
  group: "g",
  canPost: true,
  personalPost: true,
};
const agent = {
  id: "A",
  handle: "finch",
  address: "address",
  channelIds: ["optio"],
  name: "Finch",
  here: true,
};
const directory = {
  channels: [board],
  reader: { address: "reader", groups: ["g"] },
  rosters: [],
  sessions: [],
  agents: [
    agent,
    { ...agent, id: "B", handle: "hidden", name: "Outside", channelIds: ["another"] },
  ],
};
const channel = { id: "C1", name: "launch", private: false };
const message = {
  ts: "1760010000.012344",
  text: "Check @everyone\r\n```\r@here\u2028@finch\u2029```",
  user: "U1",
  replies: 1,
};
const reply = { ts: "1760010010.000121", text: "Only this reply", user: "U2", replies: 0 };
const token = "xoxb-fake-test-only";
const session = "test-session";
const onShared = vi.fn();
const base = "/api/work/motepost/slack/";
beforeEach(() => {
  HTMLDialogElement.prototype.showModal ??= function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.removeAttribute("open");
  };
  request.mockImplementation(async (path: string) => {
    switch (path.slice(base.length)) {
      case "connect":
        return { workspace: "Sample", session, expiresAt: Date.now() + 60000 };
      case "channels":
        return { channels: [channel] };
      case "history":
        return { messages: [message, { ...reply, text: "Do not share this" }] };
      case "replies":
        return { messages: [message, reply] };
      case "grants":
      case "disconnect":
        return { ok: true };
      default:
        throw Error("Unexpected request");
    }
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});
function open() {
  render(<SlackOverlay board={board} directory={directory} onShared={onShared} />);
  fireEvent.click(screen.getByRole("button", { name: "Slack" }));
  const field = screen.getByLabelText("Bot token");
  fireEvent.change(field, { target: { value: token } });
  fireEvent.click(screen.getByRole("button", { name: "Connect Slack" }));
  expect(field).toHaveValue("");
}
async function browse() {
  open();
  fireEvent.click(await screen.findByRole("button", { name: "launch" }));
  await screen.findByText("Do not share this");
}
function expectRead(index: number, path: string, body: object) {
  expect(request).toHaveBeenNthCalledWith(
    index,
    base + path,
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify(body),
      redirect: "error",
      cache: "no-store",
    }),
  );
}

it("uses memory-only credentials and copies only a neutralized quote after an explicit Optio post", async () => {
  publish.mockResolvedValue({ id: "ok" });
  await browse();
  expectRead(1, "connect", { token });
  expectRead(2, "channels", { session });
  expectRead(3, "history", { session, channel: "C1" });
  expect(JSON.stringify(request.mock.calls.slice(1))).not.toContain(token);
  expect(JSON.stringify(sessionStorage)).not.toContain(session);
  expect(JSON.stringify(localStorage)).not.toContain(session);
  fireEvent.click(screen.getAllByText("Discuss in Optio")[0]);
  const quote = screen.getByLabelText("Quote preview").textContent;
  expect(quote).toBe(
    "> Slack · #launch · U1 · 1760010000.012344\n> Check ＠everyone\n> ｀｀｀\n> ＠here\n> ＠finch\n> ｀｀｀",
  );
  expect(screen.getByText(/Everyone in this board’s group/)).toBeTruthy();
  expect(screen.queryByLabelText("Agent wake preview")).toBeNull();
  const input = screen.getByLabelText("Note for the board");
  expect(input).toHaveValue("");
  expect(input).toHaveAttribute("maxlength", String(16000 - quote!.length - 2));
  fireEvent.change(input, { target: { value: "Please check @fi" } });
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input).toHaveValue("Please check @finch ");
  expect(screen.getByLabelText("Agent wake preview")).toHaveTextContent("Wakes 1 agent · @finch");
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  expect(publish).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Post to board"));
  await waitFor(() => expect(onShared).toHaveBeenCalledTimes(1));
  expect(publish).toHaveBeenCalledWith({
    channelId: "optio",
    address: "reader",
    group: "g",
    text: quote + "\n\nPlease check @finch",
  });
  expect(request).toHaveBeenCalledTimes(3);
});

it("reads a Slack thread on demand and supports opting out without sharing", async () => {
  await browse();
  fireEvent.click(screen.getByText("1 reply"));
  const row = (await screen.findByText("Only this reply")).closest("article")!;
  expectRead(4, "replies", { session, channel: "C1", ts: message.ts });
  fireEvent.click(within(row).getByText("Discuss in Optio"));
  expect(screen.getByLabelText("Quote preview")).toHaveTextContent("Only this reply");
  expect(screen.getByLabelText("Quote preview")).not.toHaveTextContent("Check");
  fireEvent.click(screen.getByText("Back to Slack thread"));
  fireEvent.click(screen.getByText("Disconnect"));
  await screen.findByLabelText("Bot token");
  expectRead(5, "disconnect", { session });
  expect(publish).not.toHaveBeenCalled();
});

it("allows only explicitly selected board agents to read, supports revocation and releases access on pagehide", async () => {
  await browse();
  fireEvent.click(screen.getByText("Agent access"));
  const input = screen.getByRole("checkbox", { name: /Finch/ });
  expect(input).not.toBeChecked();
  expect(screen.queryByText("@hidden")).toBeNull();
  expect(screen.getByText(/Anyone who can direct/)).toBeTruthy();
  fireEvent.click(input);
  expect(request).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByText("Allow 1 to read"));
  fireEvent.click(await screen.findByRole("button", { name: /Agent access · 1/ }));
  expectRead(4, "grants", { session, channel: "C1", channelId: "optio", agentIds: ["A"] });
  fireEvent.click(screen.getByText("Revoke all"));
  await screen.findByText("Agent access");
  expectRead(5, "grants", { session, channel: "C1", channelId: "optio", agentIds: [] });
  expect(publish).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("Close dialog"));
  expect(request).toHaveBeenCalledTimes(5);
  act(() => window.dispatchEvent(new Event("pagehide")));
  expect(request).toHaveBeenLastCalledWith(
    base + "disconnect",
    expect.objectContaining({ keepalive: true, body: JSON.stringify({ session }) }),
  );
});

it("clears expired connections and does not echo server credentials", async () => {
  await browse();
  request.mockRejectedValueOnce({ status: 403, message: token });
  fireEvent.click(screen.getByLabelText("Refresh Slack messages"));
  await screen.findByLabelText("Bot token");
  expect(screen.getByRole("alert")).toHaveTextContent("connection ended");
  expect(screen.queryByText("Do not share this")).toBeNull();
  expect(document.body.textContent).not.toContain(token);
  expectRead(5, "disconnect", { session });
});

it("forbids nonlocal plaintext token entry and neutralizes malicious metadata", () => {
  expect(secureSlackOrigin({ protocol: "http:", hostname: "localhost.example" })).toBe(false);
  expect(secureSlackOrigin({ protocol: "http:", hostname: "[::1]" })).toBe(true);
  expect(secureSlackOrigin({ protocol: "https:", hostname: "example.test" })).toBe(true);
  const quote = slackQuote(
    { ...channel, name: "\n@everyone" },
    { ...message, user: "\u0085@here", ts: "```\n@finch" },
  );
  expect(quote).not.toMatch(/[@`]/);
  expect(quote.split("\n").every((line) => line.startsWith("> "))).toBe(true);
  expect(wakePreview(quote, mentionTargets(directory, board.id)).agents).toHaveLength(0);
});

it("blocks an overlong quote after prefixing every line", async () => {
  open();
  const launch = await screen.findByRole("button", { name: "launch" });
  request.mockResolvedValueOnce({ messages: [{ ...message, text: "x\n".repeat(5000) }] });
  fireEvent.click(launch);
  fireEvent.click(await screen.findByText("Discuss in Optio"));
  expect(screen.getByRole("alert")).toHaveTextContent("16,000 character post limit");
  expect(screen.queryByText("Post to board")).toBeNull();
  expect(publish).not.toHaveBeenCalled();
});

it("clears private content on expiry even without a subsequent request", async () => {
  vi.useFakeTimers();
  open();
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "launch" }));
  });
  expect(screen.getByText("Do not share this")).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(screen.queryByText("Do not share this")).toBeNull();
  expect(screen.getByLabelText("Bot token")).toHaveValue("");
  expectRead(4, "disconnect", { session });
});

it("releases a session that finished connecting after the page closed", async () => {
  let resolve!: (connection: object) => void;
  request.mockReturnValueOnce(
    new Promise((accept) => {
      resolve = accept;
    }),
  );
  open();
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
  await act(async () => {
    resolve({ workspace: "Test", session, expiresAt: Date.now() + 60000 });
  });
  expectRead(2, "disconnect", { session });
  expect(request).toHaveBeenCalledTimes(2);
});

it("suggests the Optio Agent by its handle only where it is enrolled, never for @everyone", () => {
  const optioAgent = {
    address: "mp1_" + "o".repeat(86),
    handle: "optio",
    state: "enrolled" as const,
    channels: [{ id: board.id, board: "lab", channel: "team", canPost: true, enrolled: true }],
  };
  const names = (text: string, dir: typeof directory) =>
    wakePreview(text, mentionTargets(dir, board.id)).agents.map((a) => a.handle);
  const on = { ...directory, optioAgent } as typeof directory;
  expect(names("@optio please look", on)).toEqual(["optio"]);
  expect(names("@everyone please look", on)).not.toContain("optio");
  const off = {
    ...directory,
    optioAgent: { ...optioAgent, channels: [{ ...optioAgent.channels[0], enrolled: false }] },
  } as typeof directory;
  expect(names("@optio please look", off)).toEqual([]);
});
