"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowLeft, History, Laptop, Loader2, RefreshCw, SlidersHorizontal } from "lucide-react";
import {
  agentNames,
  parseSessionKey,
  type LocalClaimAgent,
  type LocalMachineSessionsResponse,
} from "@optio/shared";
import { cn } from "@/lib/utils";
import { folderLabel, folderNames, groupByDay } from "@/lib/machine-session-groups";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useLocalHosts } from "@/hooks/use-local-hosts";
import { useMachineSessions } from "@/hooks/use-machine-sessions";
import { usePageTitle } from "@/hooks/use-page-title";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { WorkListSkeleton } from "@/components/skeleton";
import { Button, ButtonLink } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { inputClass } from "@/components/ui/input";
import { SearchField } from "@/components/ui/search-field";
import { Segmented } from "@/components/ui/segmented";
import { ClaimPasted, claimBlockedReason, useClaimSession } from "./claim-session";
import { MachineSessionRow, machineSessionTitle } from "./machine-session-row";
import { MoveToPodButton } from "./move-to-pod";

/** Where a machine's sessions are listed. */
export const machineSessionsHref = (hostId?: string) =>
  `/work?view=machine${hostId ? `&host=${hostId}` : ""}`;

/** Why a machine can't list its sessions right now, or null when it can. */
export function sessionsBlockedReason(host: {
  state?: string;
  listSessions?: boolean;
}): string | null {
  if (host.state !== "online") return "offline";
  if (!host.listSessions) return "update its Optio CLI to list its sessions";
  return null;
}

/** The API's limit on a search. */
const SEARCH_MAX = 200;

const count = (n: number) => (n === 1 ? "1 session" : `${n} sessions`);

/**
 * "Continue a session" (`/work?view=machine`): the Claude Code and Codex
 * sessions a paired machine has, including ones started outside Optio, as its
 * daemon lists them. Resume goes through the claim, with all its checks. A
 * pasted id, resume command or transcript path looks for that one session.
 */
export function MachineSessionsView() {
  usePageTitle("Continue a session");
  const { canMutate, loaded } = useCurrentUser();
  const { hosts, loading, failed, refetch, replaceHost } = useLocalHosts();
  const params = useSearchParams();

  const ordered = useMemo(() => {
    const rank = (h: any) => (sessionsBlockedReason(h) ? (claimBlockedReason(h) ? 2 : 1) : 0);
    return [...hosts].sort(
      (a, b) => rank(a) - rank(b) || String(a.name).localeCompare(String(b.name)),
    );
  }, [hosts]);
  // The first machine shown stays: the order changes as machines come and go, the page doesn't.
  const [hostId, setHostId] = useState(params.get("host"));
  const host = ordered.find((h) => h.id === hostId) ?? ordered[0];
  if (host && host.id !== hostId) setHostId(host.id);
  const usable = ordered.filter((h) => !claimBlockedReason(h) || !sessionsBlockedReason(h));
  const pickable = usable.some((h) => h.id !== host?.id);
  // One that was usable keeps its list, search and refusals when it drops out for a while.
  const [opened, setOpened] = useState<string | null>(null);
  if (host && usable.includes(host) && opened !== host.id) setOpened(host.id);

  const setParams = (changes: Record<string, string | null>) => {
    // From the address itself: `params` is a render behind a change just made.
    const next = new URLSearchParams(window.location.search);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    window.history.replaceState(null, "", `/work?${next}`);
  };

  const picker = pickable && (
    <select
      aria-label="Machine"
      className={inputClass({ className: "w-full bg-bg-card/60 sm:w-auto" })}
      value={host.id}
      onChange={(e) => {
        setHostId(e.target.value);
        setParams({ host: e.target.value, folder: null });
      }}
    >
      {ordered.map((h) => (
        <option key={h.id} value={h.id}>
          {h.name}
          {usable.includes(h) ? "" : ` (${claimBlockedReason(h)})`}
        </option>
      ))}
    </select>
  );

  if (loading || !loaded)
    return (
      <Shell>
        <WorkListSkeleton />
      </Shell>
    );
  if (!canMutate)
    return (
      <Shell>
        <EmptyState
          icon={History}
          title="Viewers can’t continue sessions"
          description="Ask a workspace admin to make you a member."
        />
      </Shell>
    );
  if (!host && failed)
    return (
      <Shell>
        <EmptyState
          icon={Laptop}
          title="Couldn’t load your machines"
          description="Optio didn’t answer. It is asked again every few seconds."
          action={
            <Button variant="secondary" onClick={() => void refetch()}>
              Try again
            </Button>
          }
        />
      </Shell>
    );
  if (!host)
    return (
      <Shell>
        <EmptyState
          icon={Laptop}
          title="No machine paired yet"
          description="Pair the computer where you use Claude Code or Codex, and its sessions show up here."
          action={<ButtonLink href="/machines?pair=1">Pair a machine</ButtonLink>}
        />
      </Shell>
    );
  if (!usable.includes(host) && opened !== host.id)
    return (
      <Shell>
        {picker && <div className="mb-5 flex">{picker}</div>}
        <EmptyState
          icon={Laptop}
          title={
            host.state === "online" ? `${host.name} needs an update` : `${host.name} is offline`
          }
          description={
            host.state === "online" ? (
              "Update its Optio CLI, then restart it to continue its sessions here."
            ) : (
              <>
                Run <code className="font-mono text-text">optio local up</code> on it to see its
                sessions.
              </>
            )
          }
        />
      </Shell>
    );
  return (
    <MachineSessions
      key={host.id}
      host={host}
      picker={picker}
      params={params}
      setParams={setParams}
      onHostChanged={replaceHost}
    />
  );
}

function Shell({
  children,
  onRefresh,
  refreshing,
}: {
  children: React.ReactNode;
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  return (
    <div className="page-column py-6 sm:py-8">
      <PageHeader
        icon={History}
        title="Continue a session"
        description="Pick up a Claude Code or Codex conversation from your computer, wherever you started it."
        actions={
          <>
            <ButtonLink href="/work" variant="ghost" size="sm">
              <ArrowLeft /> Work
            </ButtonLink>
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                aria-label="Refresh sessions"
                title="Refresh sessions"
                className="btn-press rounded-lg p-2 text-text-muted transition-all hover:bg-bg-hover hover:text-text"
              >
                <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} />
              </button>
            )}
          </>
        }
      />
      {children}
    </div>
  );
}

function MachineSessions({
  host,
  picker,
  params,
  setParams,
  onHostChanged,
}: {
  host: any;
  picker: React.ReactNode;
  params: URLSearchParams;
  setParams: (changes: Record<string, string | null>) => void;
  onHostChanged: (host: any) => void;
}) {
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);

  const folders: string[] = (host.dirs ?? []).map((d: { path: string }) => d.path);
  const names = folderNames(folders);
  // The address keeps the filters for a reload or a link; the controls answer from here, at once.
  const [filters, setFilters] = useState(() => ({
    agent: params.get("agent"),
    folder: params.get("folder"),
    scripted: params.get("scripted"),
  }));
  const setFilter = (changes: Partial<typeof filters>) => {
    setFilters((prev) => ({ ...prev, ...changes }));
    setParams(changes);
  };
  const agent: LocalClaimAgent | "all" =
    filters.agent === "claude-code" || filters.agent === "codex" ? filters.agent : "all";
  const folder = folders.find((path) => path === filters.folder);
  const scripted = filters.scripted === "1";

  // A pasted key asks for that id alone, never with the text around it, and past every filter.
  const pasted = parseSessionKey(search);
  const online = host.state === "online";
  // What an offline machine can do isn't known; what it could a moment ago is.
  const [listable, setListable] = useState(!!host.listSessions);
  if (online && listable !== !!host.listSessions) setListable(!!host.listSessions);
  const { page, stalled, loading, error, refetch, loadMore } = useMachineSessions(
    listable ? host.id : null,
    pasted
      ? { search: pasted.sessionId }
      : {
          search: search.slice(0, SEARCH_MAX) || undefined,
          agent: agent === "all" ? undefined : agent,
          includeScripted: scripted,
          folder,
        },
  );
  const { claiming, problem, claim } = useClaimSession(host, onHostChanged);

  const sessions = page?.sessions ?? [];
  const unchecked = sessions.filter((s) => s.openUnknown && !s.work);
  const settled = !loading && typed.trim() === search;
  const resumePasted = (share?: string) => pasted && void claim(pasted, share);

  // Enter resumes a pasted session once the list is known not to have it.
  const entered = useRef<string | null>(null);
  const resumeEntered = () => {
    if (!entered.current || !settled) return;
    const text = entered.current;
    entered.current = null;
    if (text === search && !sessions.length && !claimBlockedReason(host)) resumePasted();
  };
  useEffect(resumeEntered);
  const onEnter = () => {
    const text = typed.trim();
    if (!parseSessionKey(text)) return;
    entered.current = text;
    setSearch(text);
    resumeEntered();
  };
  const filtered = !!search || agent !== "all" || !!folder || scripted;
  const clear = () => {
    setTyped("");
    setSearch("");
    setFilter({ agent: null, folder: null, scripted: null });
  };

  return (
    <Shell onRefresh={listable ? refetch : undefined} refreshing={loading}>
      <div className="mb-5 flex flex-wrap items-center gap-3">
        {picker}
        <SearchField
          value={typed}
          onChange={(value) => {
            setTyped(value);
            entered.current = null;
          }}
          onEnter={onEnter}
          label="Search sessions"
          placeholder={listable ? "Search, or paste a session id" : "Paste a session id"}
          className="w-full min-w-0 sm:max-w-md sm:flex-1"
          inputClassName="bg-bg-card/60"
        />
        {listable && (
          <>
            <Segmented
              aria-label="Agent"
              surface="card"
              value={agent}
              onChange={(value) => setFilter({ agent: value === "all" ? null : value })}
              options={[
                { value: "all", label: "All" },
                { value: "claude-code", label: "Claude Code" },
                { value: "codex", label: "Codex" },
              ]}
            />
            {folders.length > 1 && (
              <select
                aria-label="Folder"
                className={inputClass({
                  className: "w-auto min-w-36 flex-1 bg-bg-card/60 sm:max-w-56 sm:flex-none",
                })}
                value={folder ?? ""}
                onChange={(e) => setFilter({ folder: e.target.value || null })}
              >
                <option value="">All folders</option>
                {folders.map((path) => (
                  <option key={path} value={path}>
                    {names.get(path)}
                  </option>
                ))}
              </select>
            )}
            <FilterMenu active={scripted}>
              <label className="flex items-start gap-2.5 text-sm text-text">
                <input
                  type="checkbox"
                  checked={scripted}
                  onChange={(e) => setFilter({ scripted: e.target.checked ? "1" : null })}
                  className="mt-0.5 accent-primary"
                />
                <span>
                  Scripted runs
                  <span aria-hidden className="mt-0.5 block text-xs text-text-muted">
                    <code>claude -p</code> and <code>codex exec</code>
                  </span>
                </span>
              </label>
            </FilterMenu>
          </>
        )}
      </div>

      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs text-text-muted">
        <p>Resume continues the conversation on {host.name}, in the folder it ran in.</p>
        {page && settled && !pasted && (
          <span role="status">
            {count(sessions.length)}
            {page.nextCursor && " so far"}
          </span>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-error/30 bg-error/5 p-4"
        >
          <p className="text-sm text-error">{error}</p>
          <Button variant="secondary" size="sm" onClick={refetch}>
            Try again
          </Button>
        </div>
      )}
      {!listable && !pasted && (
        <EmptyState
          icon={Laptop}
          title={`${host.name} can’t list its sessions yet`}
          description="Update its Optio CLI to see them here. Until then, paste a session id or resume command above."
        />
      )}
      {!online && (
        <p role="status" className="mb-4 text-sm text-text">
          {host.name} is offline. Its sessions can be resumed when it is back.
        </p>
      )}
      {!page && loading && !pasted && <WorkListSkeleton />}

      {unchecked.length > 0 && !error && !pasted && (
        <div
          role="status"
          className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-bg-card/40 px-4 py-3 sm:px-5"
        >
          <p className="text-sm text-text">
            {host.name} couldn&apos;t check which {agentNames(unchecked)} sessions are open, so they
            can&apos;t be resumed yet.
          </p>
          <Button variant="secondary" size="sm" onClick={refetch}>
            Retry
          </Button>
        </div>
      )}
      {sessions.length > 0 && (
        <div className={cn("space-y-6 transition-opacity", loading && "opacity-60")}>
          {groupByDay(sessions).map(({ day, sessions }) => (
            <section key={day}>
              <h2 className="mb-2 text-xs font-semibold text-text-muted">{day}</h2>
              <ul
                aria-label={day}
                className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70"
              >
                {sessions.map((s) => (
                  <MachineSessionRow
                    key={s.sessionId}
                    session={s}
                    folder={folderLabel(s.dir, names)}
                    hostName={host.name}
                    busy={claiming !== null && claiming !== s.sessionId}
                    resuming={claiming === s.sessionId}
                    problem={problem?.sessionId === s.sessionId ? problem : null}
                    recheck={!!pasted}
                    onResume={(share) =>
                      void claim({ sessionId: s.sessionId, agent: s.agent }, share)
                    }
                    actions={
                      host.exportSessions &&
                      !s.open &&
                      (!s.openUnknown || !!pasted) && (
                        <MoveToPodButton
                          size="sm"
                          variant="ghost"
                          hostId={host.id}
                          sessionId={s.sessionId}
                          agent={s.agent}
                          name={machineSessionTitle(s)}
                          disabled={claiming !== null}
                        />
                      )
                    }
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {pasted && sessions.length === 0 && (
        <ClaimPasted
          key={pasted.sessionId}
          session={pasted}
          host={host}
          list={!listable ? "none" : loading ? "loading" : error ? "failed" : "missing"}
          busy={claiming === pasted.sessionId}
          problem={problem?.sessionId === pasted.sessionId ? problem : null}
          onClaim={resumePasted}
          actions={
            host.exportSessions && (
              <MoveToPodButton
                size="sm"
                variant="ghost"
                hostId={host.id}
                sessionId={pasted.sessionId}
                agent={pasted.agent}
                disabled={claiming !== null}
              />
            )
          }
        />
      )}
      {!pasted && page && settled && !error && sessions.length === 0 && !page.nextCursor && (
        <EmptyState
          icon={History}
          title={filtered ? "No matching sessions" : "No sessions to continue"}
          description={
            filtered
              ? "Try other words or filters. If you have the session’s id or resume command, paste it into the search box."
              : `Claude Code and Codex conversations in the folders ${host.name} shares show up here.`
          }
          action={
            filtered ? (
              <Button variant="secondary" onClick={clear}>
                Clear filters
              </Button>
            ) : (
              <ButtonLink variant="secondary" href="/machines">
                Shared folders
              </ButtonLink>
            )
          }
        />
      )}

      {page && stalled && !error && (
        <p role="status" className="mt-4 text-xs text-text-muted">
          Still checking the transcripts on {host.name}.{" "}
          {sessions.length ? "No older session to show yet." : "No session to show yet."}
        </p>
      )}
      {page?.nextCursor && (
        <Button className="mt-4" variant="secondary" onClick={loadMore} disabled={loading}>
          {loading && <Loader2 className="animate-spin" />}
          {stalled ? "Keep checking" : "Show older sessions"}
        </Button>
      )}
      {page && settled && !pasted && <NotShown page={page} />}
    </Shell>
  );
}

/** The filters that aren't worth a place of their own in the toolbar. */
function FilterMenu({ active, children }: { active: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (e: Event) => {
      const menu = ref.current;
      if (!menu?.open) return;
      if (e instanceof KeyboardEvent) {
        if (e.key !== "Escape") return;
        menu.querySelector("summary")?.focus();
      } else if (menu.contains(e.target as Node)) return;
      menu.open = false;
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, []);
  return (
    <details ref={ref} className="relative">
      <summary
        aria-label={active ? "More filters, 1 on" : "More filters"}
        title="More filters"
        className={cn(
          "flex cursor-pointer list-none items-center rounded-lg border p-2.5 transition-colors hover:bg-bg-hover [&::-webkit-details-marker]:hidden",
          active ? "border-primary/40 bg-primary/10 text-primary" : "border-border text-text-muted",
        )}
      >
        <SlidersHorizontal aria-hidden className="h-4 w-4" />
      </summary>
      <div className="absolute right-0 top-full z-20 mt-2 w-56 rounded-xl border border-border bg-bg-card p-3 shadow-xl">
        {children}
      </div>
    </details>
  );
}

/** What the list leaves out: one quiet line, and why when asked. */
function NotShown({ page }: { page: LocalMachineSessionsResponse }) {
  const [open, setOpen] = useState(false);
  const { hiddenCount, missingCount, unverifiedCount, titlesHidden, titlesCommand } = page;
  const total = (hiddenCount ?? 0) + (missingCount ?? 0) + (unverifiedCount ?? 0);
  const kept = hiddenCount === null;
  const lines = [
    kept || total > 0
      ? // The machine may still be going through its transcripts.
        kept
        ? "some sessions may not be shown"
        : `${count(total)} not shown${page.nextCursor ? " so far" : ""}`
      : null,
    titlesHidden ? "titles are off" : null,
  ].filter(Boolean) as string[];
  if (!lines.length) return null;
  const summary = lines.join(" · ");
  return (
    <div className="mt-5">
      <Disclosure
        open={open}
        onToggle={() => setOpen(!open)}
        label={`${summary[0].toUpperCase()}${summary.slice(1)} · Why?`}
      >
        <ul className="space-y-1.5 text-xs leading-relaxed text-text-muted">
          {kept && (
            <li>
              Sessions in folders this machine doesn&apos;t share, or that can&apos;t be resumed,
              aren&apos;t listed.
            </li>
          )}
          {!!hiddenCount && <li>{hiddenCount} in folders this machine doesn&apos;t share.</li>}
          {!!missingCount && <li>{missingCount} in folders that no longer exist.</li>}
          {!!unverifiedCount && (
            <li>{unverifiedCount} can&apos;t be resumed: damaged or incomplete transcripts.</li>
          )}
          {titlesHidden && (
            <li>
              This machine keeps session titles to itself.
              {titlesCommand && (
                <>
                  {" "}
                  To send them, run{" "}
                  <code className="break-all font-mono text-text">{titlesCommand}</code> on it.
                </>
              )}
            </li>
          )}
        </ul>
      </Disclosure>
    </div>
  );
}
