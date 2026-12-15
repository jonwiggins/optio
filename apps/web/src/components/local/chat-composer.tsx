"use client";

import { useMemo, useState } from "react";
import { pendingCodexQuestions, type LocalTranscriptEntry } from "@optio/shared";
import { CodexQuestionCard } from "./codex-question-card";
import { toast } from "sonner";

import { api } from "@/lib/api-client";

import { SessionReply } from "../work-detail/session-conversation";

/**
 * The reply box under a Local session's Chat face: what you type goes to the
 * agent's terminal as if typed there, then Enter (`\r`) submits it. Sent over
 * the REST input endpoint — the Chat face has no terminal stream open.
 * Multi-line text goes as typed. Only for a running session (the endpoint
 * 409s otherwise).
 */
export function LocalChatComposer({
  terminalId,
  working,
  className,
  compact = false,
  entries = [],
}: {
  terminalId: string;
  /** The agent is mid-turn: say the message will wait for it. */
  working: boolean;
  className?: string;
  compact?: boolean;
  entries?: LocalTranscriptEntry[];
}) {
  const [value, setValue] = useState("");
  const [sending, setSending] = useState(false);
  const questions = useMemo(() => pendingCodexQuestions(entries), [entries]);

  const send = async () => {
    const text = value;
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      await api.sendLocalTerminalInput(terminalId, `${text}\r`);
      setValue("");
    } catch (err) {
      toast.error("Couldn't send your message", {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <SessionReply
      className={className}
      compact={compact}
      testId="local-chat-composer"
      working={working && !questions.length}
      value={value}
      onChange={setValue}
      onSend={send}
      sending={sending}
    >
      {questions.length > 0 && (
        <div className="max-h-64 overflow-y-auto space-y-2">
          {questions.map((question) => (
            <CodexQuestionCard key={question.id} question={question} terminalId={terminalId} />
          ))}
        </div>
      )}
      {questions.length > 0 && (
        <div className="text-[11px] text-success" role="status">
          {questions.length === 1
            ? "1 question needs your answer"
            : `${questions.length} questions need your answers`}
        </div>
      )}
    </SessionReply>
  );
}
