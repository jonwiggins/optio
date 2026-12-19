"use client";

import { MessagesSquare, Terminal, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SessionView } from "./session-view";

export function SessionViews<T extends string>({
  view,
  onChange,
  options,
  compact,
  className,
  radio = false,
}: {
  view: T;
  onChange: (view: T) => void;
  options: { value: T; icon: LucideIcon; label: string; title?: string }[];
  compact?: boolean;
  className?: string;
  radio?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex max-w-full items-center p-0.5 rounded-lg bg-bg border border-border/70",
        className,
      )}
      role={radio ? "radiogroup" : "group"}
      aria-label="Session view"
    >
      {options.map(({ value, icon: Icon, label, title }) => (
        <button
          key={value}
          type="button"
          {...(radio
            ? { role: "radio", "aria-checked": view === value }
            : { "aria-pressed": view === value })}
          aria-label={label}
          title={title ?? label}
          onClick={() => onChange(value)}
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors",
            view === value
              ? "bg-primary/15 text-primary shadow-sm"
              : "text-text-muted hover:text-text hover:bg-bg-hover/50",
          )}
        >
          <Icon className="size-3.5 shrink-0" />
          <span className={cn("truncate", compact && "hidden @xl:inline")}>{label}</span>
        </button>
      ))}
    </div>
  );
}

export function SessionViewToggle(props: {
  view: SessionView;
  onChange: (view: SessionView) => void;
  className?: string;
  compact?: boolean;
}) {
  return (
    <SessionViews<SessionView>
      {...props}
      radio
      options={[
        {
          value: "transcript",
          icon: MessagesSquare,
          label: "Chat",
          title: "The conversation — read it and reply",
        },
        { value: "screen", icon: Terminal, label: "Terminal", title: "The terminal, as it runs" },
      ]}
    />
  );
}
