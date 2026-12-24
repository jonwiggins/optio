"use client";

import type { ComponentProps, ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { ChatComposer } from "../chat-box";
import { TranscriptView } from "../local/transcript-view";
import { ComposerPanel } from "./conversation";

export function SessionConversation({
  composer,
  ...props
}: ComponentProps<typeof TranscriptView> & { composer?: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex-1 min-h-0">
        <TranscriptView {...props} />
      </div>
      {composer}
    </div>
  );
}

export function SessionReply({
  children,
  working,
  compact,
  className,
  testId,
  ...props
}: ComponentProps<typeof ChatComposer> & {
  children?: ReactNode;
  working?: boolean;
  compact?: boolean;
  className?: string;
  testId?: string;
}) {
  return (
    <ComposerPanel
      className={className}
      compact={compact}
      testId={testId}
      hint="Reply to this session"
    >
      {children}
      {working && (
        <div className="flex items-center gap-1.5 text-[11px] text-text-muted">
          <Loader2 className="w-3 h-3 animate-spin" />
          The agent is working — your message will queue
        </div>
      )}
      <ChatComposer placeholder="Reply to the agent…" {...props} />
    </ComposerPanel>
  );
}
