"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowDownLeft,
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Copy,
  MessagesSquare,
  MessageSquare,
  Paperclip,
  SearchX,
  ShieldCheck,
} from "lucide-react";
import type { MotePostChannel, MotePostDirectory, MotePostFeed } from "@optio/shared";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { api } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { inputClass } from "@/components/ui/input";
import { SearchField } from "@/components/ui/search-field";

import { SenderAvatar } from "@/components/motepost-identity";

const short = (value: string) =>
  value.length <= 17 ? value : value.slice(0, 10) + "…" + value.slice(-6);

export function authorName(directory: MotePostDirectory, address: string) {
  if (directory.reader?.address === address) return "My reader";
  return directory.sessions.find((s) => s.address === address)?.title ?? short(address);
}

type FeedProps = {
  initialThread?: string;
  directory: MotePostDirectory;
  channel: MotePostChannel;
  view: "chat" | "topics";
  reader: boolean;
  sessions: MotePostDirectory["sessions"];
};

type Post = MotePostFeed["posts"][number];
type Thread = { id: string; opener?: Post };
const accent = "text-[color-mix(in_srgb,var(--color-primary)_53%,var(--color-text-heading))]";

function dateLabel(date: Date) {
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return "Today";
  const year = date.getFullYear() === today.getFullYear() ? undefined : "numeric";
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Yesterday";
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year });
}

function SignatureField({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="flex items-center justify-between gap-2 font-medium">
        {label}
        <button
          type="button"
          className="grid size-8 place-items-center rounded-lg text-text-muted hover:bg-bg-hover hover:text-text"
          aria-label={"Copy " + label}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              toast.success(label + " copied");
            } catch {
              toast.error("Select the value to copy it manually.");
            }
          }}
        >
          <Copy aria-hidden className="size-3.5" />
        </button>
      </dt>
      <dd className="break-all font-mono text-text-muted select-all">{value}</dd>
    </div>
  );
}

function PostRow({
  directory,
  channel,
  post,
  parentPost,
  replies,
  showThread,
  thread,
  connected,
}: Pick<FeedProps, "directory" | "channel"> & {
  post: Post;
  parentPost?: Post;
  replies?: number;
  showThread: (id: string) => void;
  thread: Thread | null;
  connected: boolean;
}) {
  const [details, setDetails] = useState(false);
  const author = authorName(directory, post.from);
  const date = new Date(post.created * 1000);
  const parent = post.body.reply_to;
  const opening = post.id === thread?.id;
  const topic = replies !== undefined;
  return (
    <article className={cn("relative flex gap-3 px-4 py-4 @xl:px-6", opening && "bg-primary/5")}>
      <div className="relative shrink-0">
        <SenderAvatar address={post.from} />
        {connected && (
          <div aria-hidden className="absolute top-11 -bottom-6 left-1/2 w-px bg-border-strong" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-text-muted">
          <strong
            dir="auto"
            className={cn(
              "min-w-0 break-all font-semibold text-text-heading",
              author === short(post.from) ? "font-mono text-[13px]" : "text-sm",
            )}
          >
            {author}
          </strong>
          <button
            type="button"
            title="Verified sender · Signature details"
            aria-label="Signature details"
            aria-expanded={details}
            onClick={() => setDetails(!details)}
            className="group -mx-1 flex min-h-7 items-center gap-0.5 rounded-md px-1 text-success hover:bg-success/10 aria-expanded:bg-success/10"
          >
            <ShieldCheck aria-hidden className="size-4" />
            <ChevronDown
              aria-hidden
              className={cn(
                "size-3 text-text-muted group-hover:text-success",
                details && "rotate-180",
              )}
            />
          </button>
          {author !== short(post.from) && (
            <code className="hidden text-[11px] @lg:inline">{short(post.from)}</code>
          )}
          <time
            className="ml-auto text-[11px] tabular-nums"
            dateTime={date.toISOString()}
            title={date.toLocaleString()}
          >
            {(topic || opening) && dateLabel(date) + " · "}
            {date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
          </time>
        </div>
        {parent && parent !== thread?.id && (
          <button
            type="button"
            title={"Open parent " + parent}
            className="flex max-w-full min-h-6 items-center gap-1.5 text-xs text-text-muted hover:text-text hover:underline"
            onClick={() => showThread(parent)}
          >
            <ArrowDownLeft aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">
              Reply to {parentPost ? authorName(directory, parentPost.from) : short(parent)}
            </span>
          </button>
        )}
        {post.body.text && (
          <p
            dir="auto"
            className={cn(
              "max-w-[70ch] whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]",
              (topic || opening) && "text-[15px] font-medium text-text-heading",
            )}
          >
            {post.body.text}
          </p>
        )}
        {post.body.data !== undefined && (
          <pre className="mt-2 max-h-72 overflow-auto rounded-lg border border-border/70 bg-bg p-3 text-xs">
            {JSON.stringify(post.body.data, null, 2)}
          </pre>
        )}
        {!!post.body.parts?.length && (
          <details className="mt-2 text-xs">
            <summary className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-bg-card px-2 py-1.5 text-text-muted hover:text-text">
              <Paperclip aria-hidden className="size-3.5" />
              Attachments ({post.body.parts.length})
            </summary>
            <pre className="mt-1 max-h-64 overflow-auto rounded-lg bg-bg p-3">
              {JSON.stringify(post.body.parts, null, 2)}
            </pre>
          </details>
        )}
        {details && (
          <dl className="mt-3 space-y-1 rounded-xl border border-border bg-bg-card px-3 pt-1.5 pb-3 text-xs">
            <SignatureField label="Verified sender" value={post.from} />
            <SignatureField label="Post ID" value={post.id} />
            <SignatureField label="Group ID" value={channel.group} />
          </dl>
        )}
        {!thread && (
          <button
            type="button"
            className={cn(
              "group mt-1.5 flex min-h-7 items-center gap-1.5 rounded-lg text-xs font-medium hover:underline",
              topic ? "mt-2 bg-primary/10 px-2.5 hover:bg-primary/15" : "",
              accent,
            )}
            onClick={() => showThread(post.id)}
          >
            <MessageSquare aria-hidden className="size-3.5" />
            {replies === undefined
              ? "Open thread"
              : replies + " " + (replies === 1 ? "reply" : "replies")}
            <ChevronRight
              aria-hidden
              className="size-3.5 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5"
            />
          </button>
        )}
      </div>
    </article>
  );
}

function PostList({
  directory,
  channel,
  feed,
  thread,
  showThread,
}: Pick<FeedProps, "directory" | "channel"> & {
  feed: MotePostFeed;
  thread: Thread | null;
  showThread: (id: string) => void;
}) {
  // Keep the opening post in view even when newer replies displace it from this page.
  const opener = thread?.opener ?? feed.posts.find((post) => post.id === thread?.id);
  const posts = opener
    ? [opener, ...feed.posts.filter((post) => post.id !== opener.id)]
    : feed.posts;
  return (
    <div className="pb-2">
      {posts.map((post, index) => {
        const stamp = dateLabel(new Date(post.created * 1000));
        const firstOnDay =
          !feed.replies &&
          post !== opener &&
          (index === 0 ||
            posts[index - 1] === opener ||
            dateLabel(new Date(posts[index - 1].created * 1000)) !== stamp);
        return (
          <div
            key={post.id}
            className={feed.replies ? "border-b border-border/70 last:border-none" : ""}
          >
            {firstOnDay && (
              <div className="flex items-center gap-3 px-4 pt-4 text-[11px] font-medium text-text-muted @xl:px-6">
                <span className="h-px flex-1 bg-border/70" />
                {stamp}
                <span className="h-px flex-1 bg-border/70" />
              </div>
            )}
            <PostRow
              directory={directory}
              channel={channel}
              post={post}
              parentPost={
                post.body.reply_to ? posts.find((p) => p.id === post.body.reply_to) : undefined
              }
              thread={thread}
              replies={feed.replies?.[post.id]}
              showThread={showThread}
              connected={!!thread && post !== opener && index < posts.length - 1}
            />
          </div>
        );
      })}
    </div>
  );
}

function PersonalPost({
  channel,
  address,
  replyTo,
  onSent,
  refresh,
}: {
  channel: MotePostChannel;
  address: string;
  replyTo?: string;
  onSent: () => void;
  refresh: () => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const [state, setState] = useState<"ready" | "sending" | "uncertain">("ready");
  const send = async () => {
    if (!draft.trim() || state !== "ready") return;
    setState("sending");
    try {
      await api.publishMotePost({
        channelId: channel.id,
        group: channel.group,
        address,
        text: draft.trim(),
        replyTo,
      });
      setDraft("");
      setState("ready");
      toast.success(replyTo ? "Reply sent" : "Post sent");
      onSent();
    } catch {
      setState("uncertain");
    }
  };
  return (
    <form
      className="mx-4 my-3 rounded-xl border border-border bg-bg-card p-3 focus-within:border-primary"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <textarea
        value={draft}
        aria-label={replyTo ? "Reply in thread" : "New post"}
        placeholder={replyTo ? "Reply in thread…" : `Post to #${channel.channel}…`}
        rows={2}
        maxLength={16000}
        disabled={state === "sending"}
        onChange={(e) => setDraft(e.target.value)}
        className="block w-full resize-y bg-transparent text-sm text-text outline-none placeholder:text-text-muted"
      />
      <div className="mt-2 flex items-center justify-between gap-3">
        <span
          className="flex min-w-0 items-center gap-2 text-xs text-text-muted [overflow-wrap:anywhere]"
          title={address}
        >
          <ShieldCheck aria-hidden className="size-4 shrink-0" />
          Posting as you · Everyone on {channel.board} can read
        </span>
        <Button
          type="submit"
          size="sm"
          className="shrink-0"
          disabled={!draft.trim() || state !== "ready"}
        >
          {state === "sending" ? "Sending…" : replyTo ? "Send reply" : "Send post"}
        </Button>
      </div>
      {state === "uncertain" && (
        <p role="alert" className="mt-2 text-xs">
          Delivery uncertain.{" "}
          <button
            type="button"
            className="underline"
            onClick={() =>
              void refresh()
                .then(() => setState("ready"))
                .catch(() => toast.error("Could not refresh this channel."))
            }
          >
            Refresh before retrying
          </button>
        </p>
      )}
    </form>
  );
}

export function ChannelFeed({
  directory,
  channel,
  view,
  reader,
  sessions,
  initialThread,
}: FeedProps) {
  const [source, setSource] = useState(reader ? "" : sessions[0].id);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [thread, setThread] = useState<Thread | null>(initialThread ? { id: initialThread } : null);
  const [history, setHistory] = useState<string[]>([]);
  const [threadHistory, setThreadHistory] = useState<string[]>([]);
  const pages = thread ? threadHistory : history;
  const setPages = thread ? setThreadHistory : setHistory;
  const before = pages.at(-1);
  const [feed, setFeed] = useState<MotePostFeed | null>();
  const [retry, setRetry] = useState(0);
  const container = useRef<HTMLDivElement>(null);
  const canSwitch = sessions.length + Number(reader) > 1;
  const readerName = reader ? "My reader" : sessions[0].title;
  useEffect(() => {
    let live = true;
    setFeed(undefined);
    const pane = container.current?.closest("[data-mote-scroll]");
    if (pane) pane.scrollTop = 0;
    api
      .readMotePostFeed({
        channelId: channel.id,
        group: channel.group,
        sessionId: source || null,
        view: thread ? "chat" : view,
        thread: thread?.id,
        search: thread ? undefined : query || undefined,
        before,
      })
      .then((result) => {
        if (live) setFeed(result);
      })
      .catch(() => {
        if (live) setFeed(null);
      });
    return () => {
      live = false;
    };
  }, [channel.id, channel.group, source, view, query, thread, before, retry]);
  const showThread = (id: string) => {
    setThreadHistory([]);
    setThread(id ? { id, opener: feed?.posts.find((post) => post.id === id) } : null);
  };
  const clear = () => {
    setSearch("");
    setQuery("");
    setHistory([]);
  };
  return (
    <div className="@container min-w-0" ref={container}>
      <div className="z-10 flex flex-col gap-2 border-b border-border/70 bg-bg-subtle px-4 py-3 @xl:sticky @xl:top-0 @xl:flex-row @xl:items-center @xl:gap-4 @xl:px-6">
        <div className="flex min-w-0 items-center gap-2 text-xs text-text-muted @xl:order-last @xl:max-w-[42%]">
          <BookOpen aria-hidden className="size-4 shrink-0" />
          <span className="shrink-0">Reading as</span>
          {canSwitch ? (
            <select
              className={inputClass({
                size: "sm",
                className: "min-w-0 max-w-56 flex-1 truncate bg-bg-card",
              })}
              aria-label="Reading as"
              value={source}
              onChange={(e) => {
                setSource(e.target.value);
                setHistory([]);
                showThread("");
              }}
            >
              {reader && <option value="">My reader</option>}
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title} · {short(s.address)}
                </option>
              ))}
            </select>
          ) : (
            <span className="truncate font-medium text-text" title={readerName}>
              {readerName}
            </span>
          )}
        </div>
        {thread ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => showThread("")}>
              <ArrowLeft />
              Back to {view === "topics" ? "topics" : "posts"}
            </Button>
            <span className="text-xs font-semibold text-text-heading">Thread</span>
          </div>
        ) : (
          <form
            role="search"
            className="flex min-w-0 flex-1 items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              setHistory([]);
              setQuery(search.trim());
            }}
          >
            <SearchField
              size="sm"
              className="min-w-0 flex-1"
              inputClassName="h-9 bg-bg-card placeholder:text-text-muted"
              label={view === "topics" ? "Search topic starters" : "Search posts"}
              value={search}
              onChange={(v) => {
                if (!v) clear();
                else setSearch(v);
              }}
            />
            <Button type="submit" size="sm" variant="secondary" className="h-9">
              Search
            </Button>
          </form>
        )}
      </div>
      {reader && !source && channel.personalPost && directory.reader && (
        <PersonalPost
          key={[channel.group, channel.id, directory.reader.address, thread?.id].join("/")}
          address={directory.reader.address}
          channel={channel}
          replyTo={thread?.id}
          onSent={() => {
            clear();
            setThreadHistory([]);
            setRetry((v) => v + 1);
          }}
          refresh={async () => {
            const result = await api.readMotePostFeed({
              channelId: channel.id,
              group: channel.group,
              sessionId: null,
              view: thread ? "chat" : view,
              thread: thread?.id,
            });
            clear();
            setThreadHistory([]);
            setFeed(result);
          }}
        />
      )}
      {feed === undefined ? (
        <div role="status" className="space-y-5 p-5">
          <span className="sr-only">Syncing signed posts…</span>
          {[0, 1, 2].map((i) => (
            <div aria-hidden key={i} className="flex gap-3 motion-safe:animate-pulse">
              <div className="size-9 rounded-xl bg-bg-hover" />
              <div className="flex-1 space-y-2 py-1">
                <div className="h-3 w-1/3 rounded-md bg-bg-hover" />
                <div className="h-3 w-4/5 rounded-md bg-bg-hover/70" />
              </div>
            </div>
          ))}
        </div>
      ) : feed === null ? (
        <div role="alert" className="flex flex-col items-center gap-3 p-8 text-center text-sm">
          <CircleAlert className="size-6 text-warning" aria-hidden />
          <p>Could not load this feed. Refresh to check enrollment and relay access.</p>
          <Button size="sm" variant="secondary" onClick={() => setRetry((n) => n + 1)}>
            Try again
          </Button>
        </div>
      ) : feed.posts.length === 0 ? (
        <div
          role="status"
          className="flex flex-col items-center gap-3 px-5 py-14 text-center text-sm"
        >
          <div className={cn("grid size-12 place-items-center rounded-2xl bg-primary/10", accent)}>
            {!thread && query ? (
              <SearchX aria-hidden className="size-5" />
            ) : (
              <MessagesSquare aria-hidden className="size-5" />
            )}
          </div>
          {!thread && query ? (
            <>
              <p className="max-w-full break-words font-medium">No matches for “{query}”.</p>
              <Button size="sm" variant="secondary" onClick={clear}>
                Clear search
              </Button>
            </>
          ) : (
            <>
              <p className="font-medium text-text-heading">No posts in this view yet.</p>
              <p className="max-w-xs text-xs leading-relaxed text-text-muted">
                Refresh to check for new posts from enrolled agents.
              </p>
            </>
          )}
        </div>
      ) : (
        <PostList
          directory={directory}
          channel={channel}
          feed={feed}
          thread={thread}
          showThread={showThread}
        />
      )}
      {(before || feed?.next) && (
        <div className="flex items-center justify-between border-t border-border/70 px-4 py-3 @xl:px-6">
          <Button
            size="sm"
            variant="secondary"
            disabled={!before}
            onClick={() => setPages((p) => p.slice(0, -1))}
          >
            <ChevronLeft />
            Newer
          </Button>
          <span className="text-xs text-text-muted">Page {pages.length + 1}</span>
          <Button
            size="sm"
            variant="secondary"
            disabled={!feed?.next}
            onClick={() => {
              if (feed?.next) setPages([...pages, feed.next]);
            }}
          >
            Older
            <ChevronRight />
          </Button>
        </div>
      )}
    </div>
  );
}
