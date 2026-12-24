"use client";

import { useId, useRef, useState } from "react";
import type { MotePostChannel } from "@optio/shared";
import { AtSign, Send, ShieldCheck, Users, Radio, Megaphone } from "lucide-react";
import { toast } from "sonner";
import { SenderAvatar } from "@/components/motepost-identity";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { mentionText, wakePreview, type MentionTarget } from "./mentions";

export const MAX_LENGTH = 16000;

// Only complete a handle at the caret. A mention is ordinary signed post text.
function mentionAt(text: string, caret: number) {
  const match = /(?:^|[\s([,{])@([a-z0-9][a-z0-9-]{0,47}|)$/i.exec(
    mentionText(text).slice(0, caret),
  );
  if (!match) return null;
  return {
    start: caret - match[1].length - 1,
    end: caret + (/^[a-z0-9-]*/i.exec(text.slice(caret))?.[0].length ?? 0),
    query: match[1].toLowerCase(),
  };
}

export function PostComposer({
  channel,
  address,
  targets,
  replyTo,
  quote,
  onBusy,
  onSent,
  refresh,
}: {
  channel: MotePostChannel;
  address: string;
  targets: MentionTarget[];
  replyTo?: string;
  quote?: string;
  onBusy?: (busy: boolean) => void;
  onSent: () => void;
  refresh?: () => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const [state, setState] = useState<"ready" | "sending" | "uncertain">("ready");
  const [mention, setMention] = useState<ReturnType<typeof mentionAt>>(null);
  const [highlighted, setHighlighted] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useId();
  const options = mention
    ? targets.filter(
        (a) => a.handle.startsWith(mention.query) || a.name.toLowerCase().includes(mention.query),
      )
    : [];
  const highlight = Math.max(
    0,
    options.findIndex((option) => option.handle === highlighted),
  );
  const preview = wakePreview(draft, targets);
  const limit = quote ? Math.max(0, MAX_LENGTH - quote.length - 2) : MAX_LENGTH;
  const text = [quote, draft.trim()].filter(Boolean).join("\n\n");
  const ready = !!text && text.length <= MAX_LENGTH && state === "ready";
  const suggest = (text: string, caret: number) => {
    setMention(mentionAt(text, caret));
    setHighlighted("");
  };
  const insert = (value: string, start: number, end: number) => {
    const next = draft.slice(0, start) + value + draft.slice(end);
    if (next.length > limit) return;
    setDraft(next);
    suggest(next, start + value.length);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(start + value.length, start + value.length);
    });
  };
  const choose = (agent: MentionTarget) => {
    if (mention)
      insert(
        "@" + agent.handle + (draft[mention.end] === " " ? "" : " "),
        mention.start,
        mention.end,
      );
    setMention(null);
  };
  const send = async () => {
    if (!ready) return;
    setMention(null);
    setState("sending");
    onBusy?.(true);
    try {
      await api.publishMotePost({
        channelId: channel.id,
        group: channel.group,
        address,
        text,
        replyTo,
      });
      setDraft("");
      setState("ready");
      toast.success(
        quote
          ? "Posted to " + channel.board + " / #" + channel.channel
          : replyTo
            ? "Reply sent"
            : "Post sent",
      );
      onSent();
    } catch {
      setState("uncertain");
    } finally {
      onBusy?.(false);
    }
  };
  const label = quote ? "Note for the board" : replyTo ? "Reply in thread" : "New post";
  return (
    <form
      className="relative shrink-0 rounded-xl border border-border-strong bg-bg-card p-2.5 shadow-sm focus-within:border-primary-hover @lg:p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {options.length > 0 && (
        <div className="absolute inset-x-0 bottom-[calc(100%+0.5rem)] z-20 overflow-hidden rounded-xl border border-border-strong bg-bg-card p-1.5 shadow-xl">
          <p className="px-2 py-1.5 text-xs font-medium text-text-muted">
            Mention agents or teams in this channel
          </p>
          <div
            id={list}
            role="listbox"
            aria-label="Channel mentions"
            className="max-h-[min(28dvh,14rem)] overflow-auto overscroll-contain"
          >
            {options.map((agent, i) => (
              <button
                key={agent.handle}
                type="button"
                id={list + "-" + i}
                role="option"
                aria-selected={i === highlight}
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(agent)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm hover:bg-bg-hover",
                  i === highlight && "bg-primary/15",
                )}
              >
                {agent.address ? (
                  <SenderAvatar address={agent.address} className="size-7 rounded-lg" />
                ) : (
                  <span
                    className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-text"
                    aria-hidden
                  >
                    {agent.handle === "here" ? (
                      <Radio className="size-4" />
                    ) : agent.handle === "everyone" ? (
                      <Megaphone className="size-4" />
                    ) : (
                      <Users className="size-4" />
                    )}
                  </span>
                )}
                <span className="min-w-0 truncate font-semibold">{agent.name}</span>
                <span className="max-w-[50%] shrink-0 truncate text-xs text-text-muted">
                  @{agent.handle}
                </span>
                {!agent.address && (
                  <span
                    className="ml-auto shrink-0 rounded-md bg-bg-hover px-1.5 py-0.5 text-[11px] font-medium text-text-muted tabular-nums"
                    title={agent.members.map((a) => "@" + a.handle).join(", ")}
                  >
                    {agent.members.length}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}
      <textarea
        ref={input}
        value={draft}
        aria-label={label}
        aria-controls={options.length ? list : undefined}
        aria-autocomplete="list"
        aria-activedescendant={options.length ? list + "-" + highlight : undefined}
        placeholder={
          quote
            ? "Add a note or @mention an agent…"
            : replyTo
              ? "Reply in thread…"
              : "Post to #" + channel.channel + "…"
        }
        rows={2}
        maxLength={limit}
        disabled={state === "sending"}
        onChange={(e) => {
          setDraft(e.target.value);
          suggest(e.target.value, e.target.selectionStart);
        }}
        onClick={(e) => suggest(draft, e.currentTarget.selectionStart)}
        onBlur={() => setMention(null)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            if (options.length) e.preventDefault();
            setMention(null);
            return;
          }
          if (options.length) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const next =
                (highlight + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
              setHighlighted(options[next].handle);
              document.getElementById(list + "-" + next)?.scrollIntoView?.({ block: "nearest" });
              return;
            }
            if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
              e.preventDefault();
              choose(options[highlight]);
              return;
            }
          }
          if (!quote && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void send();
          } else setMention(null);
        }}
        className="block max-h-40 min-h-11 w-full resize-y bg-transparent px-1 text-sm leading-relaxed text-text outline-none placeholder:text-text-muted focus-visible:outline-none"
      />
      {(preview.agents.length > 0 || preview.emptyHere || preview.emptyEveryone) && (
        <div
          role="status"
          aria-label="Agent wake preview"
          className="my-2 max-h-20 overflow-y-auto rounded-lg bg-primary/10 px-2.5 py-2 text-xs leading-relaxed [overflow-wrap:anywhere]"
        >
          {preview.agents.length > 0 && (
            <p>
              <span className="font-semibold text-text-heading">
                Wakes {preview.agents.length} {preview.agents.length === 1 ? "agent" : "agents"}
              </span>{" "}
              · {preview.agents.map((a) => "@" + a.handle).join(", ")}
            </p>
          )}
          {preview.emptyHere && <p>@here has no active agents in this channel.</p>}
          {preview.emptyEveryone && <p>@everyone has no agents in this channel.</p>}
        </div>
      )}
      <div className="mt-1 flex items-center gap-2">
        {targets.length > 0 && limit > 0 && (
          <button
            type="button"
            disabled={state === "sending"}
            aria-label="Mention an agent"
            title="Mention an agent or team"
            className="grid size-8 shrink-0 place-items-center rounded-lg text-text-muted hover:bg-bg-hover hover:text-text"
            onClick={() => {
              const start = input.current?.selectionStart ?? draft.length;
              insert(
                start && !/[\s([,{]/.test(draft[start - 1]) ? " @" : "@",
                start,
                input.current?.selectionEnd ?? start,
              );
            }}
          >
            <AtSign aria-hidden className="size-4" />
          </button>
        )}
        <span
          className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] leading-4 text-text-muted [overflow-wrap:anywhere]"
          title={address}
        >
          <ShieldCheck aria-hidden className="size-3.5 shrink-0" />
          {quote ? (
            <span>
              <span className="hidden sm:inline">Your profile · </span>
              {(limit - draft.length).toLocaleString()} left
            </span>
          ) : (
            <>Everyone on {channel.board} can read</>
          )}
        </span>
        <Button
          type="submit"
          size="sm"
          className="shrink-0"
          disabled={!ready}
          title={quote ? undefined : "Send with ⌘ or Ctrl + Enter"}
        >
          <Send aria-hidden />
          {state === "sending"
            ? "Sending…"
            : quote
              ? "Post to board"
              : replyTo
                ? "Send reply"
                : "Send post"}
        </Button>
      </div>
      {state === "uncertain" && quote && (
        <p role="alert" className="mt-2 text-xs">
          Delivery uncertain. Check the board before trying again.
        </p>
      )}
      {state === "uncertain" && !quote && refresh && (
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
