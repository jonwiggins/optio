"use client";

import type { CSSProperties, ReactNode, RefObject } from "react";
import { ArrowDown, Search, SlidersHorizontal, User } from "lucide-react";
import { AgentIcon } from "../brand-icon";
import { cn } from "@/lib/utils";
import { ChatDisplayControls } from "../local/chat-display-controls";
import { CHAT_WIDTH_PX, useChatDisplayStore } from "../local/chat-display-store";

/** Display primitives shared by Local transcripts, streamed logs and the agent inbox.
 * Each source still decides what it can send, search and export. */
export function ConversationToolbar({
  compact,
  children,
  search,
  onSearch,
  label = "Conversation",
  searchTitle = "Search conversation",
}: {
  compact?: boolean;
  children: ReactNode;
  search?: boolean;
  onSearch?: () => void;
  label?: string;
  searchTitle?: string;
}) {
  const controls = (
    <>
      {onSearch && (
        <button
          type="button"
          title={searchTitle}
          aria-label="Search conversation"
          aria-expanded={search}
          className="rounded p-1 text-text-muted hover:bg-bg-hover"
          onClick={(e) => {
            if (compact) e.currentTarget.closest("details")?.removeAttribute("open");
            onSearch();
          }}
        >
          <Search className="h-3.5 w-3.5" />
        </button>
      )}
      {children}
      <ChatDisplayControls className="ml-auto" />
    </>
  );
  if (compact)
    return (
      <details
        className="absolute right-3 top-2 z-20"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.currentTarget.open = false;
            e.currentTarget.querySelector("summary")?.focus();
          }
        }}
      >
        <summary
          aria-label="Chat display settings"
          title="Chat display settings"
          className="ml-auto flex h-6 w-6 cursor-pointer list-none items-center justify-center rounded-md border border-border/70 bg-bg-card text-text-muted hover:text-text [&::-webkit-details-marker]:hidden"
        >
          <SlidersHorizontal className="h-3 w-3" />
        </summary>
        <div className="mt-1 flex max-w-[calc(100vw-2rem)] flex-wrap items-center gap-2 rounded-lg border border-border bg-bg-card p-2 shadow-lg">
          {controls}
        </div>
      </details>
    );
  return (
    <div className="shrink-0 flex flex-wrap items-center gap-2 px-3 @xl:px-5 py-1.5 border-b border-border/40 bg-bg-card/15">
      <span className="hidden @md:inline text-[11px] font-medium text-text-muted">{label}</span>
      {controls}
    </div>
  );
}

export function ConversationColumn({
  children,
  style,
  compact,
  columnRef,
  testId,
}: {
  children: ReactNode;
  style: CSSProperties;
  compact?: boolean;
  columnRef?: RefObject<HTMLDivElement | null>;
  testId?: string;
}) {
  return (
    <div
      ref={columnRef}
      className={cn("mx-auto px-4 @xl:px-6 flex flex-col gap-5", compact ? "py-3" : "py-6")}
      style={style}
      data-testid={testId}
      data-conversation-column=""
    >
      {children}
    </div>
  );
}

export function LatestButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label="Scroll to latest message"
      onClick={onClick}
      className="absolute bottom-4 left-1/2 -translate-x-1/2 inline-flex items-center gap-1.5 rounded-full border border-primary/25 bg-bg-card px-3 py-2 text-xs font-medium text-primary shadow-lg hover:bg-bg-hover"
    >
      <ArrowDown className="h-3.5 w-3.5" />
      Latest
    </button>
  );
}

export function formatChatTime(at: string | null): string {
  if (!at) return "";
  const d = new Date(at);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function MessageRow({
  user = false,
  nested = false,
  runtime,
  at,
  label,
  status,
  children,
}: {
  user?: boolean;
  nested?: boolean;
  runtime?: string | null;
  at: string | null;
  label?: ReactNode;
  status?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex gap-3" data-role={user ? "user" : "assistant"}>
      {!nested && (
        <span
          aria-hidden="true"
          className={cn(
            "mt-1 shrink-0 w-7 h-7 rounded-lg flex items-center justify-center",
            user ? "bg-primary/10 text-primary" : "border border-border/70 bg-bg-card",
          )}
        >
          {user ? (
            <User className="w-3.5 h-3.5" />
          ) : (
            <AgentIcon runtime={runtime} colored className="size-4" />
          )}
        </span>
      )}
      <div
        className={cn(
          "min-w-0 flex-1",
          user
            ? "rounded-2xl rounded-tl-md bg-primary/5 border border-primary/15 px-4 py-3"
            : "py-1",
        )}
      >
        <div className="mb-2 flex flex-wrap items-center gap-2 text-[0.85em]">
          <span
            className={cn("font-medium break-all", user ? "text-primary" : "text-text-heading")}
          >
            {label ?? (user ? "You" : "Agent")}
          </span>
          <span
            className={cn("text-[0.9em] text-text-muted tabular-nums", user && "ml-auto")}
            title={at ? new Date(at).toLocaleString() : undefined}
          >
            {formatChatTime(at)}
          </span>
          {status}
        </div>
        {user ? (
          <div className="text-[1em] leading-relaxed whitespace-pre-wrap break-words text-text">
            {children}
          </div>
        ) : (
          children
        )}
      </div>
    </div>
  );
}

export function ComposerPanel({
  children,
  className,
  compact,
  testId,
  hint,
}: {
  children: ReactNode;
  className?: string;
  compact?: boolean;
  testId?: string;
  hint?: ReactNode;
}) {
  const width = useChatDisplayStore((s) => s.width);
  return (
    <div
      className={cn("shrink-0 border-t border-border/60 bg-bg-card/30", className)}
      data-testid={testId}
      data-composer-panel=""
    >
      <div
        className={cn("mx-auto flex flex-col gap-2 px-4 @xl:px-6", compact ? "py-2" : "py-3")}
        style={{ maxWidth: CHAT_WIDTH_PX[width] ?? "none" }}
      >
        {children}
        {hint && (
          <div className="hidden @md:flex justify-between gap-2 text-[10px] text-text-muted/70">
            <span>{hint}</span>
            <span>Enter to send · Shift + Enter for a new line</span>
          </div>
        )}
      </div>
    </div>
  );
}
