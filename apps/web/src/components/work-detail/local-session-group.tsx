"use client";

import { type ReactNode, type ComponentProps, useEffect, useLayoutEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { api } from "@/lib/api-client";
import { terminalWorkHref } from "@/lib/work-href";
import { rememberSessionLayout, useSessionLayout } from "@/hooks/use-session-layout";
import { LocalWorkPane } from "@/components/local/local-work-pane";
import type { TerminalPane } from "@/components/local/terminal-pane";
import { useLocalFeed } from "@/components/local/local-feed";
import {
  addToSplit,
  parseSplit,
  splitHref,
  type SplitLayout,
} from "@/components/local/split-state";
import { useWorkSession } from "./session-context";
import { cn } from "@/lib/utils";
import { inputClass } from "@/components/ui/input";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Pane = Omit<ComponentProps<typeof TerminalPane>, "onTitle" | "embedded">;

/** A run follows retries unless the URL pins an exact attempt. Always check
 * that attempt against its parent, including bookmarks outside the live feed. */
export function LocalSessionGroup({
  id,
  parent,
  current,
  children,
}: {
  id: string;
  parent?: "taskId" | "workflowRunId";
  current: string | null;
  children: (pane: Pane | undefined, picker: ReactNode, currentHref: string) => ReactNode;
}) {
  useSessionLayout("local");
  const router = useRouter();
  const replaceLayout = (href: string) => router.replace(rememberSessionLayout(href));
  const pushLayout = (href: string) => router.push(rememberSessionLayout(href));
  const pathname = usePathname();
  const params = useSearchParams();
  const { terminals, hosts } = useLocalFeed();
  const requested = parent ? params.get("session") || null : null;
  const [checked, setChecked] = useState<{ id: string; valid: boolean } | null>(null);
  useEffect(() => {
    if (!requested || !parent) return;
    if (!UUID.test(requested)) {
      setChecked({ id: requested, valid: false });
      return;
    }
    let cancelled = false;
    api
      .getLocalTerminal(requested)
      .then(({ terminal }) => {
        if (!cancelled) setChecked({ id: requested, valid: terminal[parent] === id });
      })
      .catch(() => {
        if (!cancelled) setChecked({ id: requested, valid: false });
      });
    return () => {
      cancelled = true;
    };
  }, [requested, id, parent]);

  const primary = requested ?? current;
  const valid = !requested || (checked?.id === requested && checked.valid);
  const { split, layout } = parseSplit(params, primary ?? undefined);

  // Keep the rail in sync with the pane on its first visible frame, including
  // when the requested attempt has just finished validation.
  useLayoutEffect(() => {
    useWorkSession.setState({
      pathname,
      local: true,
      pod: false,
      terminalId: valid ? primary : null,
    });
  }, [valid, pathname, primary]);

  const baseHref = `${pathname}${params.size ? `?${params}` : ""}`;
  const href = (nextSplit: string[], nextLayout = layout) =>
    splitHref(primary ?? id, nextSplit, nextLayout, baseHref);
  const chooseSession = (session: string) => {
    const next = new URLSearchParams(params);
    if (session) next.set("session", session);
    else next.delete("session");
    // A former secondary may become the selected primary.
    pushLayout(
      splitHref(
        session || current || id,
        split,
        layout,
        `${pathname}${next.size ? `?${next}` : ""}`,
      ),
    );
  };
  // The shared feed contains the owner's 200 most recent sessions; exact older
  // bookmarks are validated separately and stay selectable even outside this window.
  const attempts = terminals
    .filter((t) => parent && t[parent] === id)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const older = attempts.filter((t) => t.id !== current);
  const picker =
    parent && (older.length > 0 || requested) ? (
      <label className="flex min-w-0 items-center gap-2 text-xs text-text-muted">
        Session
        <select
          aria-label={parent === "taskId" ? "Task session" : "Job session"}
          className={inputClass({ size: "sm", className: "min-w-0 max-w-64 py-1" })}
          value={requested ?? ""}
          onChange={(e) => chooseSession(e.target.value)}
        >
          <option value="">Latest session (follows retries)</option>
          {requested && requested === current && (
            <option value={requested}>Selected session · current</option>
          )}
          {older.map((t) => (
            <option key={t.id} value={t.id}>
              {new Date(t.createdAt).toLocaleString()} · {t.state}
            </option>
          ))}
          {requested && !attempts.some((t) => t.id === requested) && requested !== current && (
            <option value={requested}>Linked session</option>
          )}
        </select>
      </label>
    ) : null;

  if (!valid)
    return (
      <div className="p-6 text-sm text-text-muted" role="status">
        {checked?.id === requested
          ? "This session is unavailable or does not belong to this work."
          : "Loading session…"}
        {checked?.id === requested && (
          <button className="ml-2 text-primary underline" onClick={() => chooseSession("")}>
            Open current session
          </button>
        )}
      </div>
    );

  const paneIds: (string | null)[] = [primary, ...split];
  const paneProps = (terminalId: string, index: number) => ({
    terminalId,
    hosts,
    variant: index === 0 ? ("primary" as const) : ("split" as const),
    onDeleted: () => router.push("/work"),
    chrome: {
      paneCount: paneIds.length,
      layout,
      onLayout: (next: SplitLayout) => replaceLayout(href(split, next)),
      onOpenTerminal: (next: string) =>
        replaceLayout(href(addToSplit(primary ?? id, { split, layout }, next))),
      onClose: index ? () => replaceLayout(href(split.filter((t) => t !== terminalId))) : undefined,
      onFocus: index
        ? () =>
            pushLayout(
              splitHref(
                terminalId,
                [...(primary ? [primary] : []), ...split.filter((t) => t !== terminalId)],
                layout,
                terminalWorkHref(terminals.find((t) => t.id === terminalId) ?? { id: terminalId }),
              ),
            )
        : undefined,
    },
  });
  return (
    <div
      className={cn(
        "flex h-full min-h-0 min-w-0",
        layout === "cols" ? "flex-col md:flex-row" : "flex-col",
      )}
    >
      {paneIds.map((terminalId, index) => (
        <div
          key={index === 0 ? "primary" : terminalId}
          data-session-pane={terminalId ?? undefined}
          className={cn(
            "min-h-0 min-w-0 flex-1 basis-0",
            index > 0 &&
              (layout === "cols"
                ? "border-t md:border-t-0 md:border-l border-border"
                : "border-t border-border"),
          )}
        >
          {index === 0
            ? children(
                terminalId ? paneProps(terminalId, index) : undefined,
                picker,
                splitHref(current ?? id, split, layout, pathname),
              )
            : terminalId && <LocalWorkPane {...paneProps(terminalId, index)} />}
        </div>
      ))}
    </div>
  );
}
