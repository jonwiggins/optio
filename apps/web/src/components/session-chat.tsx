"use client";
import { revealPane } from "./work-detail/pane-controls";

import type { SessionView } from "./local/session-view";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { extractWorkLinks, type WorkLink } from "@optio/shared";
import Link from "next/link";

import { Bot } from "lucide-react";
import { ActionCard } from "@/components/optio-chat/action-card";
import { QueuedMessages } from "@/components/queued-messages";
import { SessionConversation, SessionReply } from "./work-detail/session-conversation";
import { podTranscript } from "./work-detail/pod-transcript";
import { useLogSubagents } from "./work-detail/log-subagents";
import { useSessionLogs } from "@/hooks/use-session-logs";

interface SessionChatProps {
  sessionId: string;
  runtime?: string | null;
  repoUrl?: string;
  readOnly?: boolean;
  repoAgent?: boolean;
  agentView?: SessionView;
  onChangeView?: (view: SessionView) => void;
  renderAgentTerminal?: (turnId: string) => ReactNode;
  initialPrompt?: string;
  onLinks?: (links: WorkLink[]) => void;
  selectedModel?: string;
  onCostUpdate?: (costUsd: number) => void;
  /**
   * Lets the parent (e.g. terminal) call into the chat composer to inject
   * text. The handler appends to the current draft and focuses the input.
   */
  onSendToAgent?: (handler: (text: string) => void) => void;
}

export function SessionChat({
  sessionId,
  runtime,
  selectedModel,
  repoUrl,
  readOnly = false,
  repoAgent = false,
  agentView,
  onChangeView,
  renderAgentTerminal,
  initialPrompt,
  onLinks,
  onCostUpdate,
  onSendToAgent,
}: SessionChatProps) {
  const session = useSessionLogs(sessionId, { onCostUpdate, readOnly });
  const { connected: sessionConnected, setModel: setSessionModel } = session;
  useEffect(() => {
    if (!readOnly && selectedModel && sessionConnected) setSessionModel(selectedModel);
  }, [readOnly, selectedModel, sessionConnected, setSessionModel]);
  const links = useMemo(
    () =>
      extractWorkLinks(
        [
          ...session.logs.map((log) => `${log.content}\n${JSON.stringify(log.metadata ?? {})}`),
          ...session.userMessages.map((message) => message.text),
        ].join("\n"),
        { repoUrl, wrapWidth: Infinity },
      ),
    [session.logs, session.userMessages, repoUrl],
  );
  useEffect(() => {
    onLinks?.(links);
  }, [links, onLinks]);
  const [input, setInput] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Terminal can route highlighted text into our composer.
  const sendToAgent = useCallback((text: string) => {
    setInput((prev) => (prev ? `${prev}\n\n${text}` : text));
    revealPane(textareaRef.current);
    textareaRef.current?.focus();
  }, []);
  useEffect(() => {
    onSendToAgent?.(sendToAgent);
  }, [sendToAgent, onSendToAgent]);

  const handleSend = () => {
    const text = input.trim();
    if (
      !text ||
      !session.connected ||
      (session.status === "thinking" && !session.canQueue) ||
      session.queuedMessages.length >= 20
    )
      return;
    if (!session.sendMessage(text)) return;
    setInput("");
  };

  const label =
    !repoAgent || !session.connected
      ? session.status
      : session.approvals.length
        ? "Waiting for approval"
        : session.provisioning
          ? "Provisioning checkout…"
          : session.status === "thinking"
            ? "Agent working"
            : session.queuedMessages.length || session.starting
              ? "Starting agent…"
              : session.blocked
                ? "Blocked"
                : "Waiting for input";
  const progress = (
    <>
      <span role="status">{label}</span>
      {session.connected && session.model && (
        <span className="ml-2 font-mono">{session.model}</span>
      )}
    </>
  );
  const disabled = !session.connected || session.queuedMessages.length >= 20;

  const { logs, inspector } = useLogSubagents(session.logs, sessionId);
  const entries = useMemo(
    () => podTranscript(logs, session.userMessages, initialPrompt),
    [logs, session.userMessages, initialPrompt],
  );
  const conversation = (
    <SessionConversation
      runtime={runtime}
      entries={entries}
      tools={inspector}
      progress={progress}
      live={!readOnly}
      working={!readOnly && session.status === "thinking"}
      empty={
        readOnly ? (
          "No saved chat history."
        ) : session.savedPrompt ? (
          <div className="mx-auto flex w-full max-w-lg flex-col items-start gap-3 rounded-xl border border-border bg-bg-card p-5 text-left">
            <div className="flex items-center gap-2 text-xs font-medium text-text-muted">
              <Bot className="h-4 w-4 text-primary" /> Saved prompt
            </div>
            <div className="max-h-40 w-full overflow-auto whitespace-pre-wrap break-words text-sm text-text">
              {session.savedPrompt}
            </div>
            <div className="flex w-full flex-wrap items-center gap-3">
              <button
                type="button"
                className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary/90 disabled:opacity-50"
                disabled={!session.connected || session.starting}
                onClick={session.start}
              >
                {session.starting ? "Starting…" : "Start"}
              </button>
              <span className="text-xs text-text-muted">
                Or send a different first message below.
              </span>
            </div>
          </div>
        ) : undefined
      }
      composer={
        !readOnly && (
          <SessionReply
            working={session.status === "thinking" && session.canQueue}
            onInterrupt={session.status === "thinking" ? session.interrupt : undefined}
            interruptWithoutDraft
            interruptLabel="Interrupt"
            sendTitle="Send (Enter)"
            hideSend={session.status === "thinking" && !session.canQueue}
            inputRef={textareaRef}
            label="Message the agent"
            value={input}
            onChange={setInput}
            onSend={handleSend}
            disabled={disabled}
          >
            {!entries.length && <span className="text-[11px] text-text-muted">{progress}</span>}
            {session.capped && (
              <div className="text-xs text-text-muted">Older messages are hidden.</div>
            )}
            {session.approvals.map((action) => (
              <ActionCard
                key={action.id}
                action={action}
                disabled={!session.connected}
                onApprove={(id) => session.decide(id, true)}
                onDeny={(id, feedback) => session.decide(id, false, feedback)}
              />
            ))}
            {repoAgent && session.blocked && !session.queuedMessages.length && (
              <div
                role="alert"
                className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-xs text-text"
              >
                <div className="mb-1 font-medium text-warning">
                  {session.blocked === "credentials" ? "Missing credentials" : "Agent stopped"}
                </div>
                {session.blocked === "credentials" ? (
                  <>
                    <Link className="text-primary underline" href="/settings#integrations">
                      Configure credentials
                    </Link>{" "}
                    for this agent, then send your message again.
                  </>
                ) : (
                  "Check the output above before sending another message."
                )}
                {session.userMessages.length > 0 && (
                  <button
                    type="button"
                    className="ml-2 text-primary hover:underline"
                    onClick={() => sendToAgent(session.userMessages.at(-1)!.text)}
                  >
                    Copy last message to draft
                  </button>
                )}
              </div>
            )}
            {session.recoverStart &&
              initialPrompt &&
              !session.userMessages.length &&
              !session.queuedMessages.length && (
                <button
                  type="button"
                  className="text-xs text-primary hover:underline"
                  onClick={() => sendToAgent(initialPrompt)}
                >
                  Copy saved prompt to draft
                </button>
              )}
            <QueuedMessages messages={session.queuedMessages} onCancel={session.cancelQueued} />
          </SessionReply>
        )
      }
    />
  );

  if (!agentView || readOnly) return conversation;

  const terminal = session.connected ? session.agentTerminal : null;
  const liveTurn =
    terminal?.turnId && ["working", "needs_input", "stalled"].includes(terminal.state)
      ? terminal.turnId
      : null;
  const screen = agentView === "screen";
  const attention =
    terminal?.state === "needs_input"
      ? "The agent needs input"
      : terminal?.state === "stalled"
        ? "No recent activity"
        : null;
  const starting = terminal?.state === "starting" || session.starting || session.provisioning;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {(screen || liveTurn || starting) && (
        <div className="flex shrink-0 items-center gap-3 border-b border-border bg-bg-card/40 px-3 py-2 text-xs text-text-muted">
          <span role="status" className="flex-1">
            {attention ??
              (liveTurn
                ? "Live agent terminal"
                : starting
                  ? "Starting the agent…"
                  : !session.connected
                    ? "Connecting to the session…"
                    : session.savedPrompt
                      ? "Start the saved prompt or send a message to open the terminal."
                      : "The terminal opens during a turn. Send a message below to begin.")}
          </span>
          {!screen && liveTurn && (
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={() => onChangeView?.("screen")}
            >
              Open terminal
            </button>
          )}
          {screen && liveTurn && session.approvals.length > 0 && (
            <button
              type="button"
              className="text-primary hover:underline"
              onClick={() => onChangeView?.("transcript")}
            >
              Review approval
            </button>
          )}
          {screen && liveTurn && (
            <button
              type="button"
              className="text-error hover:underline"
              onClick={session.interrupt}
            >
              Interrupt
            </button>
          )}
        </div>
      )}
      {/* Keep the chat socket, draft and scroll position. Detach xterm on
          view changes and key it to a turn so old input never follows a queue. */}
      <div className="min-h-0 flex-1" hidden={screen && !!liveTurn}>
        {conversation}
      </div>
      {screen && liveTurn && (
        <div className="min-h-0 flex-1" aria-label="Agent terminal" role="region">
          {renderAgentTerminal?.(liveTurn)}
        </div>
      )}
    </div>
  );
}
