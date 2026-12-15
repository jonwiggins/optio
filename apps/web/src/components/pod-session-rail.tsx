"use client";
import { useRouter } from "next/navigation";
import { Terminal, X } from "lucide-react";
import { rememberSessionLayout } from "@/hooks/use-session-layout";
import { podTerminalsHref, type PodTerminalPane } from "./pod-terminal-panes";

export function PodTerminalGroup({
  id,
  panes,
  shellOnly,
  onNavigate,
}: {
  id: string;
  panes: PodTerminalPane[];
  shellOnly: boolean;
  onNavigate?: () => void;
}) {
  const router = useRouter();
  const replaceLayout = (href: string) => router.replace(rememberSessionLayout(href));
  const focus = (pane: string) => {
    const el = document.querySelector<HTMLElement>(`[data-session-pane="pod-${pane}"]`);
    el?.scrollIntoView({ block: "nearest" });
    el?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
    onNavigate?.();
  };
  return (
    <div
      aria-label="Grouped terminals"
      title="Pane groups belong to this view"
      className="ml-4 mr-1 mt-0.5 mb-1 border-l border-primary/20 pl-2"
    >
      {panes.map((pane) => (
        <div key={pane} className="group flex items-center rounded-md hover:bg-bg-hover/60">
          <button
            type="button"
            onClick={() => focus(pane)}
            className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-xs text-text-muted hover:text-text"
          >
            <Terminal className="h-3.5 w-3.5 shrink-0 text-primary/80" />
            Terminal {Number(pane) + (shellOnly ? 1 : 0)}
          </button>
          <button
            type="button"
            aria-label={`Ungroup terminal ${Number(pane) + (shellOnly ? 1 : 0)}`}
            title="Close pane; keep the shell running"
            onClick={() =>
              replaceLayout(
                podTerminalsHref(
                  id,
                  panes.filter((p) => p !== pane),
                ),
              )
            }
            className="rounded p-1 text-text-muted/60 hover:text-text md:opacity-0 md:group-hover:opacity-100 focus:opacity-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>
  );
}
