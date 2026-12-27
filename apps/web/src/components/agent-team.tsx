"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Network, StopCircle } from "lucide-react";
import { toast } from "sonner";
import type { AgentTeam, AgentTeamMember, TeamLimitSettings } from "@optio/shared";
import { api } from "@/lib/api-client";
import { cn, formatRelativeTime } from "@/lib/utils";
import { useCurrentUser } from "@/hooks/use-current-user";
import { runtimeLabel } from "@/components/agent-choice-model";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

const OPEN = ["creating", "active", "stopping"];
const memberIsOpen = (m: Pick<AgentTeamMember, "status">) => OPEN.includes(m.status);

/** "$1.20", and honest about usage nobody could price. */
function spendLabel(usd: string | null, unpriced: number): string {
  const known = `$${Number(usd ?? 0).toFixed(2)}`;
  if (!unpriced) return known;
  return Number(usd ?? 0) > 0 ? `${known} or more` : "Price unknown";
}

/** Parents before their children, each with how deep it sits. */
function teamTree(members: AgentTeamMember[]): { member: AgentTeamMember; level: number }[] {
  const ids = new Set(members.map((m) => m.id));
  const rows: { member: AgentTeamMember; level: number }[] = [];
  const add = (parent: string | null, level: number) => {
    for (const member of members) {
      // A member whose parent isn't in the list still has to show.
      const above =
        member.parentMemberId && ids.has(member.parentMemberId) ? member.parentMemberId : null;
      if (above !== parent) continue;
      rows.push({ member, level });
      add(member.id, level + 1);
    }
  };
  add(null, 0);
  return rows;
}

/** What Stop would end: the member and everything below it, or all of it. */
function stoppedWith(team: AgentTeam, memberId: string | null): AgentTeamMember[] {
  const open = team.members.filter(memberIsOpen);
  if (!memberId) return open;
  const chosen = new Set([memberId]);
  // Parents are always created before their children.
  for (const m of team.members)
    if (m.parentMemberId && chosen.has(m.parentMemberId)) chosen.add(m.id);
  return open.filter((m) => chosen.has(m.id));
}

function useAgentTeams(id: string | null | undefined, active = true) {
  const [teams, setTeams] = useState<AgentTeam[]>([]);
  const working = teams.some((t) => t.activeMembers > 0);
  const load = useCallback(async () => {
    if (!id) return;
    try {
      setTeams((await api.getAgentTeams(id)).teams);
    } catch {
      /* The page is about the work; the team simply doesn't show. */
    }
  }, [id]);
  useEffect(() => {
    if (!id || !active) return;
    void load();
    const timer = setInterval(
      () => {
        if (!document.hidden) void load();
      },
      working ? 5_000 : 20_000,
    );
    return () => clearInterval(timer);
  }, [id, active, working, load]);
  return { teams, load };
}

/**
 * The way into the Team view from a conversation, agent or run that has one.
 * Work no agent started, and that started none, shows nothing.
 */
export function TeamButton({
  id,
  active = true,
  className,
}: {
  id?: string | null;
  active?: boolean;
  className?: string;
}) {
  const { teams, load } = useAgentTeams(id, active);
  const [open, setOpen] = useState(false);
  if (!teams.length || !id) return null;
  const working = teams.reduce((n, t) => n + t.activeMembers, 0);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="Show the agent team"
        className={cn(
          "inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-border bg-bg-card px-2.5 py-1.5 text-xs font-medium text-text hover:border-primary/40",
          className,
        )}
      >
        <Network className="size-3.5 text-primary" />
        Team
        <span className="text-text-muted">{working ? `${working} working` : "finished"}</span>
      </button>
      {open && <TeamDialog teams={teams} id={id} reload={load} onClose={() => setOpen(false)} />}
    </>
  );
}

/** On the page of saved work that is off: says so when an agent team's end switched it off. */
export function TeamSwitchedOffNotice({ id, enabled }: { id: string; enabled: boolean }) {
  const { teams } = useAgentTeams(id, !enabled);
  const member = teams.flatMap((t) => t.members).find((m) => m.workId === id && m.switchedOff);
  if (enabled || !member) return null;
  return (
    <p
      role="note"
      className="mx-6 mt-4 flex items-start gap-2 rounded-lg border border-border bg-bg-hover/60 px-3 py-2 text-xs leading-relaxed text-text"
    >
      <Network aria-hidden className="mt-0.5 size-3.5 shrink-0 text-text-muted" />
      {member.status === "expired"
        ? "Switched off when its agent team’s time was up."
        : "Switched off when its agent team ended."}{" "}
      Nobody had approved it to run without the team’s limits. Switch it on to keep it.
    </p>
  );
}

function TeamDialog({
  teams,
  id,
  reload,
  onClose,
}: {
  teams: AgentTeam[];
  /** The page it was opened from, marked in the tree. */
  id: string;
  reload: () => Promise<void>;
  onClose: () => void;
}) {
  const [stopping, setStopping] = useState<{ team: AgentTeam; member: AgentTeamMember | null }>();
  const [busy, setBusy] = useState(false);
  const { canMutate } = useCurrentUser();

  if (stopping) {
    const names = stoppedWith(stopping.team, stopping.member?.id ?? null);
    const stop = async () => {
      setBusy(true);
      try {
        await api.stopAgentTeam(stopping.team.id, stopping.member?.id);
        toast.success(stopping.member ? `Stopping ${stopping.member.name}` : "Stopping the team");
        await reload();
        setStopping(undefined);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Couldn't stop it");
      } finally {
        setBusy(false);
      }
    };
    return (
      <Dialog
        key="stop"
        title={stopping.member ? `Stop ${stopping.member.name}?` : "Stop the whole team?"}
        busy={busy}
        onClose={() => setStopping(undefined)}
        footer={
          <>
            <Button variant="secondary" disabled={busy} onClick={() => setStopping(undefined)}>
              Cancel
            </Button>
            <Button variant="danger" disabled={busy} onClick={stop}>
              <StopCircle /> {stopping.member ? "Stop" : "Stop team"}
            </Button>
          </>
        }
      >
        <p className="text-sm text-text-muted">This ends:</p>
        <ul className="mt-2 space-y-1 text-sm text-text">
          {names.map((m) => (
            <li key={m.id} className="break-words">
              {m.name}
              {m.role && <span className="text-text-muted"> ({m.role})</span>}
            </li>
          ))}
        </ul>
        <p className="mt-4 text-sm leading-relaxed text-text-muted">
          Nothing is deleted. If a member has code it didn’t push, its last report says where that
          is.
        </p>
      </Dialog>
    );
  }
  return (
    <Dialog key="team" title="Agent team" wide onClose={onClose}>
      <div className="space-y-8">
        {teams.map((team) => (
          <TeamView
            key={team.id}
            team={team}
            currentId={id}
            onStop={
              canMutate && team.canStop ? (member) => setStopping({ team, member }) : undefined
            }
          />
        ))}
      </div>
    </Dialog>
  );
}

const DOT: Record<AgentTeamMember["status"], string> = {
  creating: "bg-info",
  active: "bg-primary",
  stopping: "bg-warning",
  done: "bg-success",
  failed: "bg-error",
  stopped: "bg-text-muted/50",
  expired: "bg-warning",
  released: "bg-text-muted/50",
};
const STATUS: Partial<Record<AgentTeamMember["status"], string>> = {
  creating: "Starting",
  stopping: "Stopping",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
  expired: "Expired",
  released: "Left the team, still running on its own",
};

function until(iso: string): string {
  const hours = (Date.parse(iso) - Date.now()) / 3_600_000;
  if (hours <= 0) return "Expiring now";
  if (hours < 1) return `Expires in ${Math.max(1, Math.round(hours * 60))} min`;
  return hours < 48
    ? `Expires in ${Math.round(hours)} h`
    : `Expires in ${Math.round(hours / 24)} days`;
}

function TeamView({
  team,
  currentId,
  onStop,
}: {
  team: AgentTeam;
  currentId?: string;
  onStop?: (member: AgentTeamMember | null) => void;
}) {
  return (
    <section aria-label={`Team of ${team.root.name}`}>
      <header className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-sm text-text">
            Led by{" "}
            <Link href={team.root.href} className="font-medium text-primary hover:underline">
              {team.root.name}
            </Link>
          </p>
          <p className="mt-1 text-xs text-text-muted">
            {team.activeMembers} of {team.limits.teamMaxMembers} working ·{" "}
            {spendLabel(team.spendUsd, team.unpricedUsage)} of ${team.limits.teamMaxSpendUsd} ·
            started {formatRelativeTime(team.createdAt)}
          </p>
          {team.unpricedUsage > 0 && (
            <p className="mt-1 text-xs text-warning">
              Some usage has no known price, so the real spend is higher.
            </p>
          )}
          {team.reportsHeld && (
            <p className="mt-1 text-xs text-warning">
              {team.pendingReports} report{team.pendingReports === 1 ? "" : "s"} waiting:{" "}
              {team.reportsHeld}
            </p>
          )}
        </div>
        {onStop && team.activeMembers > 0 && (
          <Button variant="danger" size="sm" onClick={() => onStop(null)}>
            <StopCircle /> Stop team
          </Button>
        )}
      </header>
      <ul className="mt-4 space-y-2">
        {teamTree(team.members).map(({ member: m, level }) => (
          <li
            key={m.id}
            style={{ marginLeft: `${Math.min(level, 4)}rem` }}
            className={cn(
              "rounded-lg border bg-bg-card/60 p-3",
              currentId === m.workId || m.href.includes(currentId ?? "\0")
                ? "border-primary/50"
                : "border-border",
            )}
          >
            <div className="flex items-start gap-2.5">
              <span
                aria-hidden
                className={cn("mt-1.5 size-2 shrink-0 rounded-full", DOT[m.status])}
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <Link
                    href={m.href}
                    className="min-w-0 break-words text-sm font-medium text-text-heading hover:text-primary"
                  >
                    {m.name}
                  </Link>
                  {m.role && <span className="text-xs text-text-muted">{m.role}</span>}
                </div>
                <p className="mt-0.5 text-xs text-text">
                  {STATUS[m.status] ?? m.state.charAt(0).toUpperCase() + m.state.slice(1)}
                </p>
                {m.blockedOn && <p className="mt-0.5 text-xs text-warning">{m.blockedOn}</p>}
              </div>
              {onStop && memberIsOpen(m) && m.status !== "stopping" && (
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label={`Stop ${m.name}`}
                  onClick={() => onStop(m)}
                >
                  Stop
                </Button>
              )}
            </div>
            <div className="mt-2 space-y-2 pl-[1.125rem]">
              {m.goal && (
                <p className="line-clamp-3 whitespace-pre-wrap break-words text-xs leading-relaxed text-text-muted">
                  {m.goal}
                </p>
              )}
              {m.result && (
                <details className="text-xs">
                  <summary className="cursor-pointer text-text">
                    {memberIsOpen(m) ? "Latest report" : "Result"}
                  </summary>
                  <p className="mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-bg p-2.5 leading-relaxed text-text-muted">
                    {m.result}
                  </p>
                </details>
              )}
              <p className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-text-muted">
                <span>{spendLabel(m.spendUsd, m.unpricedUsage)}</span>
                {m.runtime && <span>{runtimeLabel(m.runtime)}</span>}
                {m.onMachine && <span>On a machine, answers when it ends</span>}
                <span>
                  Started by{" "}
                  <Link href={m.startedBy.href} className="hover:text-primary hover:underline">
                    {m.startedBy.name}
                  </Link>
                </span>
                <span>
                  {m.endedAt ? `Ended ${formatRelativeTime(m.endedAt)}` : until(m.expiresAt)}
                </span>
              </p>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export const TEAM_LIMIT_FIELDS: {
  key: keyof TeamLimitSettings;
  label: string;
  min: number;
  max: number;
}[] = [
  { key: "teamMaxMembers", label: "Agents working at once", min: 1, max: 50 },
  { key: "teamMaxDepth", label: "Levels of agents", min: 1, max: 5 },
  { key: "teamMaxSpendUsd", label: "Spend per team (USD)", min: 1, max: 100000 },
  { key: "teamDefaultExpiryHours", label: "Default time limit (hours)", min: 1, max: 168 },
];
