"use client";

import { useMemo, useState } from "react";
import { pendingCodexQuestions, type LocalTranscriptEntry } from "@optio/shared";
import { CodexQuestionCard } from "./codex-question-card";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { api } from "@/lib/api-client";
import { ChatComposer } from "@/components/chat-box";

import { ComposerPanel } from "../work-detail/conversation";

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
    <ComposerPanel
      className={className}
      compact={compact}
      testId="local-chat-composer"
      hint="Reply to this session"
    >
      {questions.length > 0 && (
        <div className="max-h-64 overflow-y-auto space-y-2">
          {questions.map((question) => (
            <CodexQuestionCard key={question.id} question={question} terminalId={terminalId} />
          ))}
        </div>
      )}
      {questions.length > 0 ? (
        <div className="text-[11px] text-success" role="status">
          {questions.length === 1
            ? "1 question needs your answer"
            : `${questions.length} questions need your answers`}
        </div>
      ) : (
        working && (
          <div className="flex items-center gap-1.5 text-[11px] text-text-muted">
            <Loader2 className="w-3 h-3 animate-spin" />
            The agent is working — your message will queue
          </div>
        )
      )}
      <ChatComposer
        value={value}
        onChange={setValue}
        onSend={send}
        sending={sending}
        placeholder="Reply to the agent…"
      />
    </ComposerPanel>
  );
}
