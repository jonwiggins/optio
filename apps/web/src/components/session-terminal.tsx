"use client";

import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { installTouchWheel } from "@/lib/terminal-touch";
import { installWheel } from "@/lib/terminal-wheel";
import { installTerminalLinks } from "@/lib/terminal-links";
import { installTerminalClipboard } from "@/lib/terminal-clipboard";
import { createTerminal } from "@/lib/xterm-setup";
import "@xterm/xterm/css/xterm.css";
import { createPodLinkScanner } from "@optio/shared";
import {
  altArrowSequence,
  isShiftEnter,
  SHIFT_ENTER_SEQUENCE,
} from "@/components/local/conn-state";
import type { WorkLink } from "@optio/shared";
import { getWsBaseUrl } from "@/lib/ws-client.js";

export function SessionTerminal({
  sessionId,
  terminal,
  agentShell = false,
  agentTurnId,
  repoUrl,
  onLinks,
  onSendToAgent,
}: {
  sessionId: string;
  terminal?: "1" | "2";
  agentShell?: boolean;
  agentTurnId?: string;
  repoUrl?: string;
  onLinks?: (links: WorkLink[]) => void;
  onSendToAgent?: (text: string) => void;
}) {
  const onLinksRef = useRef(onLinks);
  onLinksRef.current = onLinks;
  const selectionRef = useRef("");
  const [hasSelection, setHasSelection] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const [retryable, setRetryable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [connection, setConnection] = useState("Connecting");

  useEffect(() => {
    if (!containerRef.current) return;

    const term = createTerminal({ fontSize: 13 });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    installTerminalLinks(term);
    // Only the user can copy out of the agent terminal. A TUI can emit
    // tool output containing arbitrary clipboard control sequences.
    const uninstallClipboard = installTerminalClipboard(term, containerRef.current, {
      replaying: () => !!agentTurnId,
    });
    const container = containerRef.current;
    const uninstallTouchScroll = installTouchWheel(term, container);
    const uninstallWheel = installWheel(term, container);
    let opened = false;
    const fit = () => {
      if (disposed || !opened || !container.clientWidth || !container.clientHeight) return;
      fitAddon.fit();
    };
    // Cancel the first StrictMode mount before xterm schedules renderer work.
    const openFrame = requestAnimationFrame(() => {
      if (disposed) return;
      term.open(container);
      opened = true;
      fit();
    });

    let ws: WebSocket;
    let ready = false;
    const scan = createPodLinkScanner(repoUrl);
    const decoder = new TextDecoder();
    let output = "";
    let scanTimer: ReturnType<typeof setTimeout> | undefined;
    const scanOutput = () => {
      scanTimer = undefined;
      if (disposed) return;
      onLinksRef.current?.(scan(output, term.cols));
      output = "";
    };
    const writeOutput = (data: string | Uint8Array) => {
      // Raw agent output can include private URLs. Do not promote it into work links.
      if (agentTurnId) return term.write(data);
      output = (
        output + (typeof data === "string" ? data : decoder.decode(data, { stream: true }))
      ).slice(-65536);
      if (!scanTimer) scanTimer = setTimeout(scanOutput, 150);
      term.write(data);
    };
    term.onSelectionChange(() => {
      selectionRef.current = term.getSelection();
      setHasSelection(!!selectionRef.current.trim());
    });
    term.attachCustomKeyEventHandler((event) => {
      // ⌥←/⌥→ and Alt+arrows as they were before xterm.js 6 (altArrowSequence).
      const arrow = altArrowSequence(event);
      if (arrow !== null) {
        event.preventDefault();
        term.input(arrow, true);
        return false;
      }
      if (!isShiftEnter(event)) return true;
      if (ready && ws?.readyState === WebSocket.OPEN) ws.send(SHIFT_ENTER_SEQUENCE);
      return false;
    });
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      setConnection("Reconnecting");
      let rejected = false;
      ready = false;
      setRetryable(false);
      const query = agentTurnId
        ? `?terminal=agent&turnId=${encodeURIComponent(agentTurnId)}`
        : terminal
          ? `?terminal=${terminal}`
          : "";
      ws = new WebSocket(`${getWsBaseUrl()}/ws/sessions/${sessionId}/terminal${query}`);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        if (disposed) return;
        ready = !agentShell && !agentTurnId;
        setConnection(
          agentTurnId
            ? "Attaching to the agent…"
            : agentShell
              ? "Provisioning checkout…"
              : "Connected",
        );
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      };
      ws.onmessage = (msg) => {
        if (disposed) return;
        if (typeof msg.data === "string") {
          try {
            const parsed = JSON.parse(msg.data);
            if (parsed.type === "terminal_ready") {
              ready = true;
              setConnection("Connected");
              return;
            }
            if (parsed.error) {
              ready = false;
              rejected = true;
              setRetryable(true);
              setConnection(parsed.error);
              return;
            }
          } catch {
            /* Terminal output. */
          }
          writeOutput(msg.data);
        } else writeOutput(new Uint8Array(msg.data));
      };
      ws.onclose = (event) => {
        if (disposed) return;
        ready = false;
        if (event.code === 4403 || event.code === 4401) {
          if (agentTurnId) {
            setRetryable(false);
            term.reset();
          }
          setConnection("Session access ended");
          return;
        }
        if (rejected) return;
        setConnection("Reconnecting to the session");
        retry = setTimeout(connect, 2000);
      };
    };
    connect();

    term.onData((data) => {
      if (ready && ws.readyState === WebSocket.OPEN) {
        ws.send(data);
      }
    });

    term.onResize(({ cols, rows }) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols, rows }));
      }
    });

    const resizeObserver = new ResizeObserver(fit);
    resizeObserver.observe(containerRef.current);

    return () => {
      disposed = true;
      cancelAnimationFrame(openFrame);
      clearTimeout(retry);
      clearTimeout(scanTimer);
      uninstallClipboard();
      uninstallTouchScroll();
      uninstallWheel();
      resizeObserver.disconnect();
      ws.close();
      term.dispose();
    };
  }, [sessionId, terminal, repoUrl, agentShell, agentTurnId, attempt]);

  return (
    <div className="h-full min-h-0 flex flex-col bg-[#09090b]">
      {connection !== "Connected" && (
        <div role="status" className="shrink-0 px-3 py-1 text-xs text-warning">
          {connection}
          {retryable && (
            <button
              type="button"
              className="ml-2 underline"
              onClick={() => setAttempt((n) => n + 1)}
            >
              Retry terminal
            </button>
          )}
        </div>
      )}
      {onSendToAgent && hasSelection && (
        <div className="shrink-0 px-3 py-1 border-b border-border text-xs">
          <button
            type="button"
            className="text-primary hover:underline"
            onClick={() => onSendToAgent(selectionRef.current)}
          >
            Send selection to agent
          </button>
        </div>
      )}
      <div ref={containerRef} className="session-xterm flex-1 min-h-0" />
    </div>
  );
}
