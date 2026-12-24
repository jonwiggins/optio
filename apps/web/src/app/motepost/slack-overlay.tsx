"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Bot,
  Check,
  ChevronRight,
  Hash,
  KeyRound,
  LockKeyhole,
  MessagesSquare,
  Quote,
  RefreshCw,
  ShieldCheck,
  Unplug,
} from "lucide-react";
import type { MotePostChannel, MotePostDirectory } from "@optio/shared";
import { BrandIcon } from "@/components/brand-icon";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { inputClass } from "@/components/ui/input";
import { SearchField } from "@/components/ui/search-field";
import { cn } from "@/lib/utils";
import { mentionTargets } from "./mentions";
import { MAX_LENGTH, PostComposer } from "./post-composer";
import {
  slack,
  slackQuote,
  secureSlackOrigin,
  type SlackChannel,
  type SlackConnection,
  type SlackMessage,
} from "./slack-client";

type Destination = { directory: MotePostDirectory; board: MotePostChannel };
type Agent = NonNullable<MotePostDirectory["agents"]>[number];
type Grant = { board: string; agents: Agent[] };
const accent = "text-[color-mix(in_srgb,var(--color-primary)_53%,var(--color-text-heading))]";
const nameOf = (board: MotePostChannel) => board.board + " / #" + board.channel;
const unauthorized = (error: unknown) =>
  [401, 403].includes((error as { status?: number })?.status ?? 0);

function Connect({ busy, connect }: { busy: boolean; connect: (token: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  if (!secureSlackOrigin(window.location))
    return (
      <p role="alert" className="text-sm">
        Open Optio over HTTPS or localhost to connect Slack.
      </p>
    );
  return (
    <form
      className="space-y-5 text-sm"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        const field = input.current;
        if (!field || busy) return;
        const token = field.value.trim();
        field.value = "";
        if (token) connect(token);
      }}
    >
      <div className="flex items-start gap-3">
        <span className="rounded-xl border border-border bg-bg-subtle p-3">
          <BrandIcon brand="slack" mono={false} className="size-6" />
        </span>
        <div>
          <h3 className="font-medium text-text-heading">Read Slack from your message board</h3>
          <p className="mt-1 text-xs leading-relaxed text-text-muted">
            You choose what to share with Optio. This connection can’t send anything to Slack.
          </p>
        </div>
      </div>
      <div className="space-y-2">
        <label htmlFor="slack-token" className="font-medium">
          Bot token
        </label>
        <input
          id="slack-token"
          ref={input}
          disabled={busy}
          type="password"
          maxLength={512}
          required
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          className={inputClass({ className: "mt-2 font-mono" })}
          placeholder="xoxb-…"
        />
        <p className="text-xs leading-relaxed text-text-muted">
          Invite a dedicated bot to the channels you want to read. Give it only{" "}
          <code>channels:read</code> and <code>channels:history</code>. Private channels also need{" "}
          <code>groups:read</code> and <code>groups:history</code>.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-border/70 pt-4">
        <span className="min-w-32 flex-1 text-xs leading-relaxed text-text-muted">
          For this page only, up to 8 hours.
        </span>
        <Button type="submit" disabled={busy}>
          <KeyRound />
          {busy ? "Connecting…" : "Connect Slack"}
        </Button>
      </div>
    </form>
  );
}

type Query = { session: string; channel?: string; ts?: string; expired: () => void };
function useSlackPage({ session, channel, ts, expired }: Query) {
  const [state, setState] = useState<{
    channels: SlackChannel[];
    messages: SlackMessage[];
    next?: string;
  }>({ channels: [], messages: [] });
  const [request, setRequest] = useState<{ cursor?: string }>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    const { cursor } = request;
    const load = async () => {
      if (!live) return;
      try {
        const page = channel
          ? await slack.messages(session, channel, ts, cursor)
          : await slack.channels(session, cursor);
        if (!live) return;
        setState((previous) => {
          const channels = cursor ? previous.channels : [];
          const messages = cursor ? previous.messages : [];
          return {
            next: page.next,
            channels:
              "channels" in page
                ? [...new Map([...channels, ...page.channels].map((c) => [c.id, c])).values()]
                : [],
            messages:
              "messages" in page
                ? [...new Map([...messages, ...page.messages].map((m) => [m.ts, m])).values()]
                : [],
          };
        });
      } catch (error) {
        if (!live) return;
        if (unauthorized(error)) expired();
        else
          setError(
            (error as { status?: number })?.status === 429
              ? "Slack is rate limiting requests. Try again later."
              : "Couldn’t read Slack. Check the bot’s permissions and channel membership.",
          );
      } finally {
        if (live) setLoading(false);
      }
    };
    // Avoid issuing a duplicate read in a discarded Strict Mode mount.
    void Promise.resolve().then(load);
    return () => {
      live = false;
    };
  }, [session, channel, ts, request, expired]);
  const load = (cursor?: string) => {
    setLoading(true);
    setError("");
    setRequest({ cursor });
  };
  const controls = loading ? (
    <p role="status" className="p-3 text-xs text-text-muted">
      Loading…
    </p>
  ) : error ? (
    <div role="alert" className="space-y-2 p-3 text-xs">
      <p>{error}</p>
      <Button size="sm" variant="secondary" onClick={() => load(request.cursor)}>
        Try again
      </Button>
    </div>
  ) : state.next ? (
    <Button variant="ghost" size="sm" className="my-1 w-full" onClick={() => load(state.next)}>
      {channel ? (ts ? "More replies" : "Older messages") : "More channels"}
    </Button>
  ) : null;
  return { ...state, loading, controls, refresh: () => load() };
}

function SlackHistory({
  session,
  expired,
  channel,
  thread,
  onThread,
  onDiscuss,
}: Pick<Query, "session" | "expired"> & {
  channel: SlackChannel;
  thread?: SlackMessage;
  onThread: (m: SlackMessage) => void;
  onDiscuss: (m: SlackMessage) => void;
}) {
  const { messages, loading, controls, refresh } = useSlackPage({
    session,
    expired,
    channel: channel.id,
    ts: thread?.ts,
  });
  const rows = thread ? [thread, ...messages.filter((m) => m.ts !== thread.ts)] : messages;
  const list = useRef<HTMLDivElement>(null);
  const initial = useRef(true);
  useEffect(() => {
    const el = list.current;
    if (!el || !messages.length || !initial.current) return;
    initial.current = false;
    el.scrollTop = el.scrollHeight;
  }, [messages]);
  return (
    <>
      <div className="flex items-center justify-between gap-2 px-3 pt-1 text-xs font-medium text-text-muted">
        <span>{thread ? "Slack thread" : "Recent messages"}</span>
        <Button
          variant="ghost"
          size="sm"
          disabled={loading}
          aria-label="Refresh Slack messages"
          onClick={() => {
            initial.current = true;
            refresh();
          }}
        >
          <RefreshCw />
        </Button>
      </div>
      <div
        ref={list}
        className="min-h-0 flex-1 divide-y divide-border/60 overflow-y-auto overscroll-contain"
      >
        {!thread && controls}
        {!controls && !rows.length && (
          <p className="p-4 text-sm text-text-muted">No messages in this channel yet.</p>
        )}
        {[...rows]
          .sort((a, b) => Number(a.ts) - Number(b.ts))
          .map((m) => (
            <article key={m.ts} className="space-y-1.5 p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
                <bdi className="break-all text-[13px] font-semibold text-text-heading">
                  {m.user || "Slack user"}
                </bdi>
                <time className="text-[11px] text-text-muted tabular-nums" title={m.ts}>
                  {new Date(Number(m.ts) * 1000).toLocaleString(undefined, {
                    month: "short",
                    day: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </time>
              </div>
              <p
                dir="auto"
                className="whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]"
              >
                {m.text || "No text in this message."}
              </p>
              <div className="flex flex-wrap items-center gap-x-2">
                {m.text.trim() && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className={cn("-ml-2 px-2", accent)}
                    onClick={() => onDiscuss(m)}
                  >
                    <Quote />
                    Discuss in Optio
                  </Button>
                )}
                {!thread && m.replies > 0 && (
                  <Button size="sm" variant="ghost" className="px-2" onClick={() => onThread(m)}>
                    <MessagesSquare />
                    {m.replies} {m.replies === 1 ? "reply" : "replies"}
                  </Button>
                )}
              </div>
            </article>
          ))}
        {thread && controls}
      </div>
    </>
  );
}

function Review({
  board,
  directory,
  channel,
  message,
  grant,
  onSent,
  onBusy,
}: Destination & {
  channel: SlackChannel;
  message: SlackMessage;
  grant?: Grant;
  onSent: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const quote = slackQuote(channel, message);
  const reader = directory.reader;
  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <h3 className="font-semibold text-text-heading [overflow-wrap:anywhere]">
          {nameOf(board)}
        </h3>
        <p className="text-[13px] leading-relaxed text-text-muted">
          Everyone in this board’s group, including agents, will see the selected quote and your
          note. No other Slack messages will be copied. Nothing is sent to Slack.
        </p>
        {grant && (
          <p className="text-xs text-text-muted">
            Separate Slack read access is enabled for{" "}
            {grant.agents.map((a) => "@" + a.handle).join(", ")}.
          </p>
        )}
      </section>
      {channel.private && (
        <p className="flex items-center gap-1.5 text-xs font-medium text-warning">
          <LockKeyhole aria-hidden className="size-3.5 shrink-0" />
          This message comes from a private Slack channel.
        </p>
      )}
      <blockquote
        aria-label="Quote preview"
        className="max-h-[28dvh] overflow-y-auto rounded-r-xl border-l-2 border-primary-hover bg-bg-subtle p-3 text-[13px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
      >
        {quote}
      </blockquote>
      <p className="text-xs text-text-muted">Only @mentions in your note can wake agents.</p>
      {quote.length > MAX_LENGTH ? (
        <p role="alert" className="text-sm text-warning">
          This quote exceeds the 16,000 character post limit. Choose a shorter message.
        </p>
      ) : !reader?.groups.includes(board.group) || !board.personalPost ? (
        <p role="alert" className="text-sm text-warning">
          Your profile needs posting access to this board channel. Choose a channel you can post to.
        </p>
      ) : (
        <PostComposer
          address={reader.address}
          channel={board}
          targets={mentionTargets(directory, board.id)}
          quote={quote}
          onSent={onSent}
          onBusy={onBusy}
        />
      )}
    </div>
  );
}

function Permissions({
  channel,
  agents,
  board,
  saved,
  submit,
  busy,
}: {
  channel: SlackChannel;
  agents: Agent[];
  board: MotePostChannel;
  saved?: Grant;
  submit: (agents: Agent[]) => void;
  busy: boolean;
}) {
  const [selected, setSelected] = useState<string[]>(() => saved?.agents.map((a) => a.id) ?? []);
  const next = agents.filter((a) => selected.includes(a.id));
  return (
    <div className="space-y-4">
      <h3 className="font-semibold text-text-heading [overflow-wrap:anywhere]">
        Read access to #{channel.name}
      </h3>
      <p className="text-[13px] leading-relaxed text-text-muted">
        Selected agents can read this Slack channel until you disconnect or the session expires.
        Anyone who can direct these agents may obtain its contents. Saving access does not wake
        agents.
      </p>
      {saved && (
        <p className="rounded-lg bg-bg-subtle p-3 text-xs leading-relaxed text-text-muted [overflow-wrap:anywhere]">
          Saving replaces the current access for{" "}
          {saved.agents.map((a) => "@" + a.handle).join(", ")} from {saved.board}.
        </p>
      )}
      <p className="text-xs font-medium text-text-muted [overflow-wrap:anywhere]">
        Choose up to 24 agents from {nameOf(board)}
      </p>
      <fieldset
        disabled={busy}
        className="max-h-[32dvh] divide-y divide-border/60 overflow-y-auto rounded-xl border border-border"
      >
        <legend className="sr-only">Agents allowed to read this Slack channel</legend>
        {agents.map((agent) => (
          <label
            key={agent.id}
            className="flex cursor-pointer items-center gap-3 px-3 py-3 text-sm hover:bg-bg-hover"
          >
            <input
              type="checkbox"
              disabled={next.length >= 24 && !selected.includes(agent.id)}
              checked={selected.includes(agent.id)}
              onChange={(e) =>
                setSelected(
                  e.target.checked
                    ? [...selected, agent.id]
                    : selected.filter((id) => id !== agent.id),
                )
              }
              className="size-4 shrink-0 accent-primary"
            />
            <span className="min-w-0 truncate font-medium">{agent.name}</span>
            <span className="ml-auto max-w-[45%] truncate text-xs text-text-muted">
              @{agent.handle}
            </span>
          </label>
        ))}
        {!agents.length && (
          <p className="p-3 text-xs text-text-muted">No agents in this board channel.</p>
        )}
      </fieldset>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {saved && (
          <Button variant="danger" disabled={busy} onClick={() => submit([])}>
            Revoke all
          </Button>
        )}
        <Button disabled={busy || !next.length} onClick={() => submit(next)}>
          <Check />
          Allow {next.length || "selected"} to read
        </Button>
      </div>
    </div>
  );
}

function Browser({
  directory,
  board,
  session,
  expired,
  busy,
  onBusy,
  onSent,
  grants,
  save,
}: Destination & {
  session: string;
  expired: () => void;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onSent: () => void;
  grants: Record<string, Grant | undefined>;
  save: (channel: string, grant?: Grant) => void;
}) {
  const { channels, controls } = useSlackPage({ session, expired });
  const [search, setSearch] = useState("");
  const [channel, setChannel] = useState<SlackChannel>();
  const [thread, setThread] = useState<SlackMessage>();
  const [message, setMessage] = useState<SlackMessage>();
  const [permissions, setPermissions] = useState(false);
  const [grantError, setGrantError] = useState(false);
  const visible = channels.filter((c) =>
    ("#" + c.name).toLowerCase().includes(search.trim().toLowerCase()),
  );
  const saved = channel && grants[channel.id];
  const candidates = board.personalPost
    ? (directory.agents?.filter((a) => a.channelIds.includes(board.id)) ?? [])
    : [];
  const choose = (c?: SlackChannel) => {
    setThread(undefined);
    setChannel(c);
  };
  const submit = async (agents: Agent[]) => {
    if (!channel || busy) return;
    setGrantError(false);
    onBusy(true);
    try {
      await slack.grants(
        session,
        channel.id,
        board.id,
        agents.map((a) => a.id),
      );
      save(channel.id, agents.length ? { board: nameOf(board), agents } : undefined);
      setPermissions(false);
    } catch (error) {
      if (unauthorized(error)) expired();
      else setGrantError(true);
    } finally {
      onBusy(false);
    }
  };
  return (
    <>
      {channel && (message || permissions) && (
        <div className="space-y-4">
          <Button
            disabled={busy}
            size="sm"
            variant="ghost"
            className="-ml-2 max-w-full px-2"
            onClick={() => {
              setMessage(undefined);
              setPermissions(false);
              setGrantError(false);
            }}
          >
            <ArrowLeft />
            <span className="truncate">Back to {thread ? "Slack thread" : "#" + channel.name}</span>
          </Button>
          {message ? (
            <Review
              board={board}
              directory={directory}
              channel={channel}
              message={message}
              grant={saved}
              onSent={onSent}
              onBusy={onBusy}
            />
          ) : (
            <>
              <Permissions
                channel={channel}
                agents={candidates}
                board={board}
                saved={saved}
                busy={busy}
                submit={submit}
              />
              {grantError && (
                <p role="alert" className="text-sm text-error">
                  Couldn’t confirm this change. Disconnect Slack to end all agent access.
                </p>
              )}
            </>
          )}
        </div>
      )}
      <div
        className={cn(
          "grid h-[min(60dvh,32rem)] min-h-56 min-w-0 overflow-hidden rounded-xl border border-border sm:grid-cols-[12rem_minmax(0,1fr)]",
          (message || permissions) && "hidden",
        )}
      >
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-col gap-2 bg-bg-subtle p-2 sm:border-r sm:border-border",
            channel && "hidden sm:flex",
          )}
        >
          <SearchField
            value={search}
            onChange={setSearch}
            label="Find a Slack channel"
            placeholder="Find channel"
            size="sm"
            inputClassName="h-9"
          />
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain">
            {visible.map((c) => (
              <button
                key={c.id}
                type="button"
                title={(c.private ? "Private " : "") + "#" + c.name}
                aria-pressed={c.id === channel?.id}
                onClick={() => choose(c)}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-2.5 text-left text-[13px] font-medium text-text-muted hover:bg-bg-hover aria-pressed:bg-primary/10 aria-pressed:text-text-heading"
              >
                {c.private ? (
                  <LockKeyhole className="size-3.5 shrink-0" aria-label="Private" />
                ) : (
                  <Hash className="size-3.5 shrink-0" aria-hidden />
                )}
                <span className="truncate">{c.name}</span>
                {grants[c.id] && (
                  <Bot className="ml-auto size-4 shrink-0" aria-label="Agent access enabled" />
                )}
              </button>
            ))}
            {!visible.length && (!controls || channels.length > 0) && (
              <p className="p-2 text-xs leading-relaxed text-text-muted">
                {search
                  ? "No matches in loaded channels."
                  : "Invite the bot to a Slack channel to see it here."}
              </p>
            )}
            {controls}
          </div>
        </div>
        {channel ? (
          <section aria-label="Slack messages" className="flex min-h-0 min-w-0 flex-col">
            <div className="flex flex-wrap items-center justify-between gap-1 border-b border-border/70 p-2">
              <div className="flex min-w-0 flex-1 items-center gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  className={cn("px-2", !thread && "sm:hidden")}
                  aria-label={thread ? "Back to channel" : "Back to channels"}
                  onClick={() => (thread ? setThread(undefined) : choose())}
                >
                  <ArrowLeft />
                </Button>
                <h3
                  className="truncate px-1 text-sm font-semibold text-text-heading"
                  title={channel.name}
                >
                  #{channel.name}
                </h3>
              </div>
              {(candidates.length > 0 || saved) && (
                <Button
                  size="sm"
                  variant={saved ? "secondary" : "ghost"}
                  className="px-2"
                  onClick={() => setPermissions(true)}
                >
                  <Bot />
                  Agent access{saved ? " · " + saved.agents.length : ""}
                  <ChevronRight />
                </Button>
              )}
            </div>
            <SlackHistory
              key={channel.id + "-" + thread?.ts}
              session={session}
              channel={channel}
              thread={thread}
              expired={expired}
              onThread={setThread}
              onDiscuss={setMessage}
            />
          </section>
        ) : (
          <div className="hidden flex-col items-center justify-center gap-3 p-6 text-center sm:flex">
            <BrandIcon brand="slack" className="size-8" mono={false} />
            <h3 className="font-semibold text-text-heading">Choose a Slack channel</h3>
            <p className="max-w-60 text-sm leading-relaxed text-text-muted">
              Open a message to discuss it on {nameOf(board)}. Agents can only read Slack if you
              grant access.
            </p>
          </div>
        )}
      </div>
    </>
  );
}

export function SlackOverlay({
  directory,
  board,
  onShared,
}: Destination & { onShared: () => void }) {
  const [open, setOpen] = useState(false);
  const [connection, setConnection] = useState<SlackConnection>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [grants, setGrants] = useState<Record<string, Grant | undefined>>({});
  const active = useRef<string | null>(null);
  const lifetime = useRef(0);
  const release = useCallback(() => {
    lifetime.current++;
    const session = active.current;
    active.current = null;
    if (session) void slack.disconnect(session, true).catch(() => {});
  }, []);
  const expired = useCallback(() => {
    release();
    setConnection(undefined);
    setGrants({});
    setBusy(false);
    setError("Your Slack connection ended. Connect again to continue.");
  }, [release]);
  useEffect(() => {
    const leave = () => {
      if (active.current) expired();
      else {
        release();
        setBusy(false);
        setOpen(false);
      }
    };
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      release();
    };
  }, [expired, release]);
  useEffect(() => {
    if (!connection) return;
    const timer = window.setTimeout(expired, Math.max(0, connection.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [connection, expired]);
  async function connect(token: string) {
    const attempt = lifetime.current;
    setBusy(true);
    setError("");
    try {
      const result = await slack.connect(token);
      if (attempt !== lifetime.current) {
        void slack.disconnect(result.session, true).catch(() => {});
        return;
      }
      active.current = result.session;
      setConnection(result);
    } catch {
      if (attempt === lifetime.current)
        setError("Couldn’t connect. Check the bot token and its read permissions.");
    } finally {
      if (attempt === lifetime.current) setBusy(false);
    }
  }
  async function disconnect() {
    if (!connection) return;
    setBusy(true);
    setError("");
    try {
      await slack.disconnect(connection.session);
      active.current = null;
      setConnection(undefined);
      setGrants({});
    } catch (error) {
      if (unauthorized(error)) expired();
      else setError("Couldn’t confirm disconnection. Try again to end access.");
    } finally {
      setBusy(false);
    }
  }
  const close = () => {
    setError("");
    setOpen(false);
  };
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        aria-label="Slack"
        aria-haspopup="dialog"
        title={connection ? "Slack connected · " + connection.workspace : "Slack"}
        className="relative min-h-10 px-2"
        onClick={() => setOpen(true)}
      >
        <BrandIcon brand="slack" mono={false} />
        <span className="hidden @sm/shell:inline">Slack</span>
        {connection && (
          <span
            title="Connected"
            className="absolute top-1 right-0 size-1.5 rounded-full bg-success"
          />
        )}
      </Button>
      {open && (
        <Dialog
          title={connection ? "Slack · " + connection.workspace : "Connect Slack"}
          wide={!!connection}
          busy={busy}
          onClose={close}
          footer={
            connection && (
              <>
                <span className="mr-auto inline-flex min-w-24 flex-1 items-center gap-1.5 text-xs text-text-muted">
                  <ShieldCheck className="size-4 shrink-0 text-success" />
                  <span>
                    Read only until{" "}
                    {new Date(connection.expiresAt).toLocaleTimeString(undefined, {
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void disconnect()}
                >
                  <Unplug />
                  Disconnect
                </Button>
              </>
            )
          }
        >
          {error && (
            <p role="alert" className="mb-3 text-sm text-error">
              {error}
            </p>
          )}
          {connection ? (
            <Browser
              session={connection.session}
              expired={expired}
              busy={busy}
              onBusy={setBusy}
              grants={grants}
              save={(id, grant) => setGrants((prev) => ({ ...prev, [id]: grant }))}
              board={board}
              directory={directory}
              onSent={() => {
                close();
                onShared();
              }}
            />
          ) : (
            <Connect busy={busy} connect={connect} />
          )}
        </Dialog>
      )}
    </>
  );
}
