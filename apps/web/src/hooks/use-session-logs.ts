"use client";

import type { OptioPendingAction } from "./use-optio-chat";
import { useState, useEffect, useRef, useCallback } from "react";
import { api } from "@/lib/api-client";
import { getWsBaseUrl } from "@/lib/ws-client.js";
import type { LogEntry } from "@/hooks/use-logs";
import type { UserMessage } from "@/components/log-viewer";

export type SessionStatus = "connecting" | "ready" | "thinking" | "idle" | "error" | "disconnected";

interface AgentTerminal {
  turnId: string | null;
  state: "starting" | "working" | "needs_input" | "stalled" | "ended";
}

interface ChatEventWire {
  taskId: string;
  timestamp: string;
  sessionId?: string;
  type: "text" | "tool_use" | "tool_result" | "thinking" | "system" | "error" | "info";
  content: string;
  metadata?: Record<string, unknown>;
}

interface UseSessionLogsOpts {
  onCostUpdate?: (costUsd: number) => void;
  readOnly?: boolean;
}

const HISTORICAL_LIMIT = 5000;

/**
 * Supplies session history and live events to the shared conversation, and
 * owns pod-specific controls such as approvals, queuing and interruption.
 *
 * Loads persisted chat history from `GET /api/sessions/:id/chat` first, then
 * connects the WebSocket for live tail. Live events that arrive before
 * history resolves are buffered and deduplicated against history on merge —
 * mirrors the pattern used by `useLogs` and `useWorkflowRunLogs`.
 */
export function useSessionLogs(sessionId: string, opts: UseSessionLogsOpts = {}) {
  const [queuedMessages, setQueuedMessages] = useState<{ requestId: string; content: string }[]>(
    [],
  );
  const [canQueue, setCanQueue] = useState(false);
  const queueSupported = useRef(false);
  const [approvals, setApprovals] = useState<OptioPendingAction[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [userMessages, setUserMessages] = useState<(UserMessage & { requestId?: string })[]>([]);
  const [agentTerminal, setAgentTerminal] = useState<AgentTerminal | null>(null);
  const [savedPrompt, setSavedPrompt] = useState("");
  const [starting, setStarting] = useState(false);
  const [recoverStart, setRecoverStart] = useState(false);
  const [provisioning, setProvisioning] = useState(false);
  const [blocked, setBlocked] = useState<"credentials" | "error" | null>(null);
  const [status, setStatus] = useState<SessionStatus>("connecting");
  const [model, setModelState] = useState<string>("sonnet");
  const [costUsd, setCostUsd] = useState(0);
  const [capped, setCapped] = useState(false);

  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const ownRequests = useRef(new Set<string>());
  const wsRef = useRef<WebSocket | null>(null);
  const onCostUpdateRef = useRef(opts.onCostUpdate);
  onCostUpdateRef.current = opts.onCostUpdate;

  useEffect(() => {
    if (!sessionId) return;

    // Buffer live events until historical chat is merged into state. `merged`
    // flips to true only AFTER setLogs is called with historical data,
    // closing the race where live events bypass dedup.
    const pendingLive: LogEntry[] = [];
    const historyStartedAt = new Date().toISOString();
    let merged = false;
    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    setStatus("connecting");
    setAgentTerminal(null);
    setSavedPrompt("");
    setStarting(false);
    setRecoverStart(false);
    setProvisioning(false);
    setBlocked(null);

    const ws = opts.readOnly
      ? null
      : new WebSocket(`${getWsBaseUrl()}/ws/sessions/${sessionId}/chat`);
    wsRef.current = ws;

    const appendLive = (entry: LogEntry) => {
      if (!merged) {
        pendingLive.push(entry);
        return;
      }
      setLogs((prev) => {
        // Dedup: skip if the last entry has identical content + type + timestamp
        const last = prev[prev.length - 1];
        if (
          last &&
          last.content === entry.content &&
          last.logType === entry.logType &&
          last.timestamp === entry.timestamp
        ) {
          return prev;
        }
        return [...prev, entry];
      });
    };

    if (ws) {
      ws.onopen = () => setStatus("ready");
      ws.onclose = (event) => {
        if (disposed) return;
        setStatus("disconnected");
        setAgentTerminal(null);
        if (event.code !== 4403 && event.code !== 4401)
          reconnectTimer = setTimeout(() => setConnectionAttempt((n) => n + 1), 2000);
      };
      ws.onerror = () => setStatus("error");

      ws.onmessage = (raw) => {
        if (disposed) return;
        let msg: any;
        try {
          msg = JSON.parse(raw.data);
        } catch {
          return;
        }
        switch (msg.type) {
          case "agent_terminal":
            // Ignore a delayed end notification for an earlier turn.
            setAgentTerminal((current) =>
              msg.state === "ended" && msg.turnId && current && current.turnId !== msg.turnId
                ? current
                : { state: msg.state, turnId: msg.turnId },
            );
            break;
          case "history":
            if (Array.isArray(msg.frames) && msg.frames.length === 0) {
              pendingLive.length = 0;
              setLogs([]);
              setUserMessages([]);
              setApprovals([]);
            }
            break;
          case "action_proposal":
            setApprovals((prev) => [
              ...prev.filter((a) => a.id !== msg.actionId),
              {
                id: msg.actionId,
                description: msg.description,
                items: msg.items,
                work: msg.work,
                plan: msg.plan,
                decision: null,
              },
            ]);
            break;
          case "action_decision":
          case "action_expired":
            setApprovals((prev) => prev.filter((action) => action.id !== msg.actionId));
            break;
          case "action_result":
            appendLive({
              content: msg.summary,
              stream: "stdout",
              timestamp: new Date().toISOString(),
              logType: msg.success ? "text" : "error",
            });
            break;
          case "queue":
            if (Array.isArray(msg.messages)) {
              setQueuedMessages(msg.messages);
              setStarting(false);
              if (msg.cancelledStart) setRecoverStart(true);
              if (msg.messages.length) setSavedPrompt("");
            }
            break;
          case "status":
            setSavedPrompt(typeof msg.savedPrompt === "string" ? msg.savedPrompt : "");
            setStarting(false);
            setRecoverStart(!!msg.recoverStart);
            setProvisioning(!!msg.provisioning);
            setBlocked(
              msg.blocked === "credentials" || msg.blocked === "error" ? msg.blocked : null,
            );
            if (typeof msg.runtime === "string") {
              queueSupported.current = true;
              setCanQueue(true);
            }
            setStatus(
              msg.status === "waiting_for_approval"
                ? "ready"
                : msg.status === "executing"
                  ? "thinking"
                  : (msg.status as SessionStatus),
            );
            if (msg.model || msg.runtime) setModelState(msg.model ?? msg.runtime);
            if (typeof msg.costUsd === "number") {
              setCostUsd(msg.costUsd);
              onCostUpdateRef.current?.(msg.costUsd);
            }
            break;
          case "subagent":
            if (!msg.catchUp)
              appendLive({
                content: msg.content,
                stream: "stdout",
                timestamp: new Date().toISOString(),
                logType: "system",
                metadata: { subagent: msg.batch },
              });
            break;
          case "chat_event": {
            const ev = msg.event as ChatEventWire;
            const entry: LogEntry = {
              content: ev.content,
              stream: "stdout",
              timestamp: ev.timestamp,
              logType: ev.type,
              metadata: ev.metadata,
            };
            // The WebSocket replays history with `catchUp: true` on connect.
            // We rely on REST for the canonical history load and ignore the
            // catch-up frames so they don't double up after dedup.
            if (msg.catchUp) return;
            appendLive(entry);
            break;
          }
          case "user_message":
            if (!ownRequests.current.has(msg.requestId))
              setUserMessages((prev) => [
                ...prev,
                {
                  text: msg.content,
                  origin: msg.origin,
                  requestId: msg.requestId,
                  timestamp: new Date().toISOString(),
                  status: "sent",
                },
              ]);
            break;
          case "cost_update":
            if (typeof msg.costUsd === "number") {
              setCostUsd(msg.costUsd);
              onCostUpdateRef.current?.(msg.costUsd);
            }
            break;
          case "error":
            setStarting(false);
            appendLive({
              content: msg.message ?? "Unknown error",
              stream: "stderr",
              timestamp: new Date().toISOString(),
              logType: "error",
            });
            break;
        }
      };
    } else {
      setStatus("idle");
    }

    api
      .getSessionChat(sessionId, { limit: HISTORICAL_LIMIT })
      .then((res) => {
        if (disposed) return;
        const historical: LogEntry[] = res.events.map((e: any) => ({
          content: e.content,
          stream: e.stream ?? "stdout",
          timestamp:
            typeof e.timestamp === "string" ? e.timestamp : new Date(e.timestamp).toISOString(),
          logType: e.logType ?? undefined,
          metadata: e.metadata ?? undefined,
        }));
        // Surface user-typed messages in the dedicated chat input timeline so
        // the user's side of the conversation re-renders on reconnect.
        const restoredUserMessages = historical
          .filter((l) => l.logType === "user_message")
          .map((l) => ({
            text: l.content,
            origin: (l.metadata?.frame as { origin?: string } | undefined)?.origin,
            requestId: l.metadata?.requestId as string | undefined,
            timestamp: l.timestamp,
            status: "sent" as const,
          }));
        const restoredIds = new Set(restoredUserMessages.map((m) => m.requestId).filter(Boolean));
        setUserMessages((prev) => [
          ...restoredUserMessages,
          ...prev.filter(
            (m) =>
              m.timestamp >= historyStartedAt && (!m.requestId || !restoredIds.has(m.requestId)),
          ),
        ]);
        if (historical.length >= HISTORICAL_LIMIT) setCapped(true);

        // Drop user_message rows from the log timeline — they're surfaced
        // separately above via userMessages, just like a fresh in-tab session.
        const agentHistorical = historical.filter((l) => l.logType !== "user_message");

        // Deduplicate: drop any live events already in the historical set
        const historicalKeys = new Set(
          agentHistorical.map((l: LogEntry) => l.timestamp + l.content),
        );
        const uniqueLive = pendingLive.filter((l) => !historicalKeys.has(l.timestamp + l.content));

        setLogs([...agentHistorical, ...uniqueLive]);
        merged = true;
      })
      .catch(() => {
        if (disposed) return;
        setLogs(pendingLive);
        merged = true;
      });

    return () => {
      disposed = true;
      clearTimeout(reconnectTimer);
      ws?.close();
      wsRef.current = null;
    };
  }, [sessionId, connectionAttempt, opts.readOnly]);

  const sendMessage = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    const ts = new Date().toISOString();
    const requestId = crypto.randomUUID();
    if (!queueSupported.current) {
      setUserMessages((prev) => [
        ...prev,
        { text: trimmed, requestId, timestamp: ts, status: "sent" },
      ]);
      ownRequests.current.add(requestId);
    }
    ws.send(JSON.stringify({ type: "message", content: trimmed, requestId }));
    return true;
  }, []);

  const interrupt = useCallback(() => {
    wsRef.current?.send(JSON.stringify({ type: "interrupt" }));
  }, []);

  const setModel = useCallback((next: string) => {
    setModelState(next);
    if (wsRef.current?.readyState === WebSocket.OPEN)
      wsRef.current.send(JSON.stringify({ type: "set_model", model: next }));
  }, []);

  const clear = useCallback(() => {
    setLogs([]);
    setUserMessages([]);
  }, []);

  const decide = useCallback((id: string, approved: boolean, feedback?: string) => {
    if (wsRef.current?.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(
      JSON.stringify({ type: approved ? "approve" : "deny", actionId: id, feedback }),
    );
    setApprovals((prev) => prev.map((a) => (a.id === id ? { ...a, decision: approved } : a)));
    setStatus("thinking");
  }, []);
  return {
    agentTerminal,
    savedPrompt,
    recoverStart,
    starting,
    provisioning,
    blocked,
    start: () => {
      if (!savedPrompt || starting || wsRef.current?.readyState !== WebSocket.OPEN) return;
      setStarting(true);
      wsRef.current.send(JSON.stringify({ type: "start" }));
    },
    queuedMessages,
    canQueue,
    cancelQueued: (requestId: string) =>
      wsRef.current?.send(JSON.stringify({ type: "cancel_queued", requestId })),
    approvals,
    decide,
    logs,
    connected: status === "ready" || status === "thinking" || status === "idle",
    capped,
    clear,
    userMessages,
    sendMessage,
    interrupt,
    status,
    model,
    setModel,
    costUsd,
  };
}
