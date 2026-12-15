"use client";

import { useId, useMemo, useRef, type ReactNode, type Ref, type UIEvent } from "react";
import { AlertTriangle, Info, Sparkles } from "lucide-react";
import {
  applyKeywordSuggestion,
  checkPromptKeywords,
  keywordSuggestions,
  type CheckedKeyword,
  type KeywordContext,
  type KeywordSeverity,
} from "@optio/shared";
import { inputClass } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/**
 * A prompt textarea that shows which words the work's agent harness will act
 * on: `/goal`, `/skill`, `$skill`, `ultrathink`, `@file` (the catalog in
 * `@optio/shared`'s prompt-keywords). Each is highlighted in place, and listed
 * under the field with what the harness will do — or, in amber, why it won't
 * (the wrong harness, the wrong place in the prompt, a skill the work doesn't
 * have). The buttons under it add the keywords that would act here.
 *
 * The highlight is a backdrop behind a transparent textarea with the same
 * box and type metrics, so the field stays a native textarea (selection,
 * spellcheck, undo, screen readers); the backdrop is `aria-hidden`, and the
 * list is the accessible description of the field.
 */

const MARK: Record<KeywordSeverity, string> = {
  active: "bg-primary/25 rounded-[3px]",
  warning:
    "bg-warning/15 rounded-[3px] underline decoration-wavy decoration-warning underline-offset-[3px]",
  info: "bg-text-muted/15 rounded-[3px]",
};

const CHIP: Record<KeywordSeverity, string> = {
  active: "text-primary border-primary/40 bg-primary/10",
  warning: "text-warning border-warning/40 bg-warning/10",
  info: "text-text-muted border-border bg-bg",
};

const ICON = { active: Sparkles, warning: AlertTriangle, info: Info } as const;

const SEVERITY_WORD: Record<KeywordSeverity, string> = {
  active: "acts on it",
  warning: "warning",
  info: "note",
};

export function PromptEditor({
  id,
  value,
  onChange,
  context,
  textareaRef,
  placeholder,
  rows = 5,
  className,
  ariaLabel,
  suggestions = true,
}: {
  id?: string;
  value: string;
  onChange: (next: string) => void;
  /** The work the prompt is for: its harness, how it gets the prompt, its skills. */
  context: KeywordContext;
  textareaRef?: Ref<HTMLTextAreaElement>;
  placeholder?: string;
  rows?: number;
  /** Type and layout classes, applied to the textarea and its highlight alike. */
  className?: string;
  ariaLabel?: string;
  /** Show the one-click buttons for keywords that would act here. */
  suggestions?: boolean;
}) {
  const listId = useId();
  const own = useRef<HTMLTextAreaElement | null>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const found = useMemo(() => checkPromptKeywords(value, context), [value, context]);
  const offers = useMemo(
    () => (suggestions ? keywordSuggestions(value, context) : []),
    [suggestions, value, context],
  );

  const setRef = (el: HTMLTextAreaElement | null) => {
    own.current = el;
    if (typeof textareaRef === "function") textareaRef(el);
    else if (textareaRef) (textareaRef as { current: HTMLTextAreaElement | null }).current = el;
  };
  const syncScroll = (e: UIEvent<HTMLTextAreaElement>) => {
    if (backdrop.current) {
      backdrop.current.scrollTop = e.currentTarget.scrollTop;
      backdrop.current.scrollLeft = e.currentTarget.scrollLeft;
    }
  };
  const select = (k: CheckedKeyword) => {
    const el = own.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(k.token.start, k.token.end);
  };

  // Shared by the textarea and the backdrop: the same box, so the text lines up.
  const box = cn(
    inputClass({ className: "resize-y leading-relaxed [scrollbar-gutter:stable]" }),
    className,
  );

  return (
    <div>
      <div className="relative rounded-lg bg-bg">
        <div
          ref={backdrop}
          aria-hidden="true"
          data-testid="prompt-highlights"
          className={cn(
            box,
            "absolute inset-0 overflow-hidden whitespace-pre-wrap break-words border-transparent bg-transparent text-transparent pointer-events-none select-none",
          )}
        >
          {segments(value, found)}
          {/* A trailing newline needs a line of its own to keep the heights equal. */}
          {"\u200b"}
        </div>
        <textarea
          ref={setRef}
          id={id}
          rows={rows}
          value={value}
          aria-label={ariaLabel}
          aria-describedby={found.length > 0 ? listId : undefined}
          onChange={(e) => onChange(e.target.value)}
          onScroll={syncScroll}
          placeholder={placeholder}
          className={cn(box, "relative block bg-transparent")}
        />
      </div>

      {found.length > 0 && (
        <ul id={listId} aria-label="Keywords in this prompt" className="mt-2 space-y-1">
          {found.map((k) => {
            const Icon = ICON[k.severity];
            return (
              <li
                key={`${k.token.start}:${k.token.text}`}
                className="flex items-start gap-2 text-xs"
                data-severity={k.severity}
              >
                <button
                  type="button"
                  onClick={() => select(k)}
                  title={k.message}
                  className={cn(
                    "inline-flex shrink-0 max-w-[40%] [overflow-wrap:anywhere] items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[11px]",
                    CHIP[k.severity],
                  )}
                >
                  <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
                  {k.token.type === "goal-request" ? "Goal" : k.token.text}
                  <span className="sr-only"> ({SEVERITY_WORD[k.severity]})</span>
                </button>
                <span
                  className={cn(
                    "min-w-0 [overflow-wrap:anywhere] pt-0.5 leading-snug",
                    k.severity === "warning" ? "text-text" : "text-text-muted",
                  )}
                >
                  {k.message}
                  {k.docsUrl && (
                    <>
                      {" "}
                      <a
                        href={k.docsUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-primary hover:underline"
                      >
                        Docs
                      </a>
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {offers.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          <span className="text-xs text-text-muted/70 mr-0.5">Add</span>
          {offers.map((s) => (
            <button
              key={s.id}
              type="button"
              title={s.description}
              onClick={() => {
                const el = own.current;
                const next = applyKeywordSuggestion(value, s, el?.selectionStart ?? value.length);
                onChange(next.prompt);
                requestAnimationFrame(() => {
                  el?.focus();
                  el?.setSelectionRange(next.cursor, next.cursor);
                });
              }}
              className="px-1.5 py-0.5 rounded bg-bg border border-border font-mono text-[11px] text-text-muted hover:text-primary hover:border-primary/50 transition-colors"
            >
              {s.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The prompt as text runs and marks, for the backdrop. */
function segments(value: string, found: CheckedKeyword[]) {
  const out: ReactNode[] = [];
  let at = 0;
  for (const k of found) {
    if (k.token.start > at) out.push(value.slice(at, k.token.start));
    out.push(
      <mark
        key={k.token.start}
        data-severity={k.severity}
        className={cn("text-transparent", MARK[k.severity])}
      >
        {value.slice(k.token.start, k.token.end)}
      </mark>,
    );
    at = k.token.end;
  }
  if (at < value.length) out.push(value.slice(at));
  return out;
}
