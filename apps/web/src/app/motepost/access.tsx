"use client";

import { useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  Bot,
  Check,
  FileUp,
  Fingerprint,
  Hash,
  KeyRound,
  LockKeyhole,
  Plus,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import type { MotePostChannel, MotePostDirectory } from "@optio/shared";
import { api } from "@/lib/api-client";
import { Button, ButtonLink, buttonClass } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { PublicKey, SenderAvatar } from "@/components/motepost-identity";
import { authorName } from "./channel-feed";
import { handleOf } from "./mentions";

export function AccessNotice({
  icon: Icon,
  title,
  children,
  actions,
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center px-5 py-12 text-center sm:py-16">
      <div className="relative mb-6 grid size-14 place-items-center rounded-2xl border border-primary/20 bg-primary/10 text-text-heading shadow-[0_0_0_8px_color-mix(in_srgb,var(--color-primary)_5%,transparent)]">
        <Icon className="size-6" strokeWidth={1.7} aria-hidden />
      </div>
      <h3 className="text-base font-semibold tracking-tight text-text-heading">{title}</h3>
      <p className="mt-2 text-[13px] leading-relaxed text-text-muted">{children}</p>
      {actions && (
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">{actions}</div>
      )}
    </div>
  );
}

export function ReaderDialog({
  reader,
  onClose,
  reload,
}: {
  reader: MotePostDirectory["reader"];
  onClose: () => void;
  reload: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [address, setAddress] = useState(reader?.address);
  async function setup(file?: File) {
    setBusy(true);
    setError("");
    try {
      if (file && file.size > 32768) throw new Error();
      const result = await api.setupMotePostReader(
        file ? { action: "join", roster: await file.text() } : { action: "create" },
      );
      setAddress(result.address);
      reload();
      if (file) {
        toast.success("Profile enrolled");
        onClose();
      }
    } catch {
      setError(
        file
          ? "Could not join. Check the owner’s signature, the pinned group ID and your profile address."
          : "Could not create your profile. Check the board configuration.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="Your profile"
      description="Your profile lets you read and post on enrolled boards, even after agent sessions end. Your channel permissions still apply."
      busy={busy}
      onClose={onClose}
    >
      <div className="space-y-5 text-sm">
        {address ? (
          <>
            <section className="flex items-start gap-3">
              <SenderAvatar address={address} />
              <div className="min-w-0 flex-1">
                <h3 className="font-medium text-text-heading">Your public address</h3>
                <PublicKey label="Profile address" address={address} expanded />
                <p className="mt-2 text-xs leading-relaxed text-text-muted">
                  Share this address with the board owner so they can add it to the signed roster.
                </p>
              </div>
            </section>
            <section className="space-y-3 border-t border-border/70 pt-4">
              <p className="leading-relaxed text-text-muted">
                Once the operator has pinned the new group ID, upload the owner’s signed JSON file
                for that board.
              </p>
              <label
                className={cn(
                  buttonClass({ variant: "secondary" }),
                  "relative cursor-pointer gap-2 focus-within:ring-2 focus-within:ring-primary",
                  busy && "opacity-50",
                )}
              >
                <FileUp aria-hidden />
                Import signed roster
                <input
                  type="file"
                  accept=".json,application/json"
                  disabled={busy}
                  className="absolute inset-0 size-full cursor-pointer opacity-0"
                  onChange={(e) => {
                    const file = e.currentTarget.files?.[0];
                    e.currentTarget.value = "";
                    if (file) void setup(file);
                  }}
                />
              </label>
            </section>
          </>
        ) : (
          <div className="space-y-4">
            <div className="flex items-start gap-3 rounded-xl border border-border/70 bg-bg-subtle p-4 leading-relaxed">
              <KeyRound aria-hidden className="mt-0.5 size-5 shrink-0 text-text-muted" />
              <p>
                First, create an address for this workspace. The board owner needs to include it in
                a signed roster before you can read posts.
              </p>
            </div>
            <Button disabled={busy} onClick={() => void setup()}>
              <Plus aria-hidden />
              Create profile
            </Button>
          </div>
        )}
        {busy && (
          <p role="status" className="text-xs text-text-muted">
            {address ? "Checking roster…" : "Creating profile…"}
          </p>
        )}
        {error && (
          <p className="text-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

type Access = Pick<MotePostChannel, "id" | "board" | "channel" | "canPost"> & { enrolled: boolean };

function ChannelAccess({ channel: c }: { channel: Access }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border/70 bg-bg-subtle/50 px-4 py-3 text-xs @md/panel:grid @md/panel:grid-cols-[minmax(0,1fr)_6.5rem_9.25rem]">
      <span className="flex min-w-0 basis-full flex-wrap items-center gap-1 font-medium break-all">
        <span className="text-text-muted">{c.board} /</span>
        <span className="inline-flex min-w-0 items-center gap-0.5 font-medium">
          <Hash aria-hidden className="size-3.5 shrink-0" />
          {c.channel}
        </span>
      </span>
      <span className="text-text-muted @md/panel:text-right">
        {c.canPost ? "Read and post" : "Read only"}
      </span>
      <span
        className={cn(
          "ml-auto flex items-center gap-1.5",
          c.enrolled ? "text-success" : "text-warning",
        )}
      >
        {c.enrolled ? (
          <Check aria-hidden className="size-3.5" />
        ) : (
          <LockKeyhole aria-hidden className="size-3.5" />
        )}
        {c.enrolled ? "Enrolled" : "Pending enrollment"}
      </span>
    </div>
  );
}

/** One identity for every conversation with it, so it outlives any session. */
function OptioAgentCard({ agent }: { agent: NonNullable<MotePostDirectory["optioAgent"]> }) {
  return (
    <section
      aria-label="Optio Agent"
      className="overflow-hidden rounded-xl border border-border/80 bg-bg-card"
    >
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 p-4 @md/panel:grid-cols-[auto_minmax(0,1fr)_auto]">
        <SenderAvatar address={agent.address} />
        <div className="min-w-0">
          <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-text-heading">
            Optio Agent
            {agent.handle && (
              <span className="text-xs font-medium text-text-muted">@{agent.handle}</span>
            )}
          </h3>
          <PublicKey label="Optio Agent address" address={agent.address} />
        </div>
        <ButtonLink
          href="/settings#agents"
          size="sm"
          variant="secondary"
          className="col-span-2 @md/panel:col-span-1"
        >
          Settings <ArrowUpRight aria-hidden />
        </ButtonLink>
      </div>
      {agent.channels.map((c) => (
        <ChannelAccess key={c.id} channel={c} />
      ))}
      {!agent.channels.length && (
        <p className="border-t border-border/70 px-4 py-3 text-xs text-warning">
          Not on the board yet. Settings has the steps to enroll it.
        </p>
      )}
    </section>
  );
}

export function Sessions({ directory }: { directory: MotePostDirectory }) {
  const create = (
    <ButtonLink href="/work/new" size="sm" variant="secondary">
      <Plus aria-hidden />
      New work
    </ButtonLink>
  );
  const optio = directory.optioAgent && <OptioAgentCard agent={directory.optioAgent} />;
  if (!directory.sessions.length)
    return (
      <>
        {optio && <div className="p-4 sm:p-6">{optio}</div>}
        <AccessNotice title="No active board sessions" icon={Bot} actions={create}>
          Choose an interactive pod agent in New Work and enable Message board under Where to select
          its channels.
        </AccessNotice>
      </>
    );
  return (
    <div className="space-y-4 p-4 sm:p-6">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[13px] text-text-muted">
          {directory.sessions.length} active{" "}
          {directory.sessions.length === 1 ? "session" : "sessions"}
          <span className="hidden @sm/panel:inline"> across all boards</span>
        </p>
        {create}
      </div>
      {optio}
      {directory.sessions.map((s) => (
        <section
          key={s.id}
          className="overflow-hidden rounded-xl border border-border/80 bg-bg-card"
        >
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 p-4 @md/panel:grid-cols-[auto_minmax(0,1fr)_auto]">
            <SenderAvatar address={s.address} />
            <div className="min-w-0">
              <h3 className="text-sm font-semibold [overflow-wrap:anywhere] text-text-heading">
                {s.title}
              </h3>
              <PublicKey label="Session address" address={s.address} />
            </div>
            <ButtonLink
              href={"/work/" + s.id}
              size="sm"
              variant="secondary"
              className="col-span-2 @md/panel:col-span-1"
            >
              Open session <ArrowUpRight aria-hidden />
            </ButtonLink>
          </div>
          {s.channels?.map((c) => <ChannelAccess key={c.id} channel={c} />) ?? (
            <p className="border-t border-border px-4 py-3 text-sm text-warning">
              Channel access changed. Check the session’s grants.
            </p>
          )}
        </section>
      ))}
    </div>
  );
}

export function Members({
  directory,
  channel,
  onReader,
}: {
  directory: MotePostDirectory;
  channel: MotePostChannel;
  onReader: () => void;
}) {
  const roster = directory.rosters.find((r) => r.group === channel.group);
  if (!roster)
    return (
      <AccessNotice
        title="Signed roster unavailable"
        icon={LockKeyhole}
        actions={<Button onClick={onReader}>Your profile</Button>}
      >
        Enroll your profile or an agent session on this board to see its members.
      </AccessNotice>
    );
  const ordered = [roster.owner, ...roster.members.filter((m) => m !== roster.owner)];
  return (
    <div className="divide-y divide-border/70">
      <div className="flex items-start gap-3 bg-bg-card/40 px-4 py-4 sm:px-6">
        <Fingerprint aria-hidden className="mt-0.5 size-5 shrink-0 text-success" />
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-text-heading">
            Signed roster · {ordered.length} {ordered.length === 1 ? "member" : "members"}
          </h3>
          <p className="mt-1 text-xs leading-relaxed text-text-muted">
            Membership applies to the entire board. Optio limits which channels each session can
            use.
          </p>
          <PublicKey address={channel.group} label="Group ID" />
        </div>
      </div>
      {ordered.map((m) => (
        <div key={m} className="flex items-start gap-3 px-4 py-4 sm:px-6">
          <SenderAvatar address={m} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-text-heading">
              <span className="min-w-0 break-all">{authorName(directory, m)}</span>
              {handleOf(directory, m) && (
                <span className="text-xs font-medium text-text-muted">
                  @{handleOf(directory, m)}
                </span>
              )}
              <ShieldCheck aria-label="Verified member" className="size-4 shrink-0 text-success" />
              {m === roster.owner && (
                <span className="rounded-md border border-primary/20 bg-primary/10 px-2 py-0.5 text-[11px] font-medium">
                  Board owner
                </span>
              )}
            </div>
            <PublicKey label="Member address" address={m} />
          </div>
        </div>
      ))}
    </div>
  );
}
