"use client";
import { useState } from "react";
import { formatRelativeTime } from "@/lib/utils";
import type { useAgentLiveLogs } from "@/hooks/use-agent-logs";
import { ChatComposer } from "../chat-box";
import { LogViewer } from "../log-viewer";
import { useChatDisplay } from "../local/chat-display-controls";
import { SplitPane } from "../split-pane";
import { SearchField } from "../ui/search-field";
import { SessionExport } from "./session-export";
import { ConversationColumn, ConversationToolbar, MessageRow, ComposerPanel } from "./conversation";

export interface Message {
  id: string;
  senderType: string;
  senderName: string | null;
  body: string;
  broadcasted: boolean;
  receivedAt: string;
  processedAt: string | null;
  turnId: string | null;
}

export function ChatTab({
  agent,
  messages,
  liveLogs,
  draft,
  setDraft,
  submitMessage,
  sending,
}: {
  agent: { name: string; agentRuntime: string; state: string };
  messages: Message[];
  liveLogs: ReturnType<typeof useAgentLiveLogs>;
  draft: string;
  setDraft: (v: string) => void;
  submitMessage: () => void;
  sending: boolean;
}) {
  const display = useChatDisplay();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const reversedMessages = [...messages].reverse();
  const visible = reversedMessages.filter(
    (m) =>
      !needle ||
      [m.body, m.senderName, m.senderType].some((value) => value?.toLowerCase().includes(needle)),
  );

  return (
    <div className="h-full min-h-0 overflow-hidden bg-bg">
      <SplitPane
        leftLabel="Inbox"
        rightLabel="Live activity"
        storageKey="optio-agent-detail-split"
        defaultLeftPct={50}
        left={
          <div className="flex h-full min-h-0 flex-col">
            <ConversationToolbar label="Inbox">
              <SearchField
                size="sm"
                className="min-w-32 flex-1"
                label="Search inbox"
                value={query}
                onChange={setQuery}
              />

              <SessionExport
                entries={() =>
                  reversedMessages.map((m) => ({
                    time: m.receivedAt,
                    label: [m.senderType, m.senderName, m.broadcasted ? "broadcast" : null]
                      .filter(Boolean)
                      .join(" "),
                    text: m.body,
                  }))
                }
              />
            </ConversationToolbar>
            <div
              onKeyDown={display.onKeyDown}
              tabIndex={0}
              className="flex-1 overflow-y-auto overscroll-contain"
            >
              <ConversationColumn style={display.style}>
                {visible.length === 0 ? (
                  <div className="text-text-muted text-sm">
                    {needle
                      ? "No matching messages"
                      : "No messages yet. Send one below to wake the agent."}
                  </div>
                ) : (
                  visible.map((m) => (
                    <MessageRow
                      key={m.id}
                      at={m.receivedAt}
                      user={m.senderType === "user"}
                      label={m.senderType + ":" + (m.senderName ?? "unknown")}
                      status={
                        m.broadcasted ? (
                          <span className="px-1.5 py-0.5 rounded bg-warning/20 text-warning text-[10px]">
                            broadcast
                          </span>
                        ) : undefined
                      }
                    >
                      <div className="whitespace-pre-wrap break-words leading-relaxed">
                        {m.body}
                      </div>
                      {m.processedAt ? (
                        <div className="text-[10px] text-text-muted/70 mt-1">
                          Processed {formatRelativeTime(m.processedAt)}
                        </div>
                      ) : (
                        <div className="text-[10px] text-warning mt-1">Pending</div>
                      )}
                    </MessageRow>
                  ))
                )}
              </ConversationColumn>
            </div>
            <ComposerPanel hint={agent.state === "archived" ? undefined : "Message " + agent.name}>
              <ChatComposer
                value={draft}
                onChange={setDraft}
                onSend={submitMessage}
                placeholder={`Message ${agent.name}…`}
                sending={sending}
                disabled={agent.state === "archived"}
              />
              {agent.state === "archived" && (
                <div className="text-[11px] text-text-muted">This agent is archived.</div>
              )}
            </ComposerPanel>
          </div>
        }
        right={<LogViewer runtime={agent.agentRuntime} embedded externalLogs={liveLogs} />}
      />
    </div>
  );
}
