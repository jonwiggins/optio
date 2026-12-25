"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalMachineSessionQuery, LocalMachineSessionsResponse } from "@optio/shared";
import { api } from "@/lib/api-client";
import { isInFolder } from "@/lib/machine-session-groups";

/** A page can come back empty while the machine still has transcripts to check: ask on, this often. */
const MAX_EMPTY_PAGES = 5;

interface Answer {
  /** The query it answers. */
  key: string;
  page: LocalMachineSessionsResponse | null;
  /** The last ask ended with nothing new and the machine still reading. */
  stalled: boolean;
  loading: boolean;
  error: string | null;
}

/**
 * The Claude Code and Codex sessions on one machine
 * (`GET /api/local/hosts/:id/sessions`), page by page. A new query starts
 * empty: rows, errors and late answers of the one before never stand in for
 * it. `folder` narrows what came back, here: the machine isn't asked about
 * it. Null `hostId` asks nothing.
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
  const key = JSON.stringify([hostId, search, agent, includeScripted, folder]);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(
    async (after: LocalMachineSessionsResponse | null) => {
      request.current?.abort();
      if (!hostId) return;
      const controller = new AbortController();
      request.current = controller;
      const update = (changes: Partial<Answer>) =>
        setAnswer((prev) => ({
          ...(prev?.key === key ? prev : { key, page: null, stalled: false }),
          loading: false,
          error: null,
          ...changes,
        }));
      update({ loading: true });
      try {
        let next = after;
        let added = 0;
        for (let i = 0; i < MAX_EMPTY_PAGES && !added; i++) {
          const res = await api.listMachineSessions(
            hostId,
            { search, agent, includeScripted, cursor: next?.nextCursor ?? undefined },
            controller.signal,
          );
          if (controller.signal.aborted) return;
          const have = new Set(next?.sessions.map((s) => s.sessionId));
          const fresh = res.sessions.filter(
            (s) => !have.has(s.sessionId) && (!folder || isInFolder(s.dir, folder)),
          );
          added = fresh.length;
          next = { ...res, sessions: [...(next?.sessions ?? []), ...fresh] };
          if (!res.nextCursor) break;
        }
        update({ page: next, stalled: !added && !!next?.nextCursor });
      } catch (err) {
        if (controller.signal.aborted) return;
        update({ error: err instanceof Error ? err.message : String(err) });
      }
    },
    [key, hostId, search, agent, includeScripted, folder],
  );

  useEffect(() => {
    void load(null);
    return () => request.current?.abort();
  }, [load]);

  const current = answer?.key === key ? answer : null;
  return {
    page: current?.page ?? null,
    stalled: current?.stalled ?? false,
    loading: current ? current.loading : !!hostId,
    error: current?.error ?? null,
    refetch: () => void load(null),
    loadMore: () => void load(current?.page ?? null),
  };
}
