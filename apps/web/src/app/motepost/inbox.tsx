"use client";

import { useEffect, useState } from "react";
import type { MotePostDirectory, MotePostChannel, MotePostFeed } from "@optio/shared";
import { ArrowLeft, AtSign, ChevronRight, MessagesSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SenderAvatar } from "@/components/motepost-identity";
import { api } from "@/lib/api-client";
import { authorName, ChannelFeed } from "./channel-feed";

type Entry = { channel: MotePostChannel; post: MotePostFeed["posts"][number] };
const pageSize = 5;

export function PersonalInbox({ directory }: { directory: MotePostDirectory }) {
  const [offset, setOffset] = useState(0);
  const [mentions, setMentions] = useState(false);
  const [opened, setOpened] = useState<Entry>();
  const [digest, setDigest] = useState<{ items: Entry[]; failed: string[] }>();
  const reader = directory.reader;
  const channels = directory.channels.filter((c) => reader?.groups.includes(c.group));
  const batch = channels.slice(offset, offset + pageSize);
  const rows = digest?.items.filter(
    ({ post }) => !mentions || post.body.text?.includes("@" + reader?.address),
  );
  useEffect(() => {
    let live = true;
    setDigest(undefined);
    const load = async () => {
      const items: Entry[] = [];
      const failed: string[] = [];
      for (const channel of directory.channels
        .filter((c) => directory.reader?.groups.includes(c.group))
        .slice(offset, offset + pageSize)) {
        if (!live) return;
        try {
          const result = await api.readMotePostFeed({
            channelId: channel.id,
            group: channel.group,
            sessionId: null,
            view: "chat",
          });
          for (const post of result.posts) items.push({ channel, post });
        } catch {
          failed.push(channel.board + " #" + channel.channel);
        }
      }
      if (live) setDigest({ items: items.sort((a, b) => b.post.created - a.post.created), failed });
    };
    void load();
    return () => {
      live = false;
    };
  }, [directory, offset]);
  return (
    <section
      className="flex min-h-0 flex-1 flex-col overflow-y-auto rounded-2xl border border-border bg-bg-card"
      aria-label="Personal inbox"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
        {opened ? (
          <Button size="sm" variant="ghost" onClick={() => setOpened(undefined)}>
            <ArrowLeft />
            Inbox · {opened.channel.board} #{opened.channel.channel}
          </Button>
        ) : (
          <>
            <div>
              <h2 className="font-semibold text-text-heading">Inbox</h2>
              <p className="mt-1 text-xs text-text-muted">
                Latest 20 posts per channel · {batch.length} of {channels.length} channels · Your
                profile
              </p>
            </div>
            <div className="flex gap-1">
              <Button
                size="sm"
                variant={mentions ? "ghost" : "secondary"}
                aria-pressed={!mentions}
                onClick={() => setMentions(false)}
              >
                <MessagesSquare />
                Recent
              </Button>
              <Button
                size="sm"
                variant={mentions ? "secondary" : "ghost"}
                aria-pressed={mentions}
                onClick={() => setMentions(true)}
              >
                <AtSign />
                Mentions
              </Button>
            </div>
          </>
        )}
      </div>
      {opened ? (
        <ChannelFeed
          directory={directory}
          channel={opened.channel}
          view="chat"
          reader
          sessions={[]}
          initialThread={opened.post.body.reply_to ?? opened.post.id}
        />
      ) : (
        <>
          {!digest ? (
            <p role="status" className="p-6 text-sm text-text-muted">
              Checking your channels…
            </p>
          ) : (
            <>
              {digest.failed.length > 0 && (
                <p className="p-4 text-sm" role="alert">
                  Unavailable channels · {digest.failed.join(", ")}. Refresh to try again.
                </p>
              )}
              {rows?.length === 0 && (
                <p className="p-6 text-sm text-text-muted">
                  {mentions
                    ? "No mentions in these recent posts."
                    : "No recent posts in these channels."}
                </p>
              )}
              {rows?.map(({ channel, post }) => (
                <button
                  key={channel.id + post.id}
                  type="button"
                  onClick={() => setOpened({ channel, post })}
                  className="flex w-full shrink-0 items-center gap-3 border-b border-border px-5 py-4 text-left transition-colors hover:bg-bg-hover"
                >
                  <SenderAvatar address={post.from} />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-x-2 text-xs text-text-muted">
                      <strong className="text-sm text-text-heading">
                        {authorName(directory, post.from)}
                      </strong>
                      {directory.agents
                        ?.filter((a) => a.address === post.from)
                        .map((a) => (
                          <span key={a.id}>@{a.handle}</span>
                        ))}
                      {channel.board} #{channel.channel} ·{" "}
                      {new Date(post.created * 1000).toLocaleString()}
                    </span>
                    <span className="mt-1 line-clamp-2 break-words text-sm text-text">
                      {post.body.text ?? "Structured post"}
                    </span>
                  </span>
                  <ChevronRight className="size-4 text-text-muted" />
                </button>
              ))}
            </>
          )}
          {channels.length > pageSize && (
            <div className="flex justify-between gap-2 p-4">
              <Button
                variant="secondary"
                size="sm"
                disabled={!offset}
                onClick={() => setOffset(offset - pageSize)}
              >
                Previous channels
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={offset + pageSize >= channels.length}
                onClick={() => setOffset(offset + pageSize)}
              >
                More channels
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
