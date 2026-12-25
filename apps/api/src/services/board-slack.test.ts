import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  connectSlack,
  disconnectSlack,
  grantSlack,
  readSlackSource,
  slackChannels,
  slackMessages,
  slackSources,
} from "./board-slack.js";
import { guardedFetch } from "../utils/outbound-url.js";
vi.mock("../utils/outbound-url.js", () => ({ guardedFetch: vi.fn() }));
const http = vi.mocked(guardedFetch);
const owner = { workspaceId: "w", userId: "a" };
const recipient = {
  owner,
  agentId: "agent",
  address: "signed",
  channels: [{ id: "board", group: "group", enrolled: true }],
};
const roster = [{ id: "agent", address: "signed", channelIds: ["board"] }];
const token = ["xoxb", "fixture", "fake-secret"].join("-");
const auth = { team: "Demo", bot_id: "BOT" };
const response = (data: object, scopes = "channels:read,channels:history") =>
  Response.json({ ok: true, ...data }, { headers: { "x-oauth-scopes": scopes } });
let id: string;
beforeEach(async () => {
  http.mockReset().mockResolvedValueOnce(response(auth));
  id = (await connectSlack(owner, token)).session;
});
afterEach(() => {
  disconnectSlack(owner, id);
  vi.useRealTimers();
});
async function share() {
  http.mockResolvedValueOnce(
    response({
      channels: [
        { name: "team", id: "C1" },
        { name: "dm", id: "D9", is_im: true },
        { name: "secure", id: "C2", is_private: true },
      ],
      response_metadata: { next_cursor: "page2" },
    }),
  );
  expect(await slackChannels(owner, id)).toEqual({
    channels: [{ id: "C1", name: "team", private: false }],
    next: "page2",
  });
  expect(slackSources(recipient)).toHaveLength(0);
  grantSlack(owner, id, "C1", "board", "group", ["agent"], roster);
  return slackSources(recipient)[0].source;
}
it("does not accept user tokens, write-scoped bot tokens or missing scope information", async () => {
  await expect(connectSlack(owner, "xoxp-invalid")).rejects.toThrow("bot token");
  for (const scopes of [
    "channels:history,channels:read,chat:write",
    "",
    "channels:read,channels:history,files:read",
  ]) {
    http.mockResolvedValueOnce(response(auth, scopes));
    await expect(connectSlack(owner, token)).rejects.toThrow("read-only");
  }
});
it("only reads enumerated channel messages and never exposes credentials or authorizes Slack writes", async () => {
  const source = await share();
  http.mockResolvedValueOnce(
    response({ messages: [{ text: "hello", user: "U0", ts: "123.123456", files: ["private"] }] }),
  );
  const page = await readSlackSource(recipient, source);
  expect(page.messages).toEqual([{ text: "hello", user: "U0", ts: "123.123456", replies: 0 }]);
  http.mockResolvedValueOnce(response({ messages: [] }));
  await readSlackSource(recipient, source, "123.123456", "next");
  const urls = http.mock.calls.map(([input]) => new URL(input.toString()));
  expect(urls.map((u) => u.pathname)).toEqual([
    "/api/auth.test",
    "/api/users.conversations",
    "/api/conversations.history",
    "/api/conversations.replies",
  ]);
  expect(urls.every((u) => u.origin === "https://slack.com" && !u.href.includes(token))).toBe(true);
  expect(http.mock.calls.every(([, opts]) => opts?.redirect === "error")).toBe(true);
  expect(JSON.stringify([page, slackSources(recipient)])).not.toContain(token);
  await expect(slackMessages(owner, id, "C2")).rejects.toThrow("unavailable");
  await expect(slackMessages(owner, id, "D9")).rejects.toThrow("unavailable");
});
it("isolates grants by owner, group, agent, signing address and enrolled channel", async () => {
  const source = await share();
  for (const other of [
    { agentId: "other" },
    { owner: { ...owner, workspaceId: "other" } },
    { address: "other" },
    { channels: [] },
    { channels: [{ id: "board", group: "other", enrolled: true }] },
    { channels: [{ id: "board", group: "group", enrolled: false }] },
  ]) {
    await expect(readSlackSource({ ...recipient, ...other }, source)).rejects.toThrow(
      "unavailable",
    );
  }
  await expect(slackChannels({ ...owner, userId: "other" }, id)).rejects.toThrow("expired");
  expect(() => grantSlack(owner, id, "C1", "board", "group", ["other"], roster)).toThrow(
    "unavailable",
  );
  disconnectSlack({ ...owner, userId: "other" }, id);
  expect(slackSources(recipient)).toHaveLength(1);
  grantSlack(owner, id, "C1", "board", "group", [], []);
  expect(slackSources(recipient)).toHaveLength(0);
});
it("rejects results arriving after revocation, then expires the connection", async () => {
  const source = await share();
  http.mockImplementationOnce(async () => {
    grantSlack(owner, id, "C1", "board", "group", [], []);
    return response({ messages: [] });
  });
  await expect(readSlackSource(recipient, source)).rejects.toThrow("unavailable");
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 9 * 3600000);
  await expect(slackChannels(owner, id)).rejects.toThrow("expired");
});
it("redacts upstream failures, handles throttling, and disconnects", async () => {
  http.mockRejectedValueOnce(new Error(token));
  await expect(slackChannels(owner, id)).rejects.toThrow("Unable to read Slack");
  http.mockResolvedValueOnce(new Response("", { status: 429 }));
  await expect(slackChannels(owner, id)).rejects.toMatchObject({ status: 429 });
  disconnectSlack(owner, id);
  await expect(slackChannels(owner, id)).rejects.toThrow("expired");
});
