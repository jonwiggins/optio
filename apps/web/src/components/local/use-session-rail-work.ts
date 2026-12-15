import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api-client";
import { useWorkFeed } from "@/hooks/use-work-feed";
import { reviewEntry, sessionEntries } from "./session-rail-model";

// The same authorization-scoped feed as /work. Reviews and runs older
// than the feed window must pass the detail endpoint's own access check.
export function useSessionRailWork(pathname: string, activeId: string | null) {
  const { rows, loading } = useWorkFeed();
  const entries = useMemo(() => sessionEntries(rows), [rows]);
  const [extra, setExtra] = useState<ReturnType<typeof reviewEntry>>();
  const missing = activeId && !loading && !rows.some((row) => row.id === activeId);
  useEffect(() => {
    if (!missing || !activeId) return;
    let cancelled = false;
    const load = async () => {
      try {
        const entry = pathname.startsWith("/reviews/")
          ? reviewEntry((await api.getPrReview(activeId)).review)
          : sessionEntries([(await api.getWork(activeId)).row])[0];
        if (!cancelled) setExtra(entry);
      } catch {
        if (!cancelled) setExtra(undefined);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [activeId, pathname, missing, rows]);
  return useMemo(
    () => (missing && extra && extra.id === activeId ? [...entries, extra] : entries),
    [missing, entries, extra, activeId],
  );
}

// The work projection shortens repos and can omit the branch. Only load
// the full searchable strings while the user is actually searching.
export function usePodSearch(searching: boolean) {
  const [details, setDetails] = useState(new Map<string, string>());
  useEffect(() => {
    if (!searching) return;
    let cancelled = false;
    api
      .listSessions({ limit: 100 })
      .then(({ sessions }) => {
        if (!cancelled)
          setDetails(new Map(sessions.map((s) => [s.id, `${s.repoUrl ?? ""} ${s.branch ?? ""}`])));
      })
      .catch(() => {
        /* The scoped work list is still searchable. */
      });
    return () => {
      cancelled = true;
    };
  }, [searching]);
  return details;
}

// A bookmarked attempt can predate the Local feed window. Keep it selectable
// only while it is the current authorized terminal.
export function useRailTerminals(terminals: any[], activeId: string | null, loaded: boolean) {
  const [extra, setExtra] = useState<any>(null);
  const missing = loaded && activeId && !terminals.some((t) => t.id === activeId);
  useEffect(() => {
    if (!missing || !activeId) return;
    let cancelled = false;
    api
      .getLocalTerminal(activeId)
      .then(({ terminal }) => {
        if (!cancelled) setExtra(terminal);
      })
      .catch(() => {
        if (!cancelled) setExtra(null);
      });
    return () => {
      cancelled = true;
    };
  }, [missing, activeId, terminals]);
  return useMemo(
    () => (missing && extra?.id === activeId ? [...terminals, extra] : terminals),
    [missing, terminals, extra, activeId],
  );
}
