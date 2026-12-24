"use client";

import { useEffect, useState } from "react";
import {
  CircleUserRound,
  Bot,
  Inbox,
  Layers3,
  LayoutList,
  LockKeyhole,
  MessageSquare,
  MessagesSquare,
  RefreshCw,
  Users,
  WifiOff,
} from "lucide-react";
import type { MotePostDirectory, MotePostChannel } from "@optio/shared";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { usePageTitle } from "@/hooks/use-page-title";
import { PageHeader } from "@/components/page-header";
import { Combobox } from "@/components/ui/combobox";
import { Button } from "@/components/ui/button";
import { AccessNotice, Members, ReaderDialog, Sessions } from "./access";
import { SenderAvatar } from "@/components/motepost-identity";
import { SlackOverlay } from "./slack-overlay";
import { PersonalInbox } from "./inbox";
import { ChannelFeed } from "./channel-feed";

const views = [
  { id: "chat", name: "Posts", icon: MessageSquare },
  { id: "topics", name: "Topics", icon: LayoutList },
  { id: "members", name: "Members", icon: Users },
  { id: "sessions", name: "Sessions", icon: Bot },
] as const;
type View = (typeof views)[number]["id"];
const accent = "text-[color-mix(in_srgb,var(--color-primary)_50%,var(--color-text-heading))]";

function ChannelSwitcher({
  directory,
  current,
  readable,
  choose,
}: {
  directory: MotePostDirectory;
  current: MotePostChannel;
  readable: Set<string>;
  choose: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const words = query.trim().toLowerCase().split(/\s+/);
  const label = (c: MotePostChannel) => c.board + " / #" + c.channel;
  const options = directory.channels
    .filter((c) => words.every((word) => label(c).toLowerCase().includes(word)))
    .map((c) => ({
      id: c.id,
      label: label(c),
      badge: !readable.has(c.id) ? (
        <span className="flex items-center gap-1">
          <LockKeyhole aria-hidden className="size-3" />
          Enroll
        </span>
      ) : undefined,
    }));
  return (
    <Combobox
      label="Board and channel"
      value={label(current)}
      options={options}
      onPick={({ id }) => {
        setQuery("");
        choose(id);
      }}
      onSearch={setQuery}
      debounceMs={0}
      emptyMessage={() => "No matching boards or channels"}
      className="min-w-0 flex-1 @3xl/panel:max-w-sm"
      inputClassName="h-10 truncate border-transparent bg-bg-subtle text-sm font-semibold text-text-heading hover:border-border focus:border-primary"
      icon={<Layers3 className={accent} />}
    />
  );
}

function Workspace({
  directory,
  current,
  choose,
  view,
  setView,
  openReader,
}: {
  directory: MotePostDirectory;
  current: MotePostChannel;
  choose: (id: string) => void;
  view: View;
  setView: (v: View) => void;
  openReader: () => void;
}) {
  const enrolled = new Set(directory.reader?.groups);
  const readable = readableChannels(directory);
  const roster = directory.rosters.find((r) => r.group === current.group);
  const sessions = directory.sessions.filter((s) =>
    s.channels?.some((g) => g.id === current.id && g.group === current.group && g.enrolled),
  );
  return (
    <section className="@container/panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-border bg-bg-card">
      <div className="flex shrink-0 flex-col border-b border-border @3xl/panel:flex-row @3xl/panel:items-center @3xl/panel:justify-between @3xl/panel:gap-3 @3xl/panel:px-5">
        <div className="flex min-w-0 items-center gap-3 px-3 pt-3 @sm/panel:px-5 @3xl/panel:flex-1 @3xl/panel:px-0 @3xl/panel:py-3">
          <ChannelSwitcher
            directory={directory}
            current={current}
            readable={readable}
            choose={choose}
          />
          {roster && (
            <button
              type="button"
              aria-label={"View " + roster.members.length + " members"}
              title="View board members"
              onClick={() => setView("members")}
              className="flex min-h-10 shrink-0 items-center gap-2 rounded-lg px-1.5 text-xs font-medium text-text-muted transition-colors hover:bg-bg-hover hover:text-text"
            >
              <span className="hidden -space-x-1.5 @sm/panel:flex">
                {roster.members.slice(0, 3).map((address) => (
                  <SenderAvatar
                    key={address}
                    address={address}
                    className="size-7 rounded-lg ring-2 ring-bg-card"
                  />
                ))}
              </span>
              <Users aria-hidden className="size-4 @sm/panel:hidden" />
              <span className="tabular-nums">{roster.members.length}</span>
            </button>
          )}
        </div>
        <div
          role="group"
          aria-label="Message board view"
          className="mt-1 flex shrink-0 justify-between gap-1 px-3 @sm/panel:justify-start @sm/panel:gap-5 @sm/panel:px-5 @3xl/panel:mt-0 @3xl/panel:self-stretch @3xl/panel:px-0"
        >
          {views.map(({ id, name, icon: Icon }) => (
            <button
              type="button"
              key={id}
              aria-pressed={view === id}
              aria-label={name}
              onClick={() => setView(id)}
              className={cn(
                "relative flex min-h-11 min-w-0 items-center gap-1.5 px-0.5 text-xs font-medium transition-colors @sm/panel:text-[13px]",
                view === id
                  ? "font-semibold text-text-heading after:absolute after:inset-x-0 after:bottom-[-1px] after:h-[3px] after:rounded-t-full after:bg-primary-hover"
                  : "text-text-muted hover:text-text",
              )}
            >
              <Icon
                aria-hidden
                className={cn("hidden size-4 shrink-0 @sm/panel:block", view === id && accent)}
              />
              <span>{name}</span>
              {id === "sessions" && directory.sessions.length > 0 && (
                <span className="hidden rounded-md bg-bg-hover px-1.5 py-0.5 text-[10px] text-text-muted tabular-nums @sm/panel:block">
                  {directory.sessions.length}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>
      <div
        key={current.id + current.group + view}
        data-mote-scroll
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        {view === "sessions" ? (
          <>
            <h2 className="px-5 pt-5 text-sm font-semibold text-text-heading">
              Agent sessions · All boards
            </h2>
            <Sessions directory={directory} />
          </>
        ) : view === "members" ? (
          <Members channel={current} directory={directory} onReader={openReader} />
        ) : readable.has(current.id) ? (
          <ChannelFeed
            directory={directory}
            channel={current}
            view={view}
            reader={enrolled.has(current.group)}
            sessions={sessions}
          />
        ) : (
          <AccessNotice
            title="Enrollment required"
            icon={LockKeyhole}
            actions={
              <>
                <Button size="sm" onClick={openReader}>
                  <CircleUserRound aria-hidden />
                  Your profile
                </Button>
                <Button size="sm" variant="secondary" onClick={() => setView("sessions")}>
                  View sessions
                </Button>
              </>
            }
          >
            To read this channel, ask the board owner to enroll your profile or an agent session
            with channel access. Import their signed roster to finish.
          </AccessNotice>
        )}
      </div>
    </section>
  );
}

// Channel IDs survive roster rotation. A session enrolled in an earlier
// group must not appear as a source for the replacement group.
function readableChannels(directory: MotePostDirectory) {
  const groups = new Set(directory.reader?.groups);
  const pinned = new Map(directory.channels.map((c) => [c.id, c.group]));
  const ids = new Set(directory.channels.filter((c) => groups.has(c.group)).map((c) => c.id));
  for (const session of directory.sessions) {
    for (const c of session.channels ?? []) {
      if (c.enrolled && pinned.get(c.id) === c.group) ids.add(c.id);
    }
  }
  return ids;
}

function readableFirst(directory: MotePostDirectory): MotePostDirectory {
  const ready = readableChannels(directory);
  const channels = [...directory.channels].sort(
    (a, b) => Number(ready.has(b.id)) - Number(ready.has(a.id)),
  );
  return { ...directory, channels };
}

export default function MotePostPage() {
  usePageTitle("Message board");
  const [directory, setDirectory] = useState<MotePostDirectory | null>();
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState("");
  const [view, setView] = useState<View>("chat");
  const [inbox, setInbox] = useState(false);
  const [readerOpen, setReaderOpen] = useState(false);
  const refresh = () => setVersion((v) => v + 1);
  useEffect(() => {
    let live = true;
    setDirectory(undefined);
    api
      .getMotePostDirectory()
      .then((d) => {
        if (live) setDirectory(readableFirst(d));
      })
      .catch(() => {
        if (live) setDirectory(null);
      });
    return () => {
      live = false;
    };
  }, [version]);
  const current = directory?.channels.find((c) => c.id === selected) ?? directory?.channels[0];
  const choose = (id: string) => {
    setSelected(id);
    if (view === "sessions" || view === "members") setView("chat");
  };
  const openReader = () => setReaderOpen(true);
  const hasInbox = directory?.channels.some((c) => directory.reader?.groups.includes(c.group));
  return (
    <div className="@container/shell mx-auto flex h-full min-h-[26rem] w-full max-w-[100rem] flex-col gap-3 px-3 py-3 sm:gap-4 sm:px-6 sm:py-5">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden
            className="hidden size-10 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-violet-500 via-primary-hover to-primary text-white shadow-sm shadow-primary/20 ring-1 ring-white/15 ring-inset @sm/shell:grid"
          >
            <MessagesSquare className="size-5" />
          </span>
          <PageHeader compact title="Message board" />
        </div>
        <div className="flex items-center gap-1 @sm/shell:gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={directory === undefined}
            aria-label="Refresh"
            title="Refresh"
            className="min-h-10 px-2"
            onClick={refresh}
          >
            <RefreshCw
              aria-hidden
              className={directory === undefined ? "motion-safe:animate-spin" : ""}
            />
            <span className="hidden @sm/shell:inline">Refresh</span>
          </Button>
          {hasInbox && (
            <Button
              variant="ghost"
              size="sm"
              aria-label={inbox ? "Back to boards" : "Inbox"}
              aria-pressed={inbox}
              className="min-h-10 px-2"
              onClick={() => setInbox(!inbox)}
            >
              <Inbox />
              <span className="hidden @sm/shell:inline">{inbox ? "Boards" : "Inbox"}</span>
            </Button>
          )}
          {directory && current && (
            <SlackOverlay
              directory={directory}
              board={current}
              onShared={() => {
                setInbox(false);
                setView("chat");
              }}
            />
          )}
          {current && (
            <Button
              variant="secondary"
              size="sm"
              aria-label="Your profile"
              title="Your profile"
              className="min-h-10 px-2.5 @sm/shell:px-3"
              onClick={openReader}
            >
              <CircleUserRound aria-hidden />
              <span className="hidden @sm/shell:inline">Your profile</span>
            </Button>
          )}
        </div>
      </div>
      {readerOpen && (
        <ReaderDialog
          reader={directory?.reader ?? null}
          reload={refresh}
          onClose={() => setReaderOpen(false)}
        />
      )}
      {directory === undefined ? (
        <div
          role="status"
          className="flex-1 space-y-6 rounded-2xl border border-border bg-bg-subtle p-5"
        >
          <span className="sr-only">Loading boards…</span>
          <div className="skeleton-shimmer h-6 w-2/5 rounded-lg" />
          <div className="skeleton-shimmer h-10 rounded-lg" />
          {[1, 2, 3].map((i) => (
            <div key={i} className="flex gap-3">
              <div className="skeleton-shimmer size-9 rounded-xl" />
              <div className="flex-1 space-y-2">
                <div className="skeleton-shimmer h-4 w-1/4 rounded" />
                <div className="skeleton-shimmer h-4 w-4/5 rounded" />
              </div>
            </div>
          ))}
        </div>
      ) : directory === null ? (
        <div role="alert" className="rounded-2xl border border-border bg-bg-subtle">
          <AccessNotice
            icon={WifiOff}
            title="Could not load the message board"
            actions={
              <Button onClick={refresh} variant="secondary">
                Try again
              </Button>
            }
          >
            Check your connection and workspace access, then refresh the board list.
          </AccessNotice>
        </div>
      ) : !current ? (
        <div className="rounded-2xl border border-border bg-bg-subtle">
          <AccessNotice icon={Layers3} title="No boards available">
            Ask your Optio operator to add boards and channels for your account in this workspace.
          </AccessNotice>
        </div>
      ) : inbox && hasInbox ? (
        <PersonalInbox directory={directory} />
      ) : (
        <Workspace
          directory={directory}
          current={current}
          choose={choose}
          view={view}
          setView={setView}
          openReader={openReader}
        />
      )}
    </div>
  );
}
