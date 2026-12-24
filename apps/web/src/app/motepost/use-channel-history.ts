"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MotePostFeed } from "@optio/shared";
import { api } from "@/lib/api-client";

type Request = Parameters<typeof api.readMotePostFeed>[0];
type Action = "reset" | "older" | "refresh" | "sent";

// The relay returns newest first. Extend either end of an existing chat, keeping
// the cursor for its oldest page. A busy channel can outrun one refresh window.
function combine(current: MotePostFeed, page: MotePostFeed, older: boolean): MotePostFeed {
  const [head, tail] = older ? [current, page] : [page, current];
  const posts = new Map(head.posts.map((post) => [post.id, post]));
  const overlap = tail.posts.some((post) => posts.has(post.id));
  for (const post of tail.posts) posts.set(post.id, post);
  return {
    posts: [...posts.values()].sort((a, b) => b.created - a.created),
    next: older || overlap ? tail.next : page.next,
  };
}

// Keep an actual row fixed on screen. Measuring just scrollHeight would also
// count new replies at the bottom and the changed height of grouped posts.
function capturePosition(el: HTMLDivElement, older: boolean) {
  const top = el.getBoundingClientRect().top;
  const previousHeight = el.scrollHeight;
  const anchors: { row: HTMLElement; offset: number }[] = [];
  for (const row of el.querySelectorAll<HTMLElement>("article")) {
    // The opener stays above all pages, so anchor the first reply instead.
    if (older && row.hasAttribute("data-thread-opener")) continue;
    const rect = row.getBoundingClientRect();
    if (rect.top > top + el.clientHeight) break;
    if (rect.bottom > top) anchors.push({ row, offset: rect.top - top });
  }
  return () => {
    const anchor = anchors.find((a) => a.row.isConnected);
    if (anchor)
      el.scrollTop +=
        anchor.row.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.offset;
    else if (older) el.scrollTop += el.scrollHeight - previousHeight;
  };
}

export function useChannelHistory(
  { channelId, group, sessionId, view, thread, search }: Request,
  revision: number,
) {
  const [history, setHistory] = useState<string[]>([]);
  const [cursorQuery, setCursorQuery] = useState(search);
  if (cursorQuery !== search) {
    setCursorQuery(search);
    setHistory([]);
  }
  const before = history.at(-1);
  const [feed, setFeed] = useState<MotePostFeed | null>();
  const [stale, setStale] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const snapshot = useRef<MotePostFeed | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const sequence = useRef<symbol | null>(null);
  const stick = useRef(true);
  const restore = useRef<(() => void) | null>(null);
  const sync = useCallback(
    async (action: Action = "refresh") => {
      const older = action === "older";
      const reset = action === "reset";
      const current = snapshot.current;
      if (older && (!current?.next || sequence.current)) return;
      const ticket = Symbol();
      sequence.current = ticket;
      setLoadingOlder(older);
      if (reset) {
        setFeed(undefined);
        snapshot.current = null;
        stick.current = true;
        if (scroll.current) scroll.current.scrollTop = 0;
      }
      try {
        const page = await api.readMotePostFeed({
          channelId,
          group,
          sessionId,
          view,
          thread,
          search,
          before: older ? current?.next : before,
        });
        if (ticket !== sequence.current) return;
        const merged = !reset && current && view === "chat" ? combine(current, page, older) : page;
        const el = scroll.current;
        if (el && view === "chat") {
          stick.current = !older && (action === "sent" || reset || !current || stick.current);
          if (!stick.current) restore.current = capturePosition(el, older);
        }
        snapshot.current = merged;
        setStale(false);
        setFeed(merged);
      } catch (error) {
        if (ticket !== sequence.current) return;
        const status = (error as { status?: number }).status;
        if (reset || status === 401 || status === 403 || status === 404) {
          snapshot.current = null;
          setFeed(null);
        } else setStale(true);
        throw error;
      } finally {
        if (ticket === sequence.current) {
          sequence.current = null;
          setLoadingOlder(false);
        }
      }
    },
    [channelId, group, sessionId, view, thread, search, before],
  );

  useEffect(() => {
    void sync("reset").catch(() => {});
    return () => {
      sequence.current = null;
    };
  }, [sync]);
  useEffect(() => {
    const tick = () => {
      if (
        !before &&
        !sequence.current &&
        !document.hidden &&
        scroll.current?.getClientRects().length
      )
        void sync().catch(() => {});
    };
    // A reply posted from the adjacent pane updates its count immediately.
    if (revision) tick();
    const timer = window.setInterval(tick, 8000);
    return () => window.clearInterval(timer);
  }, [sync, before, revision]);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || view !== "chat" || !feed) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else restore.current?.();
    restore.current = null;
  }, [feed, view]);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || view !== "chat" || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [view]);

  const loadOlder = () => void sync("older").catch(() => {});
  const onScroll = () => {
    const el = scroll.current;
    if (!el || view !== "chat") return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 40 && el.scrollHeight > el.clientHeight && !stick.current) loadOlder();
  };
  return {
    feed,
    scroll,
    stale,
    onScroll,
    history,
    setHistory,
    before,
    loadingOlder,
    loadOlder,
    sync,
  };
}
