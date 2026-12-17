/**
 * Stream connection state shared by the xterm viewer and the pane chrome.
 * Kept out of local-terminal.tsx so chrome can import it without pulling
 * xterm (browser-only) into a server render.
 */
export type ConnState = "connecting" | "connected" | "reconnecting" | "disconnected";

export const CONN_LABEL: Record<ConnState, string> = {
  connecting: "connecting…",
  connected: "connected",
  reconnecting: "reconnecting…",
  disconnected: "disconnected",
};

export const CONN_DOT: Record<ConnState, string> = {
  connecting: "bg-text-muted/40",
  connected: "bg-success",
  reconnecting: "bg-warning",
  disconnected: "bg-warning",
};

/**
 * What Shift+Enter sends. xterm.js collapses every Enter to CR, so an agent
 * REPL can't tell Shift+Enter (newline) from Enter (submit). ESC CR is what
 * `claude /terminal-setup` teaches iTerm2 / VS Code to send for Shift+Enter,
 * and Claude Code reads it as "insert newline".
 */
export const SHIFT_ENTER_SEQUENCE = "\x1b\r";

/**
 * True for the bare Shift+Enter keydown. Ctrl/⌘+Shift+Enter is the rail's
 * "jump to needs you" chord and must fall through untouched.
 */
export function isShiftEnter(e: TerminalKeyEvent): boolean {
  if (isComposing(e)) return false;
  return (
    e.type === "keydown" && e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
  );
}

/** What the terminals' key handlers read off a keyboard event. */
export interface TerminalKeyEvent {
  type: string;
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/**
 * The key belongs to an input method that is composing text (choosing a
 * candidate, moving through one): xterm.js's key handler asks Optio's first,
 * before its own composition check, so Optio's must leave these alone.
 * (229 is what browsers report for keys an input method consumes.)
 */
function isComposing(e: TerminalKeyEvent): boolean {
  return e.isComposing === true || e.keyCode === 229;
}

const ARROW_FINAL: Record<string, string> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
};

/** A Mac as xterm.js means it (an iPad or iPhone with a keyboard is not one). */
export function isMacPlatform(
  platform: string = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  return ["Macintosh", "MacIntel", "MacPPC", "Mac68K"].includes(platform);
}

/**
 * What a bare Alt/⌥+arrow keydown sends, when that isn't what xterm.js sends
 * for it; null leaves the key to xterm.js.
 *
 * xterm.js 6 sends the plain Alt-modified arrow (`CSI 1;3 A/B/C/D`) on every
 * platform and leaves anything else to the embedder. Through 5.5 it sent what
 * people's shells are set up for, and Optio's terminals keep that:
 *
 * - on a Mac, ⌥←/⌥→ are `ESC b` / `ESC f` (back / forward a word in zsh,
 *   bash and every readline program, as Terminal.app sends them); ⌥↑/⌥↓ stay
 *   Alt+arrows (Codex's "answer the question" key);
 * - elsewhere, Alt+arrow is Ctrl+arrow (`CSI 1;5 …`), the word jump there.
 */
export function altArrowSequence(
  e: TerminalKeyEvent,
  mac: boolean = isMacPlatform(),
): string | null {
  if (isComposing(e)) return null;
  const final = ARROW_FINAL[e.key];
  if (e.type !== "keydown" || !final || !e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) {
    return null;
  }
  if (!mac) return `\x1b[1;5${final}`;
  if (e.key === "ArrowLeft") return "\x1bb";
  if (e.key === "ArrowRight") return "\x1bf";
  return null;
}
