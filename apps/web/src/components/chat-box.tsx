"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";
import { Loader2, Send, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { inputClass } from "@/components/ui/input";

interface ChatInputProps {
  value: string;
  onChange: (next: string) => void;
  onSend: () => void;
  disabled?: boolean;
  placeholder?: string;
  rows?: number;
  label?: string;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
}

/** All chat surfaces share draft sizing and keyboard behavior. The caller
 * determines whether to send immediately, queue a message or resume work. */
function ChatInput({
  value,
  onChange,
  onSend,
  disabled,
  placeholder,
  rows = 1,
  inputRef,
  label,
}: ChatInputProps) {
  const fallback = useRef<HTMLTextAreaElement>(null);
  const ref = inputRef ?? fallback;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight) el.style.height = Math.min(el.scrollHeight, 160) + "px";
  }, [ref, value]);
  return (
    <textarea
      ref={ref}
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      rows={rows}
      placeholder={placeholder}
      className={inputClass({ className: "min-w-0 flex-1 resize-none" })}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
        e.preventDefault();
        if (!disabled && value.trim()) onSend();
      }}
    />
  );
}

export function ChatComposer({
  value,
  onChange,
  onSend,
  sending,
  inputRef,
  label,
  hideSend,
  interruptWithoutDraft,
  disabled,
  placeholder = "Send a message...",
  rows = 1,
  /** Renders the destructive "Stop" button next to send. Receives the same
   * input value; the parent decides what to do (e.g. send with mode=interrupt). */
  onInterrupt,
  interruptLabel = "Stop",
  /** Override the send button label (icon-only by default on small screens). */
  sendLabel = "Send",
  sendTitle = sendLabel,
}: ChatInputProps & {
  sending?: boolean;
  /** A running session can accept an interrupt even without a replacement prompt. */
  interruptWithoutDraft?: boolean;
  hideSend?: boolean;
  sendTitle?: string;
  onInterrupt?: () => void;
  interruptLabel?: string;
  sendLabel?: string;
}) {
  const trimmed = value.trim();
  const canSend = !disabled && !sending && !!trimmed;

  return (
    <div className="flex gap-2 items-end">
      <ChatInput
        inputRef={inputRef}
        label={label}
        value={value}
        onChange={onChange}
        onSend={hideSend ? () => {} : onSend}
        placeholder={placeholder}
        disabled={disabled || sending}
        rows={rows}
      />
      {!hideSend && (
        <Button onClick={onSend} disabled={!canSend} title={sendTitle} aria-label={sendLabel}>
          {sending ? <Loader2 className="animate-spin" /> : <Send />}
          <span className="hidden sm:inline">{sendLabel}</span>
        </Button>
      )}
      {onInterrupt && (
        <button
          onClick={onInterrupt}
          disabled={interruptWithoutDraft ? sending : !canSend}
          aria-label={interruptLabel}
          title={interruptLabel}
          className="px-3 py-2 rounded-md text-sm font-medium transition-colors bg-warning text-white hover:bg-warning/90 disabled:opacity-30 disabled:cursor-not-allowed flex items-center gap-1.5"
        >
          <Square className="w-4 h-4" />
          <span className="hidden sm:inline">{interruptLabel}</span>
        </button>
      )}
    </div>
  );
}
