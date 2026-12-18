import type { ReactNode } from "react";
import {
  AlertCircle,
  FileText,
  Globe,
  Pencil,
  Terminal,
  ListChecks,
  GitFork,
  Search,
  ChevronDown,
  ChevronRight,
  Wrench,
} from "lucide-react";
import { cn } from "@/lib/utils";
const TOOL_ICONS: Record<string, typeof Wrench> = {
  Bash: Terminal,
  Read: FileText,
  Write: FileText,
  Edit: Pencil,
  NotebookEdit: Pencil,
  Grep: Search,
  Glob: Search,
  WebFetch: Globe,
  WebSearch: Globe,
  Agent: GitFork,
  Task: GitFork,
  // Codex (codex-transcript.ts names its calls these)
  Shell: Terminal,
  exec: Terminal,
  Patch: Pencil,
  Plan: ListChecks,
  ViewImage: FileText,
};

export function ToolRow({
  toolName,
  summary,
  detail,
  result,
  isError,
  open,
  onToggle,
}: {
  toolName: string;
  summary: ReactNode;
  detail?: ReactNode;
  result?: ReactNode;
  isError?: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const Icon = TOOL_ICONS[toolName] ?? Wrench;
  const hasBody = !!(detail || result);
  return (
    <div
      className={cn(
        "ml-10 rounded-lg border overflow-hidden",
        isError ? "border-error/40" : "border-border/60",
      )}
      data-role="tool"
    >
      <button
        type="button"
        onClick={() => hasBody && onToggle()}
        className="flex items-center gap-2 w-full px-3 py-1.5 text-left bg-bg-card/60 hover:bg-bg-card-hover transition-colors"
        aria-expanded={hasBody ? open : undefined}
        disabled={!hasBody}
      >
        {hasBody ? (
          open ? (
            <ChevronDown className="w-3 h-3 text-text-muted/50 shrink-0" />
          ) : (
            <ChevronRight className="w-3 h-3 text-text-muted/50 shrink-0" />
          )
        ) : (
          <span className="w-3 h-3 shrink-0" />
        )}
        {isError ? (
          <AlertCircle className="w-3 h-3 text-error shrink-0" />
        ) : (
          <Icon className="w-3 h-3 text-primary shrink-0" />
        )}
        <span
          className={cn(
            "text-[0.85em] font-medium shrink-0",
            isError ? "text-error" : "text-primary",
          )}
        >
          {toolName}
        </span>
        <span className="text-[0.85em] font-mono text-text-muted truncate flex-1 min-w-0">
          {summary}
        </span>
      </button>
      {open && hasBody && (
        <div className="border-t border-border/40 bg-bg divide-y divide-border/40">
          {detail && (
            <pre className="px-3 py-2 text-[0.85em] leading-relaxed font-mono text-text-muted/80 whitespace-pre-wrap break-all max-h-72 overflow-auto">
              {detail}
            </pre>
          )}
          {result && (
            <pre
              className={cn(
                "px-3 py-2 text-[0.85em] leading-relaxed font-mono whitespace-pre-wrap break-all max-h-96 overflow-auto",
                isError ? "text-error/80" : "text-text-muted/70",
              )}
            >
              {result}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
