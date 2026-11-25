"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Boxes, GitBranch, Laptop, Loader2, MessageSquare, Server, Square } from "lucide-react";
import {
  LOCAL_AGENT_KINDS,
  normalizeRepoUrl,
  featureFilter,
  toLocalAgentKind,
  type LocalAgentKind,
  type DeploymentFeatures,
  type RemoteWorkspaceLaunch,
} from "@optio/shared";
import { useFeatures } from "@/hooks/use-features";
import { cn } from "@/lib/utils";
import { Segmented } from "@/components/ui/segmented";
import { inputClass } from "@/components/ui/input";
import { useLocalHosts } from "@/hooks/use-local-hosts";
import { PairMachineGuide } from "@/components/local/pair-machine";
import { AddDirForm, dirsLockedReason } from "@/components/local/host-dirs";
import {
  RemoteWorkspaceLocationPanel,
  useRemoteWorkspaceConnections,
} from "@/components/remote-workspaces/location-panel";
import {
  EMPTY_REMOTE_WORKSPACE,
  providerLabel,
  remoteWorkspaceFromSpec,
  remoteWorkspaceSpecOf,
  type RunLocationRemoteWorkspace,
} from "@/components/remote-workspaces/location";

/**
 * Where a Task / Job runs: an Optio-managed pod, or a directory on one of the
 * user's own machines (Optio Local). The same picker backs the New Task
 * form, the Job editor, and the scheduled Task editor, so "run location" is
 * one concept everywhere. Local runs need a paired host (`optio local up`).
 *
 * The location decides what else the form asks for. A pod needs a registered
 * repo (Tasks) or nothing (Jobs); a machine needs a directory — and for a
 * Task that directory *is* the repo: its git remote, as the daemon detected
 * it, becomes the task's `repoUrl` (reported through `onRepoUrlChange`).
 *
 * Nothing to pick is never a dead end: with no machine paired the panel
 * shows how to pair one (and adopts it when it connects), and a machine's
 * directories can be added right here, through its daemon.
 *
 * A remote workspace (docs/remote-workspaces.md) — Coder, GitHub
 * Codespaces, Daytona, E2B, boxd — is a third place, offered once a connection
 * exists (or when the work already runs in one): still a local run — the
 * workspace pairs itself as a machine — with `remoteWorkspace` set; the API
 * starts the workspace and fills in the machine and the checkout.
 */

/** The Directory select's "add one" entry (never a real path: those are absolute). */
const ADD_DIR = "__add__";

type RunTarget = "cluster" | "local";
export type LocalSessionMode = "headless" | "interactive";

export interface RunLocationValue {
  runTarget: RunTarget;
  /** Local only: `local_hosts.id`. */
  localHostId: string;
  /** Local only: an allowlisted directory on the host, or a subdirectory of one. */
  localDir: string;
  /** Local only: exit when the agent's turn is done, or keep the session open. */
  localSessionMode: LocalSessionMode;
  /** "A remote workspace": set (with `runTarget: "local"`) instead of a machine and directory. */
  remoteWorkspace?: RunLocationRemoteWorkspace | null;
}

export const CLUSTER_RUN_LOCATION: RunLocationValue = {
  runTarget: "cluster",
  localHostId: "",
  localDir: "",
  localSessionMode: "headless",
};

/** Read a persisted row (job / task / task config) back into picker state. */
export function runLocationFromRow(
  row:
    | {
        runTarget?: string | null;
        localHostId?: string | null;
        localDir?: string | null;
        localSessionMode?: string | null;
        /** Work saved to run in a remote workspace (`where.remoteWorkspace`). */
        remoteWorkspaceLaunch?: RemoteWorkspaceLaunch | null;
      }
    | null
    | undefined,
): RunLocationValue {
  if (!row || row.runTarget !== "local") return CLUSTER_RUN_LOCATION;
  if (row.remoteWorkspaceLaunch) {
    // The API picks the machine (the workspace pairs itself) and the checkout.
    return {
      runTarget: "local",
      localHostId: "",
      localDir: "",
      localSessionMode: "headless",
      remoteWorkspace: remoteWorkspaceFromSpec(row.remoteWorkspaceLaunch),
    };
  }
  return {
    runTarget: "local",
    localHostId: row.localHostId ?? "",
    localDir: row.localDir ?? "",
    localSessionMode: row.localSessionMode === "interactive" ? "interactive" : "headless",
  };
}

/** The fields an API create / update body carries for a location. */
export function runLocationPayload(value: RunLocationValue) {
  if (value.runTarget === "local" && value.remoteWorkspace) {
    // The API starts the workspace and fills in the machine (and the checkout).
    return {
      runTarget: "local" as const,
      localHostId: null,
      localDir: null,
      localSessionMode: value.localSessionMode,
      remoteWorkspace: remoteWorkspaceSpecOf(value.remoteWorkspace),
    };
  }
  if (value.runTarget !== "local") {
    return {
      runTarget: "cluster" as const,
      localHostId: null,
      localDir: null,
      localSessionMode: null,
    };
  }
  return {
    runTarget: "local" as const,
    localHostId: value.localHostId,
    localDir: value.localDir,
    localSessionMode: value.localSessionMode,
  };
}

const LOCAL_AGENT_LABELS: Record<LocalAgentKind, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  gemini: "Gemini",
  opencode: "OpenCode",
};

/**
 * "Claude Code, Codex, Cursor, Gemini, or OpenCode": the local agent CLIs
 * the deployment feature lists offer, for "can't run on your machine — choose …".
 */
export function localAgentChoices(features: DeploymentFeatures): string {
  const names = featureFilter("runtimes", LOCAL_AGENT_KINDS, features).map(
    (k) => LOCAL_AGENT_LABELS[k],
  );
  if (names.length < 2) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")}${names.length > 2 ? "," : ""} or ${names[names.length - 1]}`;
}

/** Agent runtimes the local daemon can launch (the picker's parent filters its agent list with this). */
export function agentRunsLocally(agentType: string | null | undefined): boolean {
  return toLocalAgentKind(agentType) !== null;
}

interface HostDir {
  path: string;
  repoUrl?: string;
}

/** Which of a host's directories a run of this kind can use: Tasks need a git checkout. */
export function usableDir(kind: "task" | "job", dir: HostDir): boolean {
  return kind === "job" || !!dir.repoUrl;
}

function trimSlash(p: string): string {
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

/**
 * The allowlisted directory `dir` is (or sits under): the longest match, as
 * the server's `allowlistEntryFor` picks it. Undefined when none contains it.
 */
export function rootDirFor(dirs: HostDir[], dir: string): HostDir | undefined {
  if (!dir) return undefined;
  const requested = trimSlash(dir);
  let best: HostDir | undefined;
  for (const d of dirs) {
    const root = trimSlash(d.path);
    const under = root === "/" ? requested.startsWith("/") : requested.startsWith(`${root}/`);
    if ((requested === root || under) && (!best || root.length > trimSlash(best.path).length)) {
      best = d;
    }
  }
  return best;
}

/** The part of `dir` below `root` ("" when `dir` is the root itself). */
export function subpathOf(root: string, dir: string): string {
  const r = trimSlash(root);
  const d = trimSlash(dir);
  if (d === r) return "";
  return d.slice(r === "/" ? 1 : r.length + 1);
}

/**
 * Why a subdirectory entered under an allowlisted root can't be used, or null
 * when it's fine (empty means the root itself). Relative only, no `..` — the
 * server and the daemon re-check, this just says so before submitting.
 */
export function subpathError(sub: string): string | null {
  const s = sub.trim();
  if (!s) return null;
  if (s.startsWith("/") || s.startsWith("~")) return "Enter a path relative to the directory";
  if (s.split("/").includes("..")) return "The path can't leave the directory (no ..)";
  return null;
}

/** `root` + a relative `sub` (already checked with `subpathError`), normalized. */
export function joinSubpath(root: string, sub: string): string {
  const parts = sub
    .trim()
    .split("/")
    .filter((p) => p && p !== ".");
  if (parts.length === 0) return root;
  const base = trimSlash(root);
  return `${base === "/" ? "" : base}/${parts.join("/")}`;
}

/** Pick the directory a freshly selected host should start on, or "" when none fits. */
export function defaultDir(kind: "task" | "job", dirs: HostDir[], current: string): string {
  // Keep the current choice — an allowlisted dir or a subdirectory of one.
  const keep = rootDirFor(dirs, current);
  if (keep && usableDir(kind, keep)) return current;
  return dirs.find((d) => usableDir(kind, d))?.path ?? "";
}

/**
 * The repo a checkout's detected remote names, as the API wants it: the
 * daemon reports remotes verbatim (often `git@host:owner/repo.git`) and
 * `POST /api/tasks` validates `repoUrl` as an https URL.
 */
export function repoUrlFromRemote(remote: string | undefined): string | null {
  if (!remote) return null;
  try {
    return normalizeRepoUrl(remote);
  } catch {
    return null;
  }
}

/** `github.com/owner/repo` for display. */
export function shortRepo(repoUrl: string): string {
  return (repoUrlFromRemote(repoUrl) ?? repoUrl).replace(/^https:\/\//, "");
}

export function RunLocationPicker({
  value,
  onChange,
  kind,
  agentType,
  onRepoUrlChange,
  hideSessionMode = false,
  compact = false,
  clusterDisabled,
  localDisabled,
  remoteWorkspaceDisabled,
  className,
  inset = false,
}: {
  value: RunLocationValue;
  onChange: (next: RunLocationValue) => void;
  /** Copy + directory rules: a Task opens a PR from a checkout; a Job just runs. */
  kind: "task" | "job";
  /** The agent picked elsewhere in the form, to warn when it can't run locally. */
  agentType?: string;
  /**
   * Tasks: the git remote of the selected local directory (null on a pod or
   * when no directory is picked). The parent sends it as the task's repo.
   */
  onRepoUrlChange?: (repoUrl: string | null) => void;
  /** The parent owns "what happens when a turn ends" (the session form's Then). */
  hideSessionMode?: boolean;
  compact?: boolean;
  /** Why the pod can't be picked right now (e.g. an event trigger runs on your machine). */
  clusterDisabled?: string;
  /** Why your machine can't be picked right now (e.g. an edit that keeps the saved kind). */
  localDisabled?: string;
  /** Why a remote workspace can't be picked right now (e.g. an edit that keeps the saved kind). */
  remoteWorkspaceDisabled?: string;
  className?: string;
  /** Rendered inside a card: the machine panel sits on the page background. */
  inset?: boolean;
}) {
  const isRemote = value.runTarget === "local" && !!value.remoteWorkspace;
  const isLocal = value.runTarget === "local" && !isRemote;
  const workspaceConnections = useRemoteWorkspaceConnections();
  // The providers the viewer has a connection to, for the card's copy.
  const providers = [
    ...new Set((workspaceConnections ?? []).map((c) => providerLabel(c.provider))),
  ];
  const fromProviders = providers.length
    ? providers.join(", ")
    : "Coder, GitHub Codespaces, Daytona, E2B or boxd";
  // Without a remote-workspace connection the picker offers a pod or my machine.
  const offerRemote = isRemote || (workspaceConnections?.length ?? 0) > 0;
  // While "My machine" is picked and none is paired, poll faster so the
  // machine being paired shows up as it connects.
  const [waitingForHost, setWaitingForHost] = useState(false);
  const { hosts, loading, replaceHost } = useLocalHosts({
    pollMs: waitingForHost ? 3000 : undefined,
  });
  const host = useMemo(
    () => hosts.find((h) => h.id === value.localHostId),
    [hosts, value.localHostId],
  );
  const dirs: HostDir[] = host?.dirs ?? [];
  const noHosts = !loading && hosts.length === 0;
  useEffect(() => setWaitingForHost(isLocal && noHosts), [isLocal, noHosts]);
  const [addingDir, setAddingDir] = useState(false);
  const dirsLocked = host ? dirsLockedReason(host) : null;
  // The allowlisted root the run's directory is (or sits under), and the
  // optional subdirectory of it the user typed.
  const selectedDir = rootDirFor(dirs, value.localDir);
  const [subInput, setSubInput] = useState(() =>
    selectedDir ? subpathOf(selectedDir.path, value.localDir) : "",
  );
  // A directory that changes from outside (another host, a loaded row) resets it.
  const selectedPath = selectedDir?.path;
  useEffect(() => {
    if (!selectedPath) return;
    const current = subpathOf(selectedPath, value.localDir);
    if (subpathError(subInput) === null && joinSubpath(selectedPath, subInput) !== value.localDir) {
      setSubInput(current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `subInput` is what this resets: following it would undo typing
  }, [selectedPath, value.localDir]);
  const subError = subpathError(subInput);
  const localRepoUrl = isLocal ? repoUrlFromRemote(selectedDir?.repoUrl) : null;

  // Adopt a host / directory once the list is known: the first online host
  // and its first usable directory (a git checkout, for a Task).
  useEffect(() => {
    if (!isLocal || hosts.length === 0) return;
    const pickedHost = hosts.find((h) => h.id === value.localHostId)
      ? value.localHostId
      : (hosts.find((h) => h.state === "online") ?? hosts[0]).id;
    const hostDirs: HostDir[] = hosts.find((h) => h.id === pickedHost)?.dirs ?? [];
    const pickedDir = defaultDir(kind, hostDirs, value.localDir);
    if (pickedHost !== value.localHostId || pickedDir !== value.localDir) {
      onChange({ ...value, localHostId: pickedHost, localDir: pickedDir });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- adopts a host and directory; `value` and `onChange` are what it writes to
  }, [isLocal, hosts, kind, value.localHostId, value.localDir]);

  // Tell the parent which repo the chosen directory is a checkout of. Kept
  // behind a ref so an inline callback doesn't re-fire the effect every render.
  const repoCb = useRef(onRepoUrlChange);
  repoCb.current = onRepoUrlChange;
  const remoteRepoUrl = isRemote
    ? repoUrlFromRemote(value.remoteWorkspace?.repoUrl.trim() || undefined)
    : null;
  const reportedRepoUrl = isRemote ? remoteRepoUrl : localRepoUrl;
  useEffect(() => {
    repoCb.current?.(reportedRepoUrl);
  }, [reportedRepoUrl]);

  const agentBlocked = (isLocal || isRemote) && !!agentType && !agentRunsLocally(agentType);
  const { features } = useFeatures();
  const noCheckout = kind === "task" && !!host && dirs.length > 0 && !dirs.some((d) => d.repoUrl);
  const showAddDir = !!host && !dirsLocked && (addingDir || dirs.length === 0);

  // A directory just added through the daemon: take the host row it
  // answered with and select the directory in the same render, so the
  // adoption effect above sees both.
  const onDirAdded = (next: any, path: string) => {
    replaceHost(next);
    setAddingDir(false);
    const added = (next.dirs as HostDir[] | undefined)?.find((d) => d.path === path);
    if (added && usableDir(kind, added)) {
      onChange({ ...value, localHostId: next.id, localDir: path });
    } else if (added) {
      toast.warning("That directory isn't a git checkout", {
        description: "Work that opens a PR needs one. Pick Current directory to use it as it is.",
      });
    }
  };

  return (
    <div className={cn("space-y-3", className)}>
      <div
        className={
          compact
            ? "flex flex-wrap gap-1.5"
            : cn("grid grid-cols-1 gap-3", offerRemote ? "sm:grid-cols-3" : "sm:grid-cols-2")
        }
      >
        <LocationCard
          compact={compact}
          active={value.runTarget === "cluster"}
          onClick={() => onChange({ ...value, runTarget: "cluster", remoteWorkspace: null })}
          icon={<Server className="w-4 h-4" />}
          title="Optio pod"
          disabled={!!clusterDisabled}
          hint={clusterDisabled}
          description={
            kind === "task"
              ? "An isolated Kubernetes pod clones one of your registered repos into a fresh worktree. Uses the server's agent credentials."
              : "An isolated Kubernetes pod with no repo checkout. Uses the server's agent credentials and Connections."
          }
        />
        <LocationCard
          compact={compact}
          active={isLocal}
          onClick={() => onChange({ ...value, runTarget: "local", remoteWorkspace: null })}
          icon={<Laptop className="w-4 h-4" />}
          title="My machine"
          description={
            kind === "task"
              ? "A git checkout on a paired machine, with your local agent CLI and its login. The agent works on a branch there and opens the PR."
              : "A directory on a paired machine, with your local agent CLI and its login. The session shows up under Local too."
          }
          disabled={!!localDisabled}
          hint={
            localDisabled ? (
              localDisabled
            ) : noHosts && !isLocal ? (
              "None paired yet — pick it to see how."
            ) : loading && hosts.length === 0 ? (
              <span className="inline-flex items-center gap-1">
                <Loader2 className="w-3 h-3 animate-spin" /> Looking for your machines…
              </span>
            ) : null
          }
        />
        {offerRemote && (
          <LocationCard
            compact={compact}
            active={isRemote}
            onClick={() =>
              onChange({
                ...value,
                runTarget: "local",
                localHostId: "",
                localDir: "",
                remoteWorkspace: value.remoteWorkspace ?? EMPTY_REMOTE_WORKSPACE,
              })
            }
            icon={<Boxes className="w-4 h-4" />}
            title="A remote workspace"
            description={
              kind === "task"
                ? `A workspace from ${fromProviders}, in its image and network. It pairs itself, works on a branch in its checkout and opens the PR.`
                : `A workspace from ${fromProviders}, in its image and network. Optio starts it, and stops it when the run ends.`
            }
            disabled={!!remoteWorkspaceDisabled}
            hint={
              remoteWorkspaceDisabled
                ? remoteWorkspaceDisabled
                : workspaceConnections?.length === 0 && !isRemote
                  ? "No remote-workspace connection yet — pick it to see how."
                  : null
            }
          />
        )}
      </div>

      {isRemote && value.remoteWorkspace && (
        <RemoteWorkspaceLocationPanel
          value={value.remoteWorkspace}
          onChange={(remoteWorkspace) => onChange({ ...value, remoteWorkspace })}
          connections={workspaceConnections}
          kind={kind}
          inset={inset}
        />
      )}
      {isRemote && agentBlocked && (
        <p className="text-xs text-error">
          {agentType} can't run in a remote workspace — choose {localAgentChoices(features)}.
        </p>
      )}

      {isLocal && noHosts && (
        <div
          className={cn(
            "p-4 rounded-lg border border-border space-y-3",
            inset ? "bg-bg" : "bg-bg-card/60",
          )}
        >
          <div className="flex items-baseline justify-between gap-3">
            <p className="text-sm text-text">No machine is paired yet — pair this computer:</p>
            <Link
              href="/machines?pair=1"
              className="text-[11px] text-primary hover:underline shrink-0"
              target="_blank"
            >
              Machines ↗
            </Link>
          </div>
          <PairMachineGuide hosts={hosts} loading={loading} compact />
        </div>
      )}

      {isLocal && hosts.length > 0 && (
        <div
          className={cn(
            compact ? "space-y-2" : "p-4 rounded-lg border border-border space-y-3",
            !compact && (inset ? "bg-bg" : "bg-bg-card/60"),
          )}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-sm text-text-muted mb-1.5">Machine</label>
              <select
                aria-label="Machine"
                value={value.localHostId}
                onChange={(e) => onChange({ ...value, localHostId: e.target.value, localDir: "" })}
                className={inputClass({ size: compact ? "sm" : "md" })}
              >
                {hosts.map((h) => (
                  <option key={h.id} value={h.id}>
                    {h.name}
                    {h.state === "offline" ? " (offline)" : ""}
                  </option>
                ))}
              </select>
              {host?.state === "offline" && (
                <p className="text-[11px] text-text-muted/80 mt-1">
                  Offline — runs wait in the queue until this machine reconnects.
                </p>
              )}
            </div>
            <div>
              <label className="block text-sm text-text-muted mb-1.5">
                {kind === "task" ? "Checkout" : "Directory"}
              </label>
              <select
                aria-label={kind === "task" ? "Checkout" : "Directory"}
                value={selectedDir?.path ?? value.localDir}
                onChange={(e) => {
                  if (e.target.value === ADD_DIR) return setAddingDir(true);
                  setSubInput("");
                  onChange({ ...value, localDir: e.target.value });
                }}
                className={inputClass({ size: compact ? "sm" : "md", className: "font-mono" })}
              >
                {!value.localDir && (
                  <option value="">
                    {dirs.length === 0
                      ? "No directories yet"
                      : kind === "task"
                        ? "Pick a checkout…"
                        : "Pick a directory…"}
                  </option>
                )}
                {dirs.map((d) => (
                  <option key={d.path} value={d.path} disabled={!usableDir(kind, d)}>
                    {d.path}
                    {usableDir(kind, d) ? "" : " (not a git checkout)"}
                  </option>
                ))}
                {host && !dirsLocked && <option value={ADD_DIR}>+ Add a directory…</option>}
              </select>
              {host && dirs.length === 0 && dirsLocked && (
                <p className="text-[11px] text-text-muted/80 mt-1">
                  No directories on this machine. {dirsLocked}
                </p>
              )}
              {noCheckout && !showAddDir && (
                <p className="text-[11px] text-warning mt-1">
                  None of this machine's directories is a git checkout —{" "}
                  {dirsLocked ? (
                    <>
                      add one with{" "}
                      <code className="font-mono">optio local add &lt;repo-dir&gt;</code> there.
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setAddingDir(true)}
                      className="underline underline-offset-2 hover:text-text"
                    >
                      add one
                    </button>
                  )}
                </p>
              )}
            </div>
          </div>

          {selectedDir && (
            <div>
              <label className="block text-sm text-text-muted mb-1.5" htmlFor="local-subdir">
                Subdirectory <span className="text-text-muted/70">(optional)</span>
              </label>
              <div className="flex items-center gap-1 rounded-lg bg-bg border border-border px-3 py-2 text-sm font-mono focus-within:border-primary">
                <span className="text-text-muted/70 shrink-0 truncate max-w-[50%]">
                  {selectedDir.path.endsWith("/") ? selectedDir.path : `${selectedDir.path}/`}
                </span>
                <input
                  id="local-subdir"
                  value={subInput}
                  onChange={(e) => {
                    const sub = e.target.value;
                    setSubInput(sub);
                    // An invalid path still goes through (unnormalized) so the
                    // server refuses it rather than silently running in the root.
                    onChange({
                      ...value,
                      localDir:
                        subpathError(sub) === null
                          ? joinSubpath(selectedDir.path, sub)
                          : `${trimSlash(selectedDir.path)}/${sub.trim()}`,
                    });
                  }}
                  placeholder="e.g. packages/api"
                  spellCheck={false}
                  className="flex-1 min-w-0 bg-transparent focus:outline-none"
                />
              </div>
              {subError ? (
                <p className="text-[11px] text-error mt-1">{subError}</p>
              ) : (
                !compact && (
                  <p className="text-[11px] text-text-muted/80 mt-1">
                    Run in a folder inside it instead of the directory itself.
                  </p>
                )
              )}
            </div>
          )}

          {showAddDir && host && (
            <AddDirForm
              key={host.id}
              host={host}
              autoFocus={addingDir}
              onAdded={onDirAdded}
              onCancel={dirs.length > 0 ? () => setAddingDir(false) : undefined}
            />
          )}

          {kind === "task" && localRepoUrl && (
            <div className="flex items-center gap-2 text-xs text-text-muted">
              <GitBranch className="w-3.5 h-3.5 shrink-0 text-primary" />
              <span>
                Repository <span className="font-mono text-text">{shortRepo(localRepoUrl)}</span>
                <span className="text-text-muted/70"> — from the checkout's git remote</span>
              </span>
            </div>
          )}

          {!hideSessionMode && (
            <div>
              <label className="block text-sm text-text-muted mb-1.5">Then</label>
              <Segmented<LocalSessionMode>
                value={value.localSessionMode}
                onChange={(mode) => onChange({ ...value, localSessionMode: mode })}
                options={[
                  {
                    value: "headless",
                    label: "Exit when done",
                    icon: <Square className="w-3 h-3" />,
                  },
                  {
                    value: "interactive",
                    label: "Keep the session open",
                    icon: <MessageSquare className="w-3 h-3" />,
                  },
                ]}
              />
              <p className="text-[11px] text-text-muted/80 mt-1.5">
                {value.localSessionMode === "headless"
                  ? "The agent runs one turn in print mode and the run finishes when it exits. You can still resume the session as a chat afterwards."
                  : 'The agent stays at its prompt after the turn; the run keeps going until you close the session, and it lands in your "needs you" queue.'}
              </p>
            </div>
          )}

          {agentBlocked && (
            <p className="text-xs text-error">
              {agentType} can't run on your machine — choose {localAgentChoices(features)}.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function LocationCard({
  active,
  onClick,
  icon,
  title,
  compact,
  description,
  disabled,
  hint,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  title: string;
  compact: boolean;
  description: string;
  disabled?: boolean;
  hint?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={disabled ? undefined : onClick}
      disabled={disabled}
      aria-pressed={active}
      title={compact ? (typeof hint === "string" ? hint : description) : undefined}
      className={cn(
        "rounded-lg border text-left transition-all",
        compact ? "flex-1 px-2 py-1.5" : "p-3",
        active
          ? "border-primary bg-primary/5"
          : disabled
            ? "border-border bg-bg-card/40 opacity-60 cursor-not-allowed"
            : "border-border bg-bg-card hover:border-primary/40 cursor-pointer",
      )}
    >
      <div
        className={cn(
          "flex items-center gap-2",
          compact ? "justify-center whitespace-nowrap text-xs" : "mb-1 text-sm",
        )}
      >
        <span className={cn(active ? "text-primary" : "text-text-muted")}>{icon}</span>
        <span className="font-medium">{title}</span>
      </div>
      {!compact && <p className="text-xs text-text-muted leading-relaxed">{description}</p>}
      {!compact && hint && <p className="text-[11px] text-text-muted mt-2">{hint}</p>}
    </button>
  );
}
