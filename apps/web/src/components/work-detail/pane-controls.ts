import { flushSync } from "react-dom";
import { createContext } from "react";

// SplitPane owns visibility so opening another shell can reveal it without
// remounting the conversation. Its view picker belongs in the session header.
export const PaneControls = createContext<HTMLDivElement | null | undefined>(undefined);

// The sidebar is outside the split and a hidden pane is inert. Reveal its
// mounted contents before the caller scrolls or gives focus to a control.
export const REVEAL_PANE = "optio:reveal-pane";

export function revealPane(target: HTMLElement | null) {
  if (!target?.closest("[data-split-side][inert]")) return;
  flushSync(() => {
    target.dispatchEvent(new Event(REVEAL_PANE, { bubbles: true }));
  });
}

export function focusSessionPane(paneId: string) {
  const pane = document.querySelector<HTMLElement>(`[data-session-pane="${CSS.escape(paneId)}"]`);
  revealPane(pane);
  pane?.scrollIntoView({ block: "nearest" });
  pane?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
}
