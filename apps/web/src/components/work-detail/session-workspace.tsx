"use client";

import { useState, type ReactNode, type ComponentProps } from "react";
import Link from "next/link";
import { ArrowLeft, PanelLeftOpen, Server, Laptop } from "lucide-react";
import { useRailStore } from "../local/rail-store";
import { StateBadge } from "../state-badge";
import { WorkSwitcher } from "./work-switcher";
import { PaneControls } from "./pane-controls";
import { TeamButton } from "../agent-team";

export function SessionWorkspace({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div
      className="@container flex h-full min-h-0 min-w-0 flex-col"
      data-session-workspace=""
      data-testid={testId}
    >
      {children}
    </div>
  );
}

export function SessionHeader({
  identity,
  location,
  controls,
  footer,
  primary = true,
  backHref = "/work",
  testId,
  workId,
}: {
  identity: ReactNode;
  location: ReactNode;
  controls: ReactNode;
  footer?: ReactNode;
  primary?: boolean;
  backHref?: string;
  testId?: string;
  /** The work the page is about, for its agent team. */
  workId?: string;
}) {
  const collapsed = useRailStore((s) => s.collapsed);
  return (
    <header
      className="shrink-0 border-b border-border/70 bg-bg-card/40"
      data-session-header=""
      data-testid={testId}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_fit-content(65%)] items-center gap-x-3 gap-y-1.5 px-3 py-1.5 @xl:px-4">
        <div className="col-span-2 flex min-w-0 items-center gap-1.5 @4xl:col-span-1">
          {primary && (
            <>
              {collapsed && (
                <button
                  type="button"
                  aria-label="Show sessions"
                  title="Show sessions (⌃⇧B)"
                  onClick={() => useRailStore.getState().setCollapsed(false)}
                  className="hidden rounded-lg p-2 text-text-muted hover:bg-bg-hover hover:text-text md:inline-flex"
                >
                  <PanelLeftOpen className="size-4" />
                </button>
              )}
              <Link
                href={backHref}
                className="shrink-0 rounded-lg p-2 text-text-muted hover:bg-bg-hover hover:text-text"
                title="Back to Work"
                aria-label="Back to Work"
              >
                <ArrowLeft className="size-4" />
              </Link>
              <WorkSwitcher inSession />
            </>
          )}
          {identity}
        </div>
        <div className="col-span-2 row-start-2 flex min-w-0 items-center gap-3">{location}</div>
        <div
          className="col-span-2 row-start-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 @4xl:col-span-1 @4xl:col-start-2 @4xl:row-start-1"
          aria-label="Session controls"
        >
          {controls}
          <TeamButton id={workId} />
        </div>
      </div>
      {footer}
    </header>
  );
}

/** A run puts its own commands in the same slots as a standalone Local terminal. */
export function RunWorkspace({
  children,
  testId,
  workId,
  backHref,
  icon,
  title,
  subtitle,
  metaItems,
  extraBadges,
  rightSlot,
  actions,
  local,
  state,
  isStalled,
  prUrl,
  views,
}: {
  children: ReactNode;
  testId?: string;
  workId?: string;
  backHref?: string;
  icon: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  metaItems?: ReactNode[];
  extraBadges?: ReactNode;
  rightSlot?: ReactNode;
  actions?: ReactNode;
  local?: boolean;
  views?: ReactNode;
} & Partial<ComponentProps<typeof StateBadge>>) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const Location = local ? Laptop : Server;
  return (
    <SessionWorkspace testId={testId}>
      <SessionHeader
        backHref={backHref}
        workId={workId}
        identity={
          <>
            {icon}
            <h1
              className="min-w-0 truncate text-base font-semibold tracking-tight text-text-heading"
              title={typeof title === "string" ? title : undefined}
            >
              {title}
            </h1>
            {state && <StateBadge state={state} isStalled={isStalled} prUrl={prUrl} />}
          </>
        }
        location={
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-text-muted">
            <span className="inline-flex items-center gap-1">
              <Location className="size-3" />
              {local ? "Local" : "Optio pod"}
            </span>
            {subtitle && (
              <span className="inline-flex min-w-0 flex-wrap items-center gap-1 break-all">
                {subtitle}
              </span>
            )}
            {metaItems?.map(
              (item, i) =>
                item && (
                  <span key={i} className="inline-flex min-w-0 items-center gap-1 break-all">
                    {item}
                  </span>
                ),
            )}
            {extraBadges}
          </div>
        }
        controls={
          <>
            {views}
            <div ref={setSlot} className="max-w-full empty:hidden" />
            <div className="ml-auto flex max-w-full flex-wrap items-center gap-1">{rightSlot}</div>
          </>
        }
        footer={
          actions && (
            <div className="flex flex-wrap items-center gap-2 border-t border-border/50 px-3 py-1.5 @xl:px-4">
              {actions}
            </div>
          )
        }
      />
      <PaneControls.Provider value={slot}>{children}</PaneControls.Provider>
    </SessionWorkspace>
  );
}
