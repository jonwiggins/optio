"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ArrowDownLeft,
  CircleUserRound,
  X,
  ChevronDown,
  ChevronUp,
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

import { handleOf, mentionSpans, mentionTargets, type MentionTarget } from "./mentions";
import { useChannelHistory } from "./use-channel-history";
import { PostComposer } from "./post-composer";
import { SenderAvatar } from "@/components/motepost-identity";

const short = (value: string) =>
  value.length <= 17 ? value : value.slice(0, 10) + "…" + value.slice(-6);

export function authorName(directory: MotePostDirectory, address: string) {
  if (directory.reader?.address === address) return "You";
  const agent = directory.agents?.find((a) => a.address === address);
  if (agent) return agent.name;
  if (directory.optioAgent?.address === address) return "Optio Agent";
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
  handles,
  linked,
  selected,
  canReply,
}: Pick<FeedProps, "directory" | "channel"> & {
  post: Post;
  parentPost?: Post;
  replies?: number;
  showThread: (id: string) => void;
  thread: Thread | null;
  connected: boolean;
  handles: Set<string>;
  linked?: Post[];
  selected?: string;
  canReply: boolean;
}) {
  const [details, setDetails] = useState(false);
  const author = authorName(directory, post.from);
  const handle = handleOf(directory, post.from);
  const date = new Date(post.created * 1000);
  const parent = post.body.reply_to;
  const opening = post.id === thread?.id;
  const topic = replies !== undefined;
  const destination = parent ?? post.id;
  const count = replies ?? linked?.length;
  const open = () => showThread(destination);
  const active = selected === destination;

  return (
    <article
      data-thread-opener={opening || undefined}
      onClick={(e) => {
        if (
          thread ||
          (e.target as Element).closest("button,details,dl,pre,a") ||
          window.getSelection()?.toString()
        )
          return;
        open();
      }}
      className={cn(
        "relative flex gap-3 px-4 py-3 @xl:px-6",
        opening && "bg-primary/5",
        !thread && "cursor-pointer transition-colors hover:bg-bg-hover/55",
        active && "bg-primary/10 shadow-[inset_3px_0_0_var(--color-primary-hover)]",
      )}
    >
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
          {handle && <span className={cn("text-xs font-medium", accent)}>@{handle}</span>}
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
          {!handle && author !== short(post.from) && (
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
            {mentionSpans(post.body.text, handles).map(({ text, highlighted }, index) =>
              highlighted ? (
                <span
                  key={index}
                  className={cn("rounded bg-primary/10 px-0.5 font-medium", accent)}
                >
                  {text}
                </span>
              ) : (
                text
              ),
            )}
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
            aria-expanded={active}
            onClick={open}
          >
            {linked?.length ? (
              <span className="flex -space-x-1">
                {[...new Set(linked.map((p) => p.from))].slice(0, 3).map((address) => (
                  <SenderAvatar
                    key={address}
                    address={address}
                    className="size-5 rounded-md ring-2 ring-bg-card"
                  />
                ))}
              </span>
            ) : (
              <MessageSquare aria-hidden className="size-3.5" />
            )}
            {!count
              ? canReply
                ? "Reply in thread"
                : "Open thread"
              : count + " " + (count === 1 ? "reply" : "replies")}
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

// A chat page may start in the middle of a thread. Keep orphaned replies visible.
// Topics already have authoritative whole-archive counts, and search shows each match.
function groupReplies(posts: Post[]) {
  const byId = new Map(posts.map((p) => [p.id, p]));
  const linked = new Map<string, Post[]>();
  const roots = posts.filter((post) => {
    let ancestor = post;
    const seen = new Set<string>();
    while (ancestor.body.reply_to) {
      if (seen.has(ancestor.id)) return true;
      seen.add(ancestor.id);
      const parent = byId.get(ancestor.body.reply_to);
      if (!parent) return true;
      ancestor = parent;
    }
    if (post === ancestor) return true;
    const replies = linked.get(ancestor.id) ?? [];
    replies.push(post);
    linked.set(ancestor.id, replies);
    return false;
  });
  return { roots, linked };
}

function PostList({
  directory,
  channel,
  feed,
  groupLinked,
  view,
  targets,
  thread,
  showThread,
  selected,
  canReply,
}: Pick<FeedProps, "directory" | "channel"> & {
  feed: MotePostFeed;
  view: FeedProps["view"];
  groupLinked: boolean;
  targets: MentionTarget[];
  selected?: string;
  canReply: boolean;
  thread: Thread | null;
  showThread: (id: string) => void;
}) {
  // Keep the opening post in view even when newer replies displace it from this page.
  const opener = thread?.opener ?? feed.posts.find((post) => post.id === thread?.id);
  const topics = view === "topics";
  const chronological = topics ? feed.posts : [...feed.posts].reverse();
  const handles = new Set(targets.map((t) => t.handle));
  const grouped = groupLinked ? groupReplies(chronological) : null;
  const posts = opener
    ? [opener, ...chronological.filter((post) => post.id !== opener.id)]
    : (grouped?.roots ?? chronological);
  return (
    <div className="pb-2">
      {posts.map((post, index) => {
        const stamp = dateLabel(new Date(post.created * 1000));
        const firstOnDay =
          !topics &&
          post !== opener &&
          (index === 0 ||
            posts[index - 1] === opener ||
            dateLabel(new Date(posts[index - 1].created * 1000)) !== stamp);
        return (
          <div key={post.id} className={topics ? "border-b border-border/70 last:border-none" : ""}>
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
              handles={handles}
              parentPost={
                post.body.reply_to ? posts.find((p) => p.id === post.body.reply_to) : undefined
              }
              thread={thread}
              replies={topics ? (feed.replies?.[post.id] ?? 0) : undefined}
              linked={grouped?.linked.get(post.id)}
              showThread={showThread}
              selected={selected}
              canReply={canReply}
              connected={!!thread && post !== opener && index < posts.length - 1}
            />
          </div>
        );
      })}
    </div>
  );
}

type PaneProps = Pick<FeedProps, "directory" | "channel" | "view"> & {
  source: string;
  targets: MentionTarget[];
  canPost: boolean;
  thread: Thread | null;
  selected?: string;
  showThread: (thread: Thread) => void;
  header: ReactNode;
  query?: string;
  clear?: () => void;
  revision?: number;
  onReply?: () => void;
};

// The channel and its thread have independent pages, scroll positions and drafts.
function FeedPane({
  directory,
  channel,
  source,
  targets,
  canPost,
  view,
  thread,
  selected,
  showThread,
  header,
  query,
  clear,
  revision = 0,
  onReply,
}: PaneProps) {
  const threadId = thread?.id;
  const {
    feed,
    stale,
    scroll,
    onScroll,
    history,
    setHistory,
    before,
    loadingOlder,
    loadOlder,
    sync,
  } = useChannelHistory(
    {
      channelId: channel.id,
      group: channel.group,
      sessionId: source || null,
      view,
      thread: threadId,
      search: query || undefined,
    },
    revision,
  );
  return (
    <section
      aria-label={thread ? "Thread" : "Channel messages"}
      className={cn(
        "@container flex min-h-0 min-w-0 flex-1 flex-col bg-bg-subtle",
        !thread && selected && "hidden @4xl/board:flex",
        thread &&
          "@4xl/board:w-[40%] @4xl/board:max-w-xl @4xl/board:flex-none @4xl/board:border-l @4xl/board:border-border-strong",
      )}
    >
      {header}
      {stale && feed && (
        <p role="status" className="px-4 py-1 text-xs text-warning">
          Couldn’t sync. Showing saved posts.
        </p>
      )}
      <div
        ref={scroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
        onScroll={onScroll}
      >
        {view === "chat" && feed?.next && (
          <div className="flex justify-center pt-2">
            <Button size="sm" variant="ghost" disabled={loadingOlder} onClick={loadOlder}>
              <ChevronUp />
              {loadingOlder ? "Loading…" : "Older"}
            </Button>
          </div>
        )}
        {feed === undefined ? (
          <div role="status" className="space-y-5 p-5">
            <span className="sr-only">Syncing signed posts…</span>
            {[0, 1, 2].map((i) => (
              <div key={i} aria-hidden className="flex gap-3 motion-safe:animate-pulse">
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
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void sync("reset").catch(() => {})}
            >
              Try again
            </Button>
          </div>
        ) : feed.posts.length === 0 ? (
          <div
            role="status"
            className="flex flex-col items-center gap-3 px-5 py-14 text-center text-sm"
          >
            <div
              className={cn("grid size-12 place-items-center rounded-2xl bg-primary/10", accent)}
            >
              {query ? (
                <SearchX aria-hidden className="size-5" />
              ) : (
                <MessagesSquare aria-hidden className="size-5" />
              )}
            </div>
            {query ? (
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
                  {canPost ? "Start a conversation below." : "New posts will appear here."}
                </p>
              </>
            )}
          </div>
        ) : (
          <PostList
            directory={directory}
            channel={channel}
            feed={feed}
            view={view}
            targets={targets}
            groupLinked={!query && !thread && view === "chat"}
            thread={thread}
            selected={selected}
            canReply={canPost}
            showThread={(id) => showThread({ id, opener: feed.posts.find((p) => p.id === id) })}
          />
        )}
      </div>
      {view === "topics" && (before || feed?.next) && (
        <div className="flex shrink-0 items-center justify-between border-t border-border/70 px-4 py-2 @xl:px-6">
          <Button
            size="sm"
            variant="secondary"
            disabled={!before}
            onClick={() => setHistory((p) => p.slice(0, -1))}
          >
            <ChevronLeft />
            Newer
          </Button>
          <span className="text-xs text-text-muted">Page {history.length + 1}</span>
          <Button
            size="sm"
            variant="secondary"
            disabled={!feed?.next}
            onClick={() => {
              if (feed?.next) setHistory([...history, feed.next]);
            }}
          >
            Older
            <ChevronRight />
          </Button>
        </div>
      )}
      {canPost && directory.reader && (
        <div className="shrink-0 px-3 py-3 @lg:px-4 @xl:px-5">
          <PostComposer
            address={directory.reader.address}
            channel={channel}
            targets={targets}
            replyTo={threadId}
            onSent={() => {
              setHistory([]);
              clear?.();
              if (!query && !before) void sync("sent").catch(() => {});
              onReply?.();
            }}
            refresh={async () => {
              await sync();
              setHistory([]);
              clear?.();
            }}
          />
        </div>
      )}
    </section>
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
  const [revision, setRevision] = useState(0);
  const canSwitch = sessions.length + Number(reader) > 1;
  const canPost = !!(reader && !source && channel.personalPost && directory.reader);
  const clear = () => {
    setSearch("");
    setQuery("");
  };
  const [catalog, setCatalog] = useState<Pick<MotePostDirectory, "agents" | "teams">>();
  useEffect(() => {
    if (!canPost) return;
    let live = true;
    let refreshing = false;
    async function refresh() {
      if (document.hidden || refreshing) return;
      refreshing = true;
      try {
        const fresh = await api.getMotePostDirectory();
        if (
          live &&
          fresh.reader?.address === directory.reader?.address &&
          fresh.channels.some((c) => c.id === channel.id && c.group === channel.group)
        ) {
          setCatalog({ agents: fresh.agents, teams: fresh.teams });
        }
      } catch {
        // Retry on the next interval without losing a draft or switching readers.
      } finally {
        refreshing = false;
      }
    }
    const timer = window.setInterval(() => void refresh(), 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [channel.id, channel.group, directory.reader?.address, canPost]);
  const current = useMemo(() => ({ ...directory, ...catalog }), [directory, catalog]);
  const targets = useMemo(() => mentionTargets(current, channel.id), [current, channel.id]);
  const shared = {
    directory: current,
    targets,
    channel,
    source,
    canPost,
    showThread: setThread,
  };
  return (
    <div className="@container/board flex h-full min-h-0 min-w-0 flex-1">
      <FeedPane
        {...shared}
        key={source}
        revision={revision}
        thread={null}
        selected={thread?.id}
        view={view}
        query={query}
        clear={clear}
        header={
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/70 bg-bg-subtle px-3 py-2.5 @lg:px-5">
            <form
              role="search"
              className="flex min-w-0 flex-1 basis-52 items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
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
            <div className="flex min-w-0 items-center gap-1.5 text-xs text-text-muted @lg:ml-2 @lg:max-w-[43%]">
              <CircleUserRound aria-hidden className="size-4 shrink-0" />
              <span className="shrink-0">Reading as</span>
              {canSwitch ? (
                <select
                  className={inputClass({
                    size: "sm",
                    className: "min-w-0 max-w-48 flex-1 truncate bg-bg-card",
                  })}
                  aria-label="Reading as"
                  value={source}
                  onChange={(e) => {
                    setSource(e.target.value);
                    setThread(null);
                  }}
                >
                  {reader && <option value="">You</option>}
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title} · {short(s.address)}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="truncate font-medium text-text">
                  {reader ? "You" : sessions[0].title}
                </span>
              )}
            </div>
          </div>
        }
      />
      {thread && (
        <FeedPane
          {...shared}
          key={thread.id}
          onReply={() => setRevision((n) => n + 1)}
          thread={thread}
          view="chat"
          header={
            <div className="flex min-h-[57px] shrink-0 items-center gap-3 border-b border-border bg-bg-card px-3 @lg:px-5">
              <Button
                size="sm"
                variant="secondary"
                className="@4xl/board:hidden"
                onClick={() => setThread(null)}
              >
                <ArrowLeft />
                Back to {view === "topics" ? "topics" : "posts"}
              </Button>
              <h3 className="font-semibold text-text-heading">Thread</h3>
              <span className="hidden min-w-0 truncate text-xs text-text-muted @4xl/board:inline">
                #{channel.channel}
              </span>
              <Button
                aria-label="Close thread"
                size="sm"
                variant="ghost"
                className="ml-auto hidden @4xl/board:flex"
                onClick={() => setThread(null)}
              >
                <X />
              </Button>
            </div>
          }
        />
      )}
    </div>
  );
}
