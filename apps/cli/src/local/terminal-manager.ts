import { spawn as ptySpawn, type IPty } from "node-pty";
import { randomBytes } from "node:crypto";
import { chmodSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { basename, dirname, join, sep } from "node:path";
import {
  LOCAL_DEFAULT_COLS,
  LOCAL_DEFAULT_ROWS,
  dedupeWorkLinks,
  extractHyperlinkUrls,
  extractWorkLinks,
  isTerminalQueryReply,
  MAX_WORK_LINKS,
  normalizeRepoUrl,
  workLinksKey,
  type LocalDaemonMessage,
  type LocalDaemonTerminalSync,
  type LocalServerMessage,
  type WorkLink,
} from "@optio/shared";
import type { AttentionTracker } from "./attention.js";
import { buildAgentCommand } from "./agent-command.js";
import { lookupSession, type LookupOptions, type LookupResult } from "./session-lookup.js";
import type { ClaudeCliCaps } from "./cli-probes.js";
import { buildPreview } from "./preview.js";
import { RingBuffer } from "./ring-buffer.js";
import { ScreenModel } from "./screen.js";

/**
 * Owns the node-pty processes for one daemon, keyed by terminalId. Emits
 * protocol frames through the injected `send` (which drops while the WS is
 * down) and feeds output into the attention tracker + preview builder.
 */

const RING_CAPACITY = 512 * 1024;
// What a viewer that attaches gets: the screen model's snapshot, at most
// this big (the old ring replay's size; under the server's 1 MB frame limit
// with base64 overhead to spare).
const ATTACH_BYTES = RING_CAPACITY;
// The final screen persisted server-side, same limit story.
const SNAPSHOT_BYTES = 384 * 1024;
const PREVIEW_THROTTLE_MS = 2000;
// The final preview / links wait for the screen model to catch up before the
// exit frame goes out, but never longer than this.
const EXIT_FLUSH_MS = 1500;
const KILL_ESCALATION_MS = 5000;
const MAX_DIMENSION = 1000;

type SpawnMessage = Extract<LocalServerMessage, { type: "spawn" }>;

interface ManagedTerminal {
  hookToken: string;
  terminalId: string;
  pty: IPty;
  /** The working dir it was spawned in. */
  dir: string;
  claimId?: string;
  codexRollout?: string;
  ring: RingBuffer;
  /** What is on screen (see ScreenModel): the source for previews and links. */
  screen: ScreenModel;
  subscribed: boolean;
  previewTimer: NodeJS.Timeout | null;
  lastPreviewAt: number;
  /**
   * Every PR / ticket link seen so far, first-seen order. A link stays once
   * seen: a full-screen agent scrolls its own history off the screen model.
   */
  seenLinks: Map<string, WorkLink>;
  /** workLinksKey() of the last `links` frame sent, to emit only on change. */
  lastLinksKey: string;
  /** Normalized git remote of the dir (for bare `#N` refs), when known. */
  repoUrl?: string;
  killTimer: NodeJS.Timeout | null;
  /**
   * The process has exited. The terminal stays known — attachable, listed in
   * hello — until its final preview, screen and `exit` frame are sent (see
   * handleExit); only then is it forgotten.
   */
  exited: boolean;
  exitCode: number | null;
}

export interface TerminalManagerOptions {
  send: (msg: LocalDaemonMessage) => void;
  lookupClaim?: (opts: LookupOptions) => Promise<LookupResult>;
  attention: AttentionTracker;
  /** Current allowlist (absolute paths); re-read on every spawn. */
  getAllowedDirs: () => string[];
  /** Git remote for the allowlisted dir containing `dir`, when detected. */
  getRepoUrlForDir?: (dir: string) => string | undefined;
  hookSettingsPath: string;
  /** Directory holding the `claude` shim; prepended to every spawn's PATH. */
  shimDir?: string;
  /** ZDOTDIR wrapper (see writeZshDotDir) that keeps the shim first for zsh. */
  zdotDir?: string;
  getHookServerPort: () => number;
  /** What this machine's `claude` accepts (see probeClaudeCli), once probed. */
  getClaudeCaps?: () => ClaudeCliCaps | null;
  onStatus?: (line: string) => void;
}

export class TerminalManager {
  private readonly terminals = new Map<string, ManagedTerminal>();
  // Object identity separates a cancelled lookup from a retry of the same id.
  private readonly checking = new Map<string, { sessionId: string }>();

  constructor(private readonly opts: TerminalManagerOptions) {}

  /** Known: running, or exited with its final frames not yet sent. */
  has(terminalId: string): boolean {
    return this.terminals.has(terminalId);
  }

  /** A claimed parent gives us no authority over separate child histories. */
  canReadSubagents(terminalId: string): boolean {
    const term = this.terminals.get(terminalId);
    return !!term && !term.claimId;
  }

  cancelPendingClaims(): void {
    this.checking.clear();
  }

  /** Only available until the final frames (including a late Stop hook) are sent. */
  hookTokenFor(terminalId: string): string | undefined {
    return this.terminals.get(terminalId)?.hookToken;
  }

  /** Known and its process still running. */
  isLive(terminalId: string): boolean {
    const term = this.terminals.get(terminalId);
    return term !== undefined && !term.exited;
  }

  /** The PTY process of each terminal still running (its shell or agent CLI), and its dir. */
  livePids(): Array<{ terminalId: string; pid: number; dir: string; codexRollout?: string }> {
    return [...this.terminals.values()]
      .filter((t) => !t.exited)
      .map((t) => ({
        terminalId: t.terminalId,
        pid: t.pty.pid,
        dir: t.dir,
        codexRollout: t.codexRollout,
      }));
  }

  /**
   * Running terminals for the hello frame. One whose process exited but whose
   * final frames are still going out counts as running: if hello told the
   * server otherwise, it would close the row as a daemon restart and then
   * refuse the screen and exit code that follow.
   */
  terminalsSync(): LocalDaemonTerminalSync[] {
    // Hello reconciles any omitted launches as exited. No unfinished check
    // from the previous connection may launch a PTY after that snapshot.
    this.cancelPendingClaims();
    return [...this.terminals.keys()].map((terminalId) => ({ terminalId, running: true }));
  }

  async spawn(msg: SpawnMessage, authorize: () => boolean = () => true): Promise<void> {
    if (this.checking.has(msg.terminalId)) return;
    if (this.terminals.has(msg.terminalId)) {
      // Duplicate spawn (e.g. server retry) — the terminal is already up.
      this.opts.send({ type: "started", terminalId: msg.terminalId });
      return;
    }
    let pending: { sessionId: string } | undefined;
    try {
      let claimId: string | undefined;
      let codexRollout: string | undefined;
      if (msg.spec.kind === "agent" && msg.spec.claimSession) {
        const { agent, resumeSessionId } = msg.spec;
        if (!resumeSessionId || (agent !== "claude-code" && agent !== "codex")) {
          throw new Error("Invalid session claim");
        }
        claimId = resumeSessionId.toLowerCase();
        if (
          [...this.checking.values()].some((check) => check.sessionId === claimId) ||
          [...this.terminals.values()].some((t) => !t.exited && t.claimId === claimId)
        ) {
          throw new Error("The session is already open in Optio");
        }
        // A claim may have waited for capacity or a reconnection. Check the
        // actual transcript and process table again immediately before PTY creation.
        pending = { sessionId: claimId };
        this.checking.set(msg.terminalId, pending);
        const allowedDirs = this.opts.getAllowedDirs();
        const result = await (this.opts.lookupClaim ?? lookupSession)({
          agent,
          sessionId: claimId,
          allowedDirs,
        });
        if (this.checking.get(msg.terminalId) !== pending) return;
        if (result.error !== undefined) throw new Error(result.error);
        if (result.session.live) throw new Error(`Session unavailable: ${result.session.live}`);
        if (
          result.session.dir !== msg.dir ||
          JSON.stringify(allowedDirs) !== JSON.stringify(this.opts.getAllowedDirs())
        ) {
          throw new Error("The session directory or shared folders changed. Claim it again.");
        }
        if (agent === "codex") codexRollout = result.path;
      }
      const dir = this.validateDir(msg.dir);
      const shell = process.env.SHELL || "/bin/bash";
      let args: string[];
      switch (msg.spec.kind) {
        case "shell":
          args = ["-l"];
          break;
        case "command":
          args = ["-l", "-c", msg.spec.command];
          break;
        case "agent":
          args = [
            "-l",
            "-c",
            buildAgentCommand(msg.spec.agent, msg.spec.prompt, this.opts.hookSettingsPath, {
              mode: msg.spec.mode,
              resumeSessionId: msg.spec.resumeSessionId,
              model: msg.spec.model,
              effort: msg.spec.effort,
              permissionMode: msg.spec.permissionMode,
              claudeCaps: this.opts.getClaudeCaps?.(),
              provider: msg.spec.provider ?? null,
            }),
          ];
          break;
      }

      const env = cleanEnv();
      // The shim makes a hand-launched `claude` report hooks too (see
      // writeClaudeShim). Login rc files that *prepend* to PATH keep it;
      // ones that reset PATH lose it, and the terminal degrades to the
      // silence heuristic as before.
      if (this.opts.shimDir) {
        env.PATH = env.PATH ? `${this.opts.shimDir}:${env.PATH}` : this.opts.shimDir;
        env.OPTIO_LOCAL_HOOK_SETTINGS = this.opts.hookSettingsPath;
        env.OPTIO_LOCAL_SHIM_DIR = this.opts.shimDir;
        // zsh: route dotfiles through the wrapper so rc files that prepend
        // their own bins (~/.local/bin, asdf shims) can't bury the shim.
        if (this.opts.zdotDir && basename(shell) === "zsh") {
          // A daemon started from inside an Optio terminal inherits that
          // terminal's wrapper as ZDOTDIR; handing it on as the "user"
          // dotdir would make the wrapper source itself forever ("job table
          // full or recursion limit exceeded"). The wrapper records the real
          // one in OPTIO_USER_ZDOTDIR, so that wins when present.
          env.OPTIO_USER_ZDOTDIR =
            env.OPTIO_USER_ZDOTDIR || env.ZDOTDIR || env.HOME || os.homedir();
          env.ZDOTDIR = this.opts.zdotDir;
        }
      }
      // A session claim may have awaited a live-process check. Recheck
      // ownership and connection before launching anything.
      if (!authorize()) throw new Error("Session unavailable for this pairing");
      const hookToken = randomBytes(32).toString("hex");
      const pty = ptySpawn(shell, args, {
        name: "xterm-256color",
        cols: clampDimension(msg.cols, LOCAL_DEFAULT_COLS),
        rows: clampDimension(msg.rows, LOCAL_DEFAULT_ROWS),
        cwd: dir,
        env: {
          ...env,
          ...TERMINAL_ENV,
          OPTIO_LOCAL_HOOK_TOKEN: hookToken,
          OPTIO_LOCAL_TERMINAL_ID: msg.terminalId,
          OPTIO_LOCAL_DAEMON_PORT: String(this.opts.getHookServerPort()),
        },
      });

      const term: ManagedTerminal = {
        hookToken,
        terminalId: msg.terminalId,
        pty,
        dir,
        claimId,
        codexRollout,
        ring: new RingBuffer(RING_CAPACITY),
        // The screen model answers the program's queries (see ScreenModel)
        // and relays what the program says about itself (OSC 7501).
        screen: new ScreenModel(
          pty.cols,
          pty.rows,
          (reply) => {
            if (term.exited) return;
            try {
              pty.write(reply);
            } catch {
              // exited under us
            }
          },
          (report) => {
            if (!term.exited) this.opts.attention.statusEvent(term.terminalId, report);
          },
        ),
        subscribed: false,
        previewTimer: null,
        lastPreviewAt: 0,
        seenLinks: new Map(),
        lastLinksKey: "",
        repoUrl: normalizeOptional(this.opts.getRepoUrlForDir?.(dir)),
        killTimer: null,
        exited: false,
        exitCode: null,
      };
      this.terminals.set(msg.terminalId, term);
      if (msg.spec.kind === "agent") this.opts.attention.markAgent(msg.terminalId);

      pty.onData((data) => this.handleData(term, data));
      pty.onExit(({ exitCode }) => this.handleExit(term, exitCode));

      this.opts.send({ type: "started", terminalId: msg.terminalId });
      this.sendSize(term);
      this.opts.onStatus?.(`spawned terminal ${msg.terminalId} (${msg.spec.kind}) in ${dir}`);
    } catch (err) {
      if (pending && this.checking.get(msg.terminalId) !== pending) return;
      const message = err instanceof Error ? err.message : String(err);
      this.opts.send({ type: "spawn-error", terminalId: msg.terminalId, message });
      this.opts.onStatus?.(`spawn failed for terminal ${msg.terminalId}: ${message}`);
    } finally {
      if (pending && this.checking.get(msg.terminalId) === pending)
        this.checking.delete(msg.terminalId);
    }
  }

  input(terminalId: string, dataB64: string): void {
    const term = this.terminals.get(terminalId);
    if (!term || term.exited) return;
    const data = Buffer.from(dataB64, "base64").toString("utf-8");
    // A viewer's emulator answering a query: the screen model already did
    // (`answersQueries`), and a second answer would be typed into the program.
    if (isTerminalQueryReply(data)) return;
    term.pty.write(data);
    // The human responded — clears a sticky needs_you back to working.
    this.opts.attention.onInput(terminalId);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const term = this.terminals.get(terminalId);
    if (!term || term.exited) return;
    try {
      term.pty.resize(
        clampDimension(cols, LOCAL_DEFAULT_COLS),
        clampDimension(rows, LOCAL_DEFAULT_ROWS),
      );
    } catch {
      // resizing a just-exited pty throws — ignore
    }
    term.screen.resize(term.pty.cols, term.pty.rows);
    // Every viewer hears the new grid, including the one that asked: the
    // others switch to rendering this size scaled-to-fit.
    this.sendSize(term);
  }

  /** Tell the server (and so every viewer) the PTY's current grid. */
  private sendSize(term: ManagedTerminal): void {
    this.opts.send({
      type: "size",
      terminalId: term.terminalId,
      cols: term.pty.cols,
      rows: term.pty.rows,
    });
  }

  /**
   * The final screen, sent right before `exit`: what a viewer attached at
   * that moment would have seen, at the grid it was drawn for. The server
   * persists it so the session can be read back after the PTY is gone.
   */
  private sendSnapshot(term: ManagedTerminal): void {
    if (term.ring.size === 0) return;
    this.opts.send({
      type: "snapshot",
      terminalId: term.terminalId,
      dataB64: screenBytes(term, SNAPSHOT_BYTES).toString("base64"),
      cols: term.pty.cols,
      rows: term.pty.rows,
    });
  }

  kill(terminalId: string, signal?: string): void {
    if (this.checking.delete(terminalId)) {
      this.opts.send({ type: "spawn-error", terminalId, message: "Claim cancelled" });
      return;
    }
    const term = this.terminals.get(terminalId);
    if (!term || term.exited) return;
    try {
      term.pty.kill(signal ?? "SIGTERM");
    } catch {
      // already dead
    }
    if (!term.killTimer) {
      term.killTimer = setTimeout(() => {
        term.killTimer = null;
        // Track this PTY, not the id: teardown removes it from the map
        // immediately, and a later process can reuse that id.
        if (!term.exited) {
          try {
            term.pty.kill("SIGKILL");
          } catch {
            // already dead
          }
        }
      }, KILL_ESCALATION_MS);
    }
  }

  /**
   * Snapshot the screen and enable live output atomically (in that order):
   * frames go out on one socket, so the viewer sees the terminal as it stands
   * followed by every subsequent byte — no gap. The snapshot names the grid
   * it was drawn for, so a viewer can lay it out at that size before it
   * applies its own. An exited terminal whose final frames are still going
   * out attaches the same way: its screen, then the snapshot and `exit` that
   * follow on this socket.
   */
  attach(terminalId: string, attachId: string): void {
    const term = this.terminals.get(terminalId);
    if (!term) {
      this.opts.send({
        type: "attach-error",
        terminalId,
        attachId,
        message: "Unknown terminal — the daemon may have restarted since it ran",
      });
      return;
    }
    this.opts.send({
      type: "scrollback",
      terminalId,
      attachId,
      dataB64: screenBytes(term, ATTACH_BYTES).toString("base64"),
      cols: term.screen.cols,
      rows: term.screen.rows,
    });
    term.subscribed = true;
    // A new viewer must know the grid before it can render it faithfully.
    this.sendSize(term);
  }

  detach(terminalId: string): void {
    const term = this.terminals.get(terminalId);
    if (term) term.subscribed = false;
  }

  /**
   * Drop every output subscription. Called on (re)connect: a fresh server
   * connection holds no viewer state, so output must not resume until the
   * server sends a new `attach`.
   */
  clearAllSubscriptions(): void {
    for (const term of this.terminals.values()) {
      term.subscribed = false;
    }
  }

  /**
   * Kill every PTY (daemon shutdown). Best-effort reports each terminal as
   * exited first — on a clean shutdown the WS is still open, so the server
   * marks the rows exited instead of leaving them "running" on an offline
   * host (the injected `send` drops frames once the socket is down).
   */
  killAll(): void {
    this.checking.clear();
    for (const term of this.terminals.values()) {
      if (term.previewTimer) clearTimeout(term.previewTimer);
      this.sendSnapshot(term);
      // A terminal already exiting reports its own code (handleExit's
      // pending flush sees it's gone and sends nothing more).
      this.opts.send({
        type: "exit",
        terminalId: term.terminalId,
        exitCode: term.exited ? term.exitCode : null,
      });
      this.opts.attention.remove(term.terminalId);
      if (!term.exited) this.kill(term.terminalId);
      term.screen.dispose();
    }
    this.terminals.clear();
  }

  private handleData(term: ManagedTerminal, data: string): void {
    if (this.terminals.get(term.terminalId) !== term) return;
    const chunk = Buffer.from(data, "utf-8");
    term.ring.append(chunk);
    term.screen.write(chunk);
    // Output trailing the exit still lands in the ring (and so the final
    // screen); the exit path sends the last preview itself.
    if (!term.exited) {
      this.opts.attention.feed(term.terminalId, chunk);
      this.schedulePreview(term);
    }
    if (term.subscribed) {
      this.opts.send({
        type: "output",
        terminalId: term.terminalId,
        dataB64: chunk.toString("base64"),
      });
    }
  }

  private handleExit(term: ManagedTerminal, exitCode: number | undefined): void {
    if (term.killTimer) {
      clearTimeout(term.killTimer);
      term.killTimer = null;
    }
    // killAll already cleaned up, or a second exit event.
    if (this.terminals.get(term.terminalId) !== term || term.exited) return;
    if (term.previewTimer) {
      clearTimeout(term.previewTimer);
      term.previewTimer = null;
    }
    this.opts.attention.remove(term.terminalId);
    // Stay known until the final frames are out: the server still has the
    // row running, and a viewer attaching now (a command like `echo hi`
    // exits before its pane even opens) must get the output, not "Unknown
    // terminal".
    term.exited = true;
    term.exitCode = exitCode ?? null;
    // Final preview so the wall shows the last output, and the final screen
    // so the pane can replay it — then the exit, so the server sees the
    // session's last words before it marks the row exited.
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, EXIT_FLUSH_MS));
    void Promise.race([this.emitPreview(term), timeout]).then(() => {
      if (this.terminals.get(term.terminalId) !== term) return; // killAll reported it
      this.sendSnapshot(term);
      this.opts.send({ type: "exit", terminalId: term.terminalId, exitCode: term.exitCode });
      this.terminals.delete(term.terminalId);
      this.opts.onStatus?.(`terminal ${term.terminalId} exited (code ${exitCode ?? "unknown"})`);
      term.screen.dispose();
    });
  }

  /** Throttled (≥2 s) preview emission. */
  private schedulePreview(term: ManagedTerminal): void {
    if (term.previewTimer) return;
    const delay = Math.max(0, PREVIEW_THROTTLE_MS - (Date.now() - term.lastPreviewAt));
    term.previewTimer = setTimeout(() => {
      term.previewTimer = null;
      void this.emitPreview(term);
    }, delay);
  }

  /** Waits for the screen model to parse everything written so far. */
  private async emitPreview(term: ManagedTerminal): Promise<void> {
    term.lastPreviewAt = Date.now();
    await term.screen.flush();
    const preview = buildPreview(term.screen.lines().join("\n"));
    this.opts.send({
      type: "preview",
      terminalId: term.terminalId,
      preview,
      lastActivityAt: new Date().toISOString(),
    });
    this.emitLinks(term);
  }

  /**
   * PR / ticket links seen anywhere on screen or in scrollback, merged into
   * everything seen before (a PR URL printed ten minutes ago still identifies
   * this session). Rides the preview throttle; sent only when the set changes.
   */
  private emitLinks(term: ManagedTerminal): void {
    // OSC 8 hyperlink URLs live only inside the escape sequence (the visible
    // text is just "#581"); the screen model keeps the text, so harvest the
    // URLs from the raw bytes. The sequence is atomic, so unlike visible text
    // it cannot be corrupted by cursor moves.
    const hyperlinks = extractHyperlinkUrls(term.ring.toBuffer().toString("utf-8"));
    const text = `${hyperlinks.join("\n")}\n${term.screen.allText()}`;
    for (const link of extractWorkLinks(text, {
      repoUrl: term.repoUrl,
      wrapWidth: term.pty.cols,
    })) {
      if (term.seenLinks.size >= MAX_WORK_LINKS) break;
      if (!term.seenLinks.has(link.url)) term.seenLinks.set(link.url, link);
    }
    // One badge per PR / ticket: a bare "#607" seen early and the PR's URL
    // printed later are the same PR.
    const links = dedupeWorkLinks([...term.seenLinks.values()]);
    const key = workLinksKey(links);
    if (key === term.lastLinksKey) return;
    term.lastLinksKey = key;
    this.opts.send({ type: "links", terminalId: term.terminalId, links });
  }

  /**
   * Defense in depth (the server also checks): the dir must exist and resolve
   * inside the allowlist.
   */
  private validateDir(dir: string): string {
    let resolved: string;
    try {
      resolved = realpathSync(dir);
    } catch {
      throw new Error(`Directory does not exist: ${dir}`);
    }
    if (!statSync(resolved).isDirectory()) {
      throw new Error(`Not a directory: ${dir}`);
    }
    const allowed = this.opts.getAllowedDirs().some((allowedDir) => {
      let allowedResolved: string;
      try {
        allowedResolved = realpathSync(allowedDir);
      } catch {
        return false;
      }
      return resolved === allowedResolved || resolved.startsWith(allowedResolved + sep);
    });
    if (!allowed) {
      throw new Error(`Directory is not in the allowlist: ${dir} — run \`optio local add\``);
    }
    return resolved;
  }
}

/**
 * The terminal as it stands, for a viewer to rebuild (ScreenModel.snapshot);
 * the raw tail of the output only if the model can't say.
 */
function screenBytes(term: ManagedTerminal, maxBytes: number): Buffer {
  try {
    const snapshot = term.screen.snapshot(maxBytes);
    // A screen too big for the frame even without scrollback (a huge grid).
    if (snapshot.length <= maxBytes) return snapshot;
  } catch {
    // fall through to the raw tail
  }
  return term.ring.tail(maxBytes);
}

function normalizeOptional(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return normalizeRepoUrl(url);
  } catch {
    return undefined;
  }
}

function clampDimension(value: number | undefined, fallback: number): number {
  if (!value || !Number.isFinite(value) || value < 1) return fallback;
  return Math.min(Math.floor(value), MAX_DIMENSION);
}

/**
 * Claude Code's per-session markers. If the daemon itself was launched from
 * inside a Claude Code session (a `!` shell, a hook, an agent), these leak
 * into every PTY and make nested `claude` runs believe they are child
 * sessions ("Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION
 * marker"). Terminals spawned here are always fresh top-level sessions.
 * Deliberately an explicit list: CLAUDE_CODE_OAUTH_TOKEN, *_USE_VERTEX, etc.
 * are real user configuration and must pass through.
 */
const CLAUDE_SESSION_MARKERS = new Set([
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_SESSION_ID",
]);

/** Drop undefined values (node-pty wants strings) and inherited Claude Code session markers. */
export function scrubSpawnEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (
      value === undefined ||
      CLAUDE_SESSION_MARKERS.has(key) ||
      ["OPTIO_TOKEN", "OPTIO_SERVER", "OPTIO_LOCAL_HOST_ID", "OPTIO_LOCAL_HOSTNAME"].includes(key)
    )
      continue;
    env[key] = value;
  }
  return env;
}

function cleanEnv(): Record<string, string> {
  const env = scrubSpawnEnv(process.env);
  for (const key of Object.keys(env)) {
    if (OUTER_TERMINAL_ENV.test(key)) delete env[key];
  }
  return env;
}

/**
 * What the terminal is, for the programs in it: xterm.js (the web viewer,
 * and the daemon's screen model that answers their queries) understands
 * xterm-256color and 24-bit color. Without COLORTERM, Claude Code and Codex
 * fall back to the 256-color palette and Codex drops most of its colors.
 */
const TERMINAL_ENV = { TERM: "xterm-256color", COLORTERM: "truecolor" } as const;

/**
 * Variables naming the terminal the daemon was started from (Ghostty, iTerm,
 * tmux, …). Passed on, they describe the wrong terminal: with
 * TERM_PROGRAM=ghostty Claude Code turns on the kitty keyboard protocol and
 * other features xterm.js doesn't have, TERMINFO points at a directory with
 * no xterm-256color, and TMUX makes programs wrap what they send (OSC 52
 * copies included) for a tmux that isn't there.
 */
const OUTER_TERMINAL_ENV =
  /^(?:TERM_PROGRAM(?:_VERSION)?|TERM_SESSION_ID|TERM_FEATURES|TERMINFO|TERMINFO_DIRS|COLORFGBG|LC_TERMINAL(?:_VERSION)?|ITERM_\w+|GHOSTTY_\w+|KITTY_\w+|WEZTERM_\w+|ALACRITTY_\w+|KONSOLE_\w+|VTE_VERSION|WT_SESSION|WT_PROFILE_ID|WARP_\w+|TMUX|TMUX_PANE|STY|ZELLIJ\w*)$/;

/**
 * pnpm extracts node-pty's prebuilt `spawn-helper` without its execute bit
 * (its install script does not restore it), which makes every spawn fail with
 * "posix_spawnp failed" on macOS. Best-effort fixup at daemon start.
 */
export function ensureSpawnHelperExecutable(): void {
  if (process.platform === "win32") return;
  try {
    const require = createRequire(import.meta.url);
    const ptyEntry = require.resolve("node-pty");
    const helper = join(
      dirname(ptyEntry),
      "..",
      "prebuilds",
      `${process.platform}-${process.arch}`,
      "spawn-helper",
    );
    const st = statSync(helper);
    if ((st.mode & 0o111) === 0) chmodSync(helper, st.mode | 0o755);
  } catch {
    // no prebuild for this platform (node-gyp build) — nothing to fix
  }
}
