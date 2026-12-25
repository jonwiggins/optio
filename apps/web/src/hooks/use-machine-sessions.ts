"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalMachineSessionQuery, LocalMachineSessionsResponse } from "@optio/shared";
import { api } from "@/lib/api-client";
import { isInFolder } from "@/lib/machine-session-groups";

/** A page can come back empty while the machine still has transcripts to check: ask on, this often. */
const MAX_EMPTY_PAGES = 5;

/**
 * The Claude Code and Codex sessions on one machine
 * (`GET /api/local/hosts/:id/sessions`), page by page. A new query replaces
 * the list, and an answer to an older one is dropped. `folder` narrows what
 * came back, here: the machine isn't asked about it. Null `hostId` asks nothing.
 */
export function useMachineSessions(
  hostId: string | null,
  {
    search,
    agent,
    includeScripted,
    folder,
  }: LocalMachineSessionQuery & { /** A shared folder. */ folder?: string },
) {
  const [page, setPage] = useState<LocalMachineSessionsResponse | null>(null);
  /** The last ask ended with nothing new and the machine still reading. */
  const [stalled, setStalled] = useState(false);
  const [loading, setLoading] = useState(!!hostId);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(
    async (after: LocalMachineSessionsResponse | null) => {
      request.current?.abort();
      if (!hostId) {
        setPage(null);
        setLoading(false);
        return;
      }
      const controller = new AbortController();
      request.current = controller;
      setLoading(true);
      setError(null);
      try {
        let next = after;
        let added = 0;
        for (let i = 0; i < MAX_EMPTY_PAGES && !added; i++) {
          const answer = await api.listMachineSessions(
            hostId,
            { search, agent, includeScripted, cursor: next?.nextCursor ?? undefined },
            controller.signal,
          );
          if (controller.signal.aborted) return;
          const have = new Set(next?.sessions.map((s) => s.sessionId));
          const fresh = answer.sessions.filter(
            (s) => !have.has(s.sessionId) && (!folder || isInFolder(s.dir, folder)),
          );
          added = fresh.length;
          next = { ...answer, sessions: [...(next?.sessions ?? []), ...fresh] };
          if (!answer.nextCursor) break;
        }
        setPage(next);
        setStalled(!added && !!next?.nextCursor);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
      }
      setLoading(false);
    },
    [hostId, search, agent, includeScripted, folder],
  );

  useEffect(() => {
    void load(null);
    return () => request.current?.abort();
  }, [load]);

  return {
    page,
    stalled,
    loading,
    error,
    refetch: () => void load(null),
    loadMore: () => void load(page),
  };
}
