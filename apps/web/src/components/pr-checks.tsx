"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  CheckCircle2,
  ChevronDown,
  CircleMinus,
  Clock,
  ExternalLink,
  Loader2,
  RefreshCw,
  XCircle,
} from "lucide-react";
import { parsePrUrl, prCheckLink, type RepoIdentifier } from "@optio/shared";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/utils";

type Snapshot = Awaited<ReturnType<typeof api.getPrChecks>>;

function describe(status: string) {
  switch (status) {
    case "success":
      return { label: "Passed", Icon: CheckCircle2, color: "text-success", order: 3 };
    case "failure":
    case "failed":
    case "error":
    case "timed_out":
    case "startup_failure":
    case "action_required":
    case "stale":
      return {
        label: status === "failure" || status === "failed" ? "Failed" : humanize(status),
        Icon: XCircle,
        color: "text-error",
        order: 0,
      };
    case "running":
    case "in_progress":
      return { label: "Running", Icon: Loader2, color: "text-warning", order: 1 };
    case "requested":
    case "created":
    case "queued":
    case "waiting":
    case "waiting_for_resource":
    case "preparing":
    case "pending":
    case "scheduled":
    case "manual":
      return { label: humanize(status), Icon: Clock, color: "text-warning", order: 1 };
    default:
      return {
        label: status === "canceled" ? "Cancelled" : humanize(status),
        Icon: CircleMinus,
        color: "text-text-muted",
        order: 2,
      };
  }
}

function humanize(status: string) {
  return status ? status[0].toUpperCase() + status.slice(1).replaceAll("_", " ") : "Unknown";
}

/** Rebuild the provider link. Terminal text may include a query, fragment or credentials. */
function providerChecks(repo: RepoIdentifier & { prNumber: number }) {
  const parts = [...repo.owner.split("/"), repo.repo];
  if (!parts.every((part) => /^[\w.-]+$/.test(part) && part !== "." && part !== "..")) return;
  if (repo.host === "github.com" && parts.length === 2)
    return {
      label: "View checks on GitHub",
      href: `https://github.com/${repo.owner}/${repo.repo}/pull/${repo.prNumber}/checks`,
    };
  if (repo.host === "gitlab.com")
    return {
      label: "View pipelines on GitLab",
      href: `https://gitlab.com/${repo.owner}/${repo.repo}/-/merge_requests/${repo.prNumber}/pipelines`,
    };
  return undefined;
}

/** Mounted only while expanded. Poll after each read finishes, and never
 * overwrite a newer PR's snapshot with an older response. */
function CheckList({
  prUrl,
  repo,
  sessionId,
  taskId,
}: {
  prUrl: string;
  sessionId?: string;
  taskId?: string;
  repo: RepoIdentifier & { prNumber: number };
}) {
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      let poll = false;
      setLoading(true);
      setError(undefined);
      try {
        const snapshot = await api.getPrChecks(prUrl, signal, { sessionId, taskId });
        if (signal.aborted) return;
        poll = true;
        setData(snapshot);
      } catch (err) {
        if (signal.aborted) return;
        setData(undefined);
        const { status, body } = err as { status?: number; body?: { error?: string } };
        if (status === 404) {
          setError(
            body?.error === "PR unavailable in this workspace"
              ? "Optio can’t read this PR here. Check the workspace or ask an admin to add the repository under Repos."
              : "This server doesn’t offer CI details. Check that the Optio web and API versions match.",
          );
        } else if (status === 429) {
          setError("Too many check requests. Wait a minute before refreshing.");
        } else {
          setError("Couldn’t load CI checks. Check repository permissions or try refreshing.");
        }
      } finally {
        if (!signal.aborted) {
          setLoading(false);
          if (poll) timer = setTimeout(read, 30_000);
        }
      }
    };
    // An immediately unmounted disclosure (including Strict Mode’s probe) needs no request.
    timer = setTimeout(read, 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [prUrl, refresh, sessionId, taskId]);

  const provider = (error || data?.sessionSnapshot) && providerChecks(repo);
  const rows = data?.checks
    .map((check) => ({ ...check, ...describe(check.status) }))
    .sort((a, b) => a.order - b.order);
  return (
    <>
      <span className="sticky top-0 flex items-center gap-2 bg-bg-card px-3 py-2 border-b border-border">
        <span className="font-semibold text-xs text-text">
          CI checks{rows && ` · ${rows.length}`}
        </span>
        <span>#{repo.prNumber}</span>
        {data && (
          <code className="text-[11px]" title={data.headSha}>
            {data.headSha.slice(0, 7)}
          </code>
        )}
        <button
          type="button"
          aria-label="Refresh checks"
          title="Refresh checks"
          disabled={loading}
          onClick={() => setRefresh((n) => n + 1)}
          className="ml-auto rounded-md p-1 hover:bg-bg-hover hover:text-text disabled:opacity-50"
        >
          <RefreshCw className={cn("size-3.5", loading && "motion-safe:animate-spin")} />
        </button>
      </span>
      {(!data || !rows?.length) && (
        <span role="status" className="block px-3 py-3">
          {error ??
            (loading
              ? "Loading checks…"
              : data?.partial
                ? "No visible checks for this commit."
                : "No checks reported for this commit.")}
        </span>
      )}
      {provider && (
        <a
          href={provider.href}
          className="block px-3 pb-3 text-primary hover:underline"
          target="_blank"
          rel="noopener noreferrer"
        >
          {provider.label}
          <ExternalLink aria-hidden className="inline-block ml-1 size-3" />
        </a>
      )}
      {data?.sessionSnapshot ? (
        <span className="block px-3 py-1">
          Showing the session badge’s results. These may summarize entire workflows or omit external
          checks.
        </span>
      ) : (
        data?.partial && (
          <span role="status" className="block px-3 py-1 text-warning">
            Some checks may be missing.
          </span>
        )
      )}
      {data?.workflowsOnly && (
        <span className="block px-3 py-1">
          GitHub returned workflows instead of individual jobs.
        </span>
      )}
      <span role="list" className="block divide-y divide-border/60">
        {rows?.map(({ name, url, optional, label, Icon, color }, index) => {
          const href = prCheckLink(repo, url);
          return (
            <span
              role="listitem"
              key={`${name}:${index}`}
              className="flex items-center gap-2.5 px-3 py-2"
            >
              <Icon
                aria-hidden
                className={cn(
                  "shrink-0 size-3.5",
                  color,
                  Icon === Loader2 && "motion-safe:animate-spin",
                )}
              />
              <span className="min-w-0 flex-1 text-text [overflow-wrap:anywhere]">
                {href ? (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:underline hover:text-primary"
                  >
                    {name}
                    <ExternalLink
                      aria-hidden
                      className="inline-block ml-1 size-2.5 text-text-muted"
                    />
                  </a>
                ) : (
                  name
                )}
                {optional && <span className="ml-1 text-[11px] text-text-muted">(optional)</span>}
              </span>
              <span className={cn("max-w-[40%] text-right text-[11px] font-medium", color)}>
                {label}
              </span>
            </span>
          );
        })}
      </span>
    </>
  );
}

/** Only add a new CI control where details can be requested. */
export function prCheckTarget(prUrl?: string | null) {
  const repo = prUrl && parsePrUrl(prUrl);
  return repo && (repo.platform === "github" || repo.platform === "gitlab") ? repo : null;
}

/** A native popover keeps the card outside clipping containers, dismisses
 * on Escape/outside click and lets the keyboard reach job links with Tab. */
export function PrChecks({
  prUrl,
  headSha,
  sessionId,
  taskId,
  children,
  label,
  className,
}: {
  prUrl?: string | null;
  headSha?: string | null;
  sessionId?: string;
  taskId?: string;
  children?: ReactNode;
  label?: string;
  className?: string;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const panel = card.current;
    const button = trigger.current;
    if (!open || !panel || !button) return;
    const place = () => {
      const anchor = button.getBoundingClientRect();
      const above = anchor.top - 18;
      const below = window.innerHeight - anchor.bottom - 18;
      const upwards = below < 320 && above > below;
      panel.style.maxHeight = `${Math.max(120, upwards ? above : below)}px`;
      panel.style.left = `${Math.max(12, Math.min(anchor.left, window.innerWidth - panel.offsetWidth - 12))}px`;
      panel.style.top = `${Math.max(12, upwards ? anchor.top - panel.offsetHeight - 6 : anchor.bottom + 6)}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  const repo = prCheckTarget(prUrl);
  if (!prUrl || !repo) return children ?? null;
  return (
    <>
      <button
        type="button"
        ref={trigger}
        popoverTarget={id}
        aria-controls={id}
        aria-expanded={open}
        aria-label={label}
        title="Show individual CI checks"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        className={cn(
          "inline-flex shrink-0 items-center gap-0.5 rounded-md text-text-muted hover:text-text hover:bg-bg-hover focus-visible:ring-2 focus-visible:ring-primary",
          className,
        )}
      >
        {children}
        <ChevronDown aria-hidden className={cn("size-3", open && "rotate-180")} />
      </button>
      <span
        ref={card}
        id={id}
        popover="auto"
        role="dialog"
        aria-label="CI checks"
        onToggle={(e) => setOpen(e.newState === "open")}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        className="fixed inset-auto m-0 w-96 max-w-[calc(100vw-1.5rem)] overflow-auto overscroll-contain rounded-xl border border-border bg-bg-card p-0 text-left font-sans text-xs leading-4 font-normal whitespace-normal text-text-muted shadow-xl shadow-black/20"
      >
        {open && (
          <CheckList
            key={`${sessionId ?? ""}:${taskId ?? ""}:${prUrl}:${headSha ?? ""}`}
            prUrl={prUrl}
            repo={repo}
            sessionId={sessionId}
            taskId={taskId}
          />
        )}
      </span>
    </>
  );
}
