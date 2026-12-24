"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { api } from "@/lib/api-client";
import { terminalWorkHref } from "@/lib/work-href";
import { usePageTitle } from "@/hooks/use-page-title";
import { TerminalPane } from "@/components/local/terminal-pane";
import { LocalSessionGroup } from "./local-session-group";
import { TaskWorkspace } from "@/components/tasks/task-workspace";
import { PodWorkDetail } from "./pod-work-detail";
import { SessionSkeleton } from "@/components/skeleton";
import { useWorkSession } from "./session-context";

type Resolved = { kind: "task" | "terminal" | "pod"; work: any };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function WorkDetail({ id }: { id: string }) {
  const router = useRouter();
  const [resolved, setResolved] = useState<Resolved | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const pathname = usePathname();
  useEffect(() => {
    if (!resolved && !error) return;
    const local = !error && (resolved?.kind === "terminal" || resolved?.work.runTarget === "local");
    // Resolution ends the shell's pending navigation. Unmount must not clear
    // the previous session while the next work page is still loading.
    if (!local)
      useWorkSession.setState({
        pathname,
        local: false,
        pod: resolved?.kind === "pod",
        terminalId: null,
      });
  }, [pathname, resolved, error]);
  useEffect(() => {
    let cancelled = false;
    setError(null);
    // Resolve once. TaskWorkspace owns live task updates; the shared Local feed owns sessions.
    const redirect = (href: string) => {
      if (cancelled) return;
      const [path, query] = href.split("?", 2);
      const params = new URLSearchParams(window.location.search);
      new URLSearchParams(query).forEach((value, key) => params.set(key, value));
      router.replace(`${path}${params.size ? `?${params}` : ""}${window.location.hash}`);
    };
    (async () => {
      try {
        const result = await api.getWork(id);
        if (cancelled) return;
        if (result.source === "repo-task") setResolved({ kind: "task", work: result.work });
        else if (result.source === "local-terminal")
          setResolved({ kind: "terminal", work: result.work });
        else if (result.source === "pod-session") setResolved({ kind: "pod", work: result.work });
        else redirect(result.row.href);
      } catch {
        // Linked terminals are omitted from /api/work to avoid duplicate list rows.
        // Resolve old bookmarks using the terminal endpoint's own access checks.
        try {
          const { terminal } = await api.getLocalTerminal(id);
          if (cancelled) return;
          if (terminal.taskId) redirect(terminalWorkHref(terminal));
          else setResolved({ kind: "terminal", work: terminal });
        } catch {
          // A readable attempt remains useful even if its parent task was removed
          // or its owner can no longer read that task. Never infer task access from it.
          const selected = new URLSearchParams(window.location.search).get("session");
          if (selected && UUID.test(selected)) {
            try {
              const { terminal } = await api.getLocalTerminal(selected);
              if (terminal.taskId === id) {
                if (!cancelled) setResolved({ kind: "terminal", work: terminal });
                return;
              }
            } catch {
              /* Leave the unavailable-work message below. */
            }
          }
          try {
            const { review } = await api.getPrReview(id);
            if (review) redirect(`/reviews/${id}`);
          } catch {
            if (!cancelled)
              setError(
                "Work could not be loaded. It may be unavailable or you may not have access.",
              );
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, router, reload]);

  if (error)
    return (
      <div role="alert" className="p-6 text-sm text-text-muted">
        {error}{" "}
        <button className="ml-2 text-primary underline" onClick={() => setReload((n) => n + 1)}>
          Try again
        </button>
      </div>
    );
  if (!resolved) return <SessionSkeleton />;
  if (resolved.kind === "pod") return <PodWorkDetail key={id} id={id} />;
  return <Workspace id={id} resolved={resolved} />;
}

function Workspace({ id, resolved }: { id: string; resolved: Resolved }) {
  const [task, setTask] = useState(resolved.kind === "task" ? resolved.work : null);
  const [title, setTitle] = useState(resolved.work.title ?? "Work");
  usePageTitle(title);
  const onTitle = useCallback((value: string) => setTitle(value), []);
  const onTask = useCallback((value: any) => setTask(value), []);
  if (task && task.runTarget !== "local") {
    return <TaskWorkspace id={id} onTask={onTask} onTitle={onTitle} />;
  }
  return (
    <LocalSessionGroup
      id={id}
      parent={task ? "taskId" : undefined}
      current={task ? (task.localTerminalId ?? null) : resolved.work.id}
    >
      {(pane, picker, currentHref) =>
        task ? (
          <TaskWorkspace
            id={id}
            onTask={onTask}
            onTitle={onTitle}
            sessionPicker={picker}
            currentSessionHref={currentHref}
            localPane={pane}
          />
        ) : (
          pane && <TerminalPane {...pane} onTitle={onTitle} />
        )
      }
    </LocalSessionGroup>
  );
}
