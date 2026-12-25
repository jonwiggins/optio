import { randomBytes } from "node:crypto";
import { z } from "zod";
import { guardedFetch } from "../utils/outbound-url.js";
import { readLimitedResponseText } from "../utils/http-response.js";

type Owner = { workspaceId: string | null; userId: string | null };
type Channel = { id: string; name: string; private: boolean };
type Grant = { id: string; boardChannel: string; group: string; agents: Map<string, string> };
type Session = {
  owner: Owner;
  token: string;
  workspace: string;
  expiresAt: number;
  privateChannels: boolean;
  channels: Map<string, Channel>;
  grants: Map<string, Grant>;
};
type Method =
  "auth.test" | "users.conversations" | "conversations.history" | "conversations.replies";
const scopes = new Set(["channels:history", "channels:read", "groups:history", "groups:read"]);
const sessions = new Map<string, Session>();
const ttl = 8 * 60 * 60 * 1000;
const fresh = () => randomBytes(32).toString("hex");
const owns = (s: Session, owner: Owner) =>
  s.owner.workspaceId === owner.workspaceId && s.owner.userId === owner.userId;
export class SlackReadError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
const expired = () => new SlackReadError(403, "Slack connection expired. Reconnect to continue.");
const denied = () => new SlackReadError(403, "Slack channel is unavailable for this connection.");
function active(owner: Owner, id: string) {
  const s = sessions.get(id);
  if (!s || !owns(s, owner) || Date.now() >= s.expiresAt) throw expired();
  return s;
}
function disconnected(id: string, s: Session) {
  if (sessions.get(id) === s) {
    sessions.delete(id);
    s.grants.clear();
    s.channels.clear();
    s.token = "";
  }
}
export function disconnectSlack(owner: Owner, id: string) {
  const s = sessions.get(id);
  if (s && owns(s, owner)) disconnected(id, s);
  return { ok: true };
}
function expireConnections() {
  for (const [key, s] of sessions) if (Date.now() >= s.expiresAt) disconnected(key, s);
}
setInterval(expireConnections, 60000).unref();

// No general Slack client and no caller-provided method or URL. Credentials
// never enter a worker prompt, a provider config, Redis, a URL, or an error.
async function read(token: string, method: Method, query: Record<string, string> = {}) {
  const url = new URL("https://slack.com/api/" + method);
  url.search = new URLSearchParams(query).toString();
  try {
    const response = await guardedFetch(url, {
      method: method === "auth.test" ? "POST" : "GET",
      redirect: "error",
      maxRedirects: 0,
      timeoutMs: 10000,
      headers: { Authorization: "Bearer " + token },
    });
    if (response.status === 429)
      throw new SlackReadError(429, "Slack rate limit reached. Wait before refreshing.");
    if (!response.ok) throw new SlackReadError(502, "Slack could not complete this request.");
    const data = JSON.parse((await readLimitedResponseText(response, 1_000_000)) ?? "") as Record<
      string,
      unknown
    >;
    if (data.ok !== true) {
      if (data.error === "missing_scope")
        throw new SlackReadError(
          400,
          "Grant channels:read and channels:history to your Slack bot.",
        );
      if (
        ["channel_not_found", "not_in_channel", "thread_not_found", "no_permission"].includes(
          String(data.error),
        )
      )
        throw denied();
      throw new SlackReadError(
        400,
        "Slack refused this request. Check your bot token and channel membership.",
      );
    }
    const grants = (response.headers.get("x-oauth-scopes") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (
      (method === "auth.test" || grants.length) &&
      (!grants.includes("channels:history") ||
        !grants.includes("channels:read") ||
        grants.some((g) => !scopes.has(g)))
    )
      throw new SlackReadError(
        400,
        "Use a dedicated read-only Slack bot with channels:read and channels:history. Optional private channel scopes are groups:read and groups:history.",
      );
    return { data, grants };
  } catch (e) {
    if (e instanceof SlackReadError) throw e;
    throw new SlackReadError(502, "Unable to read Slack. Check the connection and try again.");
  }
}

export async function connectSlack(owner: Owner, token: string) {
  expireConnections();
  if (!/^xoxb-[A-Za-z0-9-]{10,500}$/.test(token))
    throw new SlackReadError(400, "Use a Slack bot token beginning with xoxb-.");
  const { data, grants } = await read(token, "auth.test");
  if (typeof data.team !== "string" || !data.team || typeof data.bot_id !== "string")
    throw new SlackReadError(400, "Connect a workspace bot account.");
  if (sessions.size >= 128)
    throw new SlackReadError(429, "Too many Slack sessions. Disconnect an existing session.");
  const session = fresh(),
    expiresAt = Date.now() + ttl,
    workspace = data.team;
  sessions.set(session, {
    owner: { workspaceId: owner.workspaceId, userId: owner.userId },
    token,
    workspace,
    expiresAt,
    privateChannels: grants.includes("groups:read") && grants.includes("groups:history"),
    channels: new Map(),
    grants: new Map(),
  });
  return { session, workspace, expiresAt };
}
function next(data: Record<string, unknown>) {
  const meta = z
    .object({ next_cursor: z.string().max(2048).optional() })
    .safeParse(data.response_metadata);
  return meta.success && meta.data.next_cursor ? { next: meta.data.next_cursor } : {};
}
export async function slackChannels(owner: Owner, id: string, cursor?: string) {
  const session = active(owner, id);
  const { data } = await read(session.token, "users.conversations", {
    types: session.privateChannels ? "public_channel,private_channel" : "public_channel",
    limit: "100",
    exclude_archived: "true",
    ...(cursor ? { cursor } : {}),
  });
  active(owner, id);
  const rows = z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        is_private: z.boolean().optional(),
        is_archived: z.boolean().optional(),
        is_im: z.boolean().optional(),
        is_mpim: z.boolean().optional(),
      }),
    )
    .parse(data.channels);
  const channels = rows
    .filter(
      (c) =>
        /^[CG][A-Z0-9]+$/.test(c.id) &&
        !c.is_im &&
        !c.is_mpim &&
        !c.is_archived &&
        (!c.is_private || session.privateChannels),
    )
    .map((c) => ({ id: c.id, name: c.name, private: !!c.is_private }));
  for (const channel of channels) session.channels.set(channel.id, channel);
  return { channels, ...next(data) };
}
export async function slackMessages(
  owner: Owner,
  id: string,
  channel: string,
  ts?: string,
  cursor?: string,
) {
  const s = active(owner, id);
  if (!s.channels.has(channel)) throw denied();
  const { data } = await read(s.token, ts ? "conversations.replies" : "conversations.history", {
    channel,
    limit: "15",
    ...(ts ? { ts } : {}),
    ...(cursor ? { cursor } : {}),
  });
  active(owner, id);
  const rows = z
    .array(
      z.object({
        ts: z.string(),
        text: z.string().optional(),
        user: z.string().optional(),
        bot_id: z.string().optional(),
        reply_count: z.number().optional(),
      }),
    )
    .parse(data.messages);
  return {
    messages: rows.map((m) => ({
      ts: m.ts,
      text: (m.text ?? "").slice(0, 12000),
      user: m.user ?? m.bot_id ?? "Slack",
      replies: m.reply_count ?? 0,
    })),
    ...next(data),
  };
}

type Roster = { id: string; address: string; channelIds: string[] }[];
export function grantSlack(
  owner: Owner,
  id: string,
  channel: string,
  boardChannel: string,
  group: string,
  agentIds: string[],
  roster: Roster,
) {
  const s = active(owner, id);
  if (!s.channels.has(channel)) throw denied();
  if (!agentIds.length) {
    s.grants.delete(channel);
    return { ok: true };
  }
  const agents = new Map<string, string>();
  for (const agentId of agentIds) {
    const a = roster.find((a) => a.id === agentId && a.channelIds.includes(boardChannel));
    if (!a || !group) throw denied();
    agents.set(agentId, a.address);
  }
  s.grants.set(channel, { id: fresh(), boardChannel, group, agents });
  return { ok: true };
}

type Recipient = {
  owner: Owner;
  agentId: string;
  address: string;
  channels: { id: string; group: string; enrolled: boolean }[];
};
function visible(recipient: Recipient) {
  const matches = [];
  for (const [id, s] of sessions) {
    if (!owns(s, recipient.owner) || s.expiresAt <= Date.now()) continue;
    for (const [channel, g] of s.grants) {
      if (
        g.agents.get(recipient.agentId) === recipient.address &&
        recipient.channels.some((c) => c.enrolled && c.id === g.boardChannel && c.group === g.group)
      )
        matches.push({ id, s, channel, g });
    }
  }
  return matches;
}
export function slackSources(recipient: Recipient) {
  return visible(recipient).map(({ s, channel, g }) => ({
    source: g.id,
    workspace: s.workspace,
    channel: s.channels.get(channel)?.name,
    channelId: g.boardChannel,
  }));
}
export async function readSlackSource(
  recipient: Recipient,
  source: string,
  ts?: string,
  cursor?: string,
) {
  const grant = visible(recipient).find((m) => m.g.id === source);
  if (!grant) throw denied();
  const page = await slackMessages(recipient.owner, grant.id, grant.channel, ts, cursor);
  if (!visible(recipient).some((m) => m.g === grant.g)) throw denied();
  return { ...page, messages: page.messages.map((m) => ({ ...m, text: m.text.slice(0, 2500) })) };
}
