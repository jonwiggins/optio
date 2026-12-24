import { request } from "@/lib/api-client";

export type SlackConnection = { session: string; workspace: string; expiresAt: number };
export type SlackChannel = { id: string; name: string; private: boolean };
export type SlackMessage = { ts: string; user: string; text: string; replies: number };
type Action = "connect" | "disconnect" | "channels" | "history" | "replies" | "grants";

// Keep credentials out of URLs, redirects and caches. Only the initial connect
// request uses the bot token. The opaque session lives in this page's memory.
function post<T>(action: Action, body: object, keepalive = false) {
  return request<T>("/api/work/motepost/slack/" + action, {
    method: "POST",
    body: JSON.stringify(body),
    cache: "no-store",
    redirect: "error",
    keepalive,
  });
}
export const slack = {
  connect: (token: string) => post<SlackConnection>("connect", { token }),
  disconnect: (session: string, keepalive = false) =>
    post<{ ok: true }>("disconnect", { session }, keepalive),
  channels: (session: string, cursor?: string) =>
    post<{ channels: SlackChannel[]; next?: string }>("channels", { session, cursor }),
  messages: (session: string, channel: string, ts?: string, cursor?: string) =>
    post<{ messages: SlackMessage[]; next?: string }>(ts ? "replies" : "history", {
      session,
      channel,
      ts,
      cursor,
    }),
  grants: (session: string, channel: string, channelId: string, agentIds: string[]) =>
    post<{ ok: true }>("grants", { session, channel, channelId, agentIds }),
};

export function secureSlackOrigin({ protocol, hostname }: Pick<Location, "protocol" | "hostname">) {
  return (
    protocol === "https:" ||
    (protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname))
  );
}

// Treat all Slack fields as untrusted. Prefix every line, even after Unicode
// separators, and neutralize mention and code delimiters before previewing.
export function slackQuote(channel: SlackChannel, message: SlackMessage) {
  return ["Slack · #" + channel.name + " · " + message.user + " · " + message.ts, message.text]
    .join("\n")
    .replaceAll("@", "＠")
    .replaceAll("`", "｀")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
    .split(/\r\n|[\r\n\u0085\u2028\u2029]/)
    .map((line) => "> " + line)
    .join("\n")
    .trimEnd();
}
