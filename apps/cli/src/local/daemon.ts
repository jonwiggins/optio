import { SubagentTracker, subagentFrames } from "./subagent-tracker.js";
import { listAwsProfiles } from "./aws-profiles.js";
import { CLAIM_SESSION_ID_RE } from "@optio/shared";
import { basename, dirname, join } from "node:path";
import WebSocket from "ws";
import type {
  LocalAttentionState,
  LocalDaemonMessage,
  LocalTranscriptEntry,
  LocalHost,
  LocalHostAgentLimits,
  LocalHostAgentModels,
  LocalHostDir,
  LocalServerMessage,
} from "@optio/shared";
import type { ApiClient } from "../api/client.js";
import { CLI_VERSION } from "../version.js";
import { claudeHookSettingsPath } from "../config/paths.js";
import { audit, editPairing, setStatus, titlesCommand } from "../config/pairings.js";
import { verifiedClient, challenge, verifyIdentity, IdentityError } from "./pairing.js";
import type { Connection } from "./supervisor.js";
import { dim, green, red, yellow } from "../output/colors.js";
import { AttentionTracker } from "./attention.js";
import { DirAllowlistError, addAllowedDir, removeAllowedDir } from "./dir-allowlist.js";
import { detectRepoUrl } from "./git-remote.js";
import { resolveFlagDirs, withFlagDirs } from "./flag-dirs.js";
import { hostname } from "node:os";
import {
  startHookServer,
  writeClaudeHookSettings,
  writeClaudeShim,
  writeZshDotDir,
} from "./hook-server.js";
import { UsageTracker } from "./usage-tracker.js";
import { TranscriptTracker } from "./transcript-tracker.js";
import { CodexSessionFinder } from "./codex-sessions.js";
import { codexThreadIdFromPath } from "./codex-transcript.js";
import { readSessionTranscript } from "./transcript-backfill.js";
import { lookupSession } from "./session-lookup.js";
import { machineSessions } from "./session-list.js";
import { SessionExporter } from "./session-export.js";
import { fetchCodexLimitsLive, readAgentLimits } from "./codex-limits.js";
import { probeClaudeCli, probeCodexModels, type ClaudeCliCaps } from "./cli-probes.js";
import { freshCodexCredentials, hasCodexCredentials } from "./codex-credentials.js";
import { freshClaudeCredentials, hasClaudeCredentials } from "./claude-credentials.js";
import { TerminalManager, ensureSpawnHelperExecutable } from "./terminal-manager.js";

/** One pairing's WebSocket and everything it may address. */
const PING_INTERVAL_MS = 30_000;
const AGENT_LIMITS_INTERVAL_MS = 3 * 60_000;
// A turn that just ended wrote its rate limits to Codex's session log; read
// them a moment later so the limits pill moves with the session.
const LIMITS_AFTER_TURN_MS = 2000;
// How often the agent CLIs are asked what they accept / offer. Claude Code
// updates itself, so its flags are re-read hourly; Codex's model catalog
// changes with its releases.
const CLAUDE_PROBE_INTERVAL_MS = 60 * 60_000;
const AGENT_MODELS_INTERVAL_MS = 6 * 60 * 60_000;
const BACKOFF_INITIAL_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
// How often a running agent's transcript is re-read between hook events, so
// the conversation view keeps up mid-turn (a turn can be many tool calls
// long; hooks only fire at its edges). A size check when nothing changed.
const TRANSCRIPT_POLL_MS = 3000;
// Entries per `transcript` frame — keeps each frame far under the server's
// 1 MB limit even when every entry is at its text cap.
const TRANSCRIPT_BATCH = 40;

interface RememberedAttention {
  state: LocalAttentionState;
  reason: string;
  /** Whether the server has received this state (false while offline). */
  acked: boolean;
}

export async function servePairing(opts: Connection): Promise<void> {
  const { execute } = opts.pair.grants;
  const { owners } = opts;
  const owner = opts.pair.id;
  let pair = opts.pair;
  let shuttingDown = false;
  let verified = false;
  let ws: WebSocket | null = null;
  let wake: (() => void) | undefined;
  let backoff = BACKOFF_INITIAL_MS;
  const grants = () => ({
    ...pair.grants,
    remoteDirs: pair.grants.remoteDirs && opts.remoteDirs,
    sessionTitles: pair.grants.sessionTitles === true && opts.sessionTitles,
  });
  const active = () => !shuttingDown && !pair.paused && opts.current()?.revision === pair.revision;
  const connected = (socket: WebSocket) =>
    socket === ws && verified && socket.readyState === WebSocket.OPEN && active();
  const state = (value: Parameters<typeof setStatus>[1]) => {
    try {
      if (!opts.provisioned) setStatus(pair, value, grants());
    } catch {
      status(yellow("Could not write local connection status"));
    }
  };
  const status = (line: string) => {
    const ts = new Date().toTimeString().slice(0, 8);
    process.stdout.write(dim("[" + ts + " " + pair.name + "] ") + line + "\n");
  };
  let flagDirs: LocalHostDir[] = [];
  const allowedDirs = () => withFlagDirs(opts.current()?.dirs ?? [], flagDirs);

  const hookSettingsPath = claudeHookSettingsPath();
  const runtime = dirname(hookSettingsPath);
  if (execute) {
    writeClaudeHookSettings(hookSettingsPath);
    ensureSpawnHelperExecutable();
  }
  const shimDir = execute ? writeClaudeShim(join(runtime, "bin")) : undefined;
  const zdotDir = execute ? writeZshDotDir(join(runtime, "zsh")) : undefined;
  let pingTimer: NodeJS.Timeout | null = null;
  let limitsTimer: NodeJS.Timeout | null = null;
  let lastLimitsKey = "";
  const sendAgentLimits = () => {
    let limits: LocalHostAgentLimits;
    try {
      limits = readAgentLimits();
    } catch {
      return;
    }
    const key = JSON.stringify(limits);
    if (key === lastLimitsKey) return; // unchanged since last report
    lastLimitsKey = key;
    send({ type: "agent-limits", limits });
  };
  let limitsSoon: NodeJS.Timeout | null = null;
  const readLimitsSoon = () => {
    if (limitsSoon) return;
    limitsSoon = setTimeout(() => {
      limitsSoon = null;
      sendAgentLimits();
    }, LIMITS_AFTER_TURN_MS);
    limitsSoon.unref();
  };

  // What this machine's `claude` accepts, so a spawn never passes a flag an
  // older Claude Code would refuse to start with (see buildAgentCommand).
  let claudeCaps: ClaudeCliCaps | null = null;
  const refreshClaudeCaps = async () => {
    claudeCaps = (await probeClaudeCli().catch(() => null)) ?? claudeCaps;
  };

  // The models this machine's Codex offers, for Optio's model and effort
  // pickers. Read once at start and every few hours; re-sent on reconnect.
  let agentModels: LocalHostAgentModels | null = null;
  let modelsProbe: Promise<void> | null = null;
  const sendAgentModels = () => {
    if (agentModels) send({ type: "agent-models", models: agentModels });
  };
  const refreshAgentModels = (): Promise<void> => {
    modelsProbe ??= (async () => {
      const codex = await probeCodexModels().catch(() => null);
      if (codex) {
        agentModels = { codex: { models: codex, fetchedAt: new Date().toISOString() } };
        sendAgentModels();
      }
    })().finally(() => {
      modelsProbe = null;
    });
    return modelsProbe;
  };
  const probes: NodeJS.Timeout[] = [];

  /** Last attention per terminal, re-emitted after reconnect if unacked. */
  const attentionByTerminal = new Map<string, RememberedAttention>();

  const usage = new UsageTracker();
  const pendingUsage = new Map<string, Extract<LocalDaemonMessage, { type: "usage" }>>();
  const transcript = new TranscriptTracker({
    // Codex has no hooks; its rollout's turn boundaries are the authoritative
    // attention signal (its TUI repaints after finishing, so silence never comes).
    onCodexTurn: (terminalId, signal) => {
      if (manager.isLive(terminalId)) attention.turnEvent(terminalId, signal);
    },
  });

  const sendRaw = (msg: LocalDaemonMessage): boolean => {
    if (!ws || !connected(ws)) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  };

  /** Ship a terminal's new transcript entries, batched. */
  const sendTranscript = (terminalId: string, entries: LocalTranscriptEntry[]): void => {
    for (let i = 0; i < entries.length; i += TRANSCRIPT_BATCH) {
      sendRaw({ type: "transcript", terminalId, entries: entries.slice(i, i + TRANSCRIPT_BATCH) });
    }
  };

  /** Re-read a terminal's transcript (when known) and ship what's new. */
  const subagents = new Map<string, { path: string; tracker: SubagentTracker }>();
  const flushTranscript = (terminalId: string): void => {
    const known = transcript.paths().find(([id]) => id === terminalId);
    if (!known) return;
    if (ws?.readyState === WebSocket.OPEN && manager.canReadSubagents(terminalId)) {
      let reader = subagents.get(terminalId);
      if (!reader || reader.path !== known[1]) {
        reader = { path: known[1], tracker: new SubagentTracker(known[1], known[2]) };
        subagents.set(terminalId, reader);
      }
      for (const batch of subagentFrames(reader.tracker.poll()))
        sendRaw({ type: "subagent", terminalId, batch });
    }
    const next = usage.update(terminalId, known[1], known[2]);
    if (next) send({ type: "usage", terminalId, usage: next });
    sendTranscript(terminalId, transcript.update(terminalId, known[1], known[2]));
  };

  // One outbound path: drop while disconnected (don't queue), EXCEPT
  // attention and usage, which are remembered and re-sent after the next hello.
  const send = (msg: LocalDaemonMessage): void => {
    if (msg.type === "attention") {
      attentionByTerminal.set(msg.terminalId, {
        state: msg.state,
        reason: msg.reason,
        acked: false,
      });
    } else if (msg.type === "exit") {
      attentionByTerminal.delete(msg.terminalId);
      // A revoked host will never reconnect to reconcile its running rows.
      // On the old, already verified socket only, finalize the terminal
      // without any output, transcript, status details or new credentials.
      if (!active()) {
        const current = opts.current();
        if (
          (!current || !current.grants.execute) &&
          verified &&
          ws?.readyState === WebSocket.OPEN
        ) {
          try {
            ws.send(JSON.stringify({ type: "exit", terminalId: msg.terminalId, exitCode: null }));
          } catch {
            /* transport already gone */
          }
        }
        return;
      }
      // The last turn's lines land in the transcript right before the
      // process exits; read them once more so the stored conversation is
      // complete, ahead of the `exit` on the same socket.
      flushTranscript(msg.terminalId);
      subagents.delete(msg.terminalId);
      usage.remove(msg.terminalId);
      transcript.remove(msg.terminalId);
    }
    if (msg.type === "usage") pendingUsage.set(msg.terminalId, msg);
    if (!sendRaw(msg)) return;
    if (msg.type === "usage") pendingUsage.delete(msg.terminalId);
    if (msg.type === "attention") {
      const entry = attentionByTerminal.get(msg.terminalId);
      if (entry) entry.acked = true;
    }
  };

  const attention = new AttentionTracker({
    onEvent: (event) => {
      send({
        type: "attention",
        terminalId: event.terminalId,
        state: event.state,
        reason: event.reason,
      });
      // A turn ended (or started): Codex may have logged fresh limits.
      readLimitsSoon();
    },
  });

  const manager = new TerminalManager({
    send,
    attention,
    getAllowedDirs: () => allowedDirs().map((d) => d.path),
    getRepoUrlForDir: (dir) => {
      const entry = allowedDirs()
        .filter((d) => dir === d.path || dir.startsWith(`${d.path}/`))
        .sort((a, b) => b.path.length - a.path.length)[0];
      return entry?.repoUrl;
    },
    hookSettingsPath,
    shimDir,
    zdotDir,
    getHookServerPort: () => hookServer!.port,
    getClaudeCaps: () => claudeCaps,
    onStatus: (line) => status(JSON.stringify(line)),
  });

  const exporter = new SessionExporter({
    allowedDirs: () => allowedDirs().map((d) => d.path),
    available: (id) => owners.available(owner, id),
  });

  // Agent session ids already reported, so each terminal sends its id once.
  const reportedSessions = new Map<string, string>();
  const reportSession = (terminalId: string, agentSessionId: string) => {
    if (!CLAIM_SESSION_ID_RE.test(agentSessionId)) return false;
    if (reportedSessions.get(terminalId) === agentSessionId) return true;
    try {
      if (!owners.bind(owner, agentSessionId, terminalId)) return false;
    } catch {
      status(yellow("Cannot record session ownership. Transcript withheld."));
      return false;
    }
    reportedSessions.set(terminalId, agentSessionId);
    send({ type: "session", terminalId, agentSessionId });
    return true;
  };

  let hookServer: Awaited<ReturnType<typeof startHookServer>> | undefined;
  opts.reconnect = () => {
    verified = false;
    manager.cancelPendingClaims();
    ws?.terminate();
    backoff = BACKOFF_INITIAL_MS;
    wake?.();
  };
  opts.stop = () => {
    manager.killAll();
    shuttingDown = true;
    verified = false;
    wake?.();
    if (ws?.readyState === WebSocket.OPEN) {
      // Flush the exit frames in order, but never wait on a non-responsive peer.
      const socket = ws;
      socket.close(1000, "Local pairing stopped");
      const deadline = setTimeout(() => socket.terminate(), 1000);
      socket.once("close", () => clearTimeout(deadline));
    } else ws?.terminate();
    for (const timer of probes) clearInterval(timer);
    if (limitsSoon) clearTimeout(limitsSoon);
    void hookServer?.close();
    state("stopped");
  };

  if (execute)
    hookServer = await startHookServer(
      (id) => manager.hookTokenFor(id),
      (terminalId, eventName, payload) => {
        // A hook from a terminal whose process just exited (the final Stop) still
        // carries its session id, usage and transcript, sent ahead of its `exit`;
        // attention is over for it.
        if (manager.isLive(terminalId)) attention.hookEvent(terminalId, eventName);
        // The agent's own session id makes the run resumable (`claude --resume`).
        if (!payload.sessionId || !reportSession(terminalId, payload.sessionId)) return;
        // Every hook names the transcript; Stop is when a turn's usage is
        // complete, but folding on each event keeps the header fresh mid-turn too.
        if (
          payload.transcriptPath &&
          basename(payload.transcriptPath) === payload.sessionId + ".jsonl"
        ) {
          const next = usage.update(terminalId, payload.transcriptPath);
          if (next) send({ type: "usage", terminalId, usage: next });
          sendTranscript(terminalId, transcript.update(terminalId, payload.transcriptPath));
        }
      },
    );

  if (shuttingDown) {
    void hookServer?.close();
    return;
  }

  // Codex has no hooks Optio can use without asking the person to trust them;
  // its session is the rollout file its process holds open (codex-sessions.ts).
  const codexSessions = new CodexSessionFinder();
  const followCodex = async () => {
    const found = await codexSessions
      // A directory/time guess can select another deployment's rollout.
      // Use only process-owned or explicitly claimed sessions when shared.
      .scan(
        manager.livePids().map((t) => ({ ...t, dir: opts.canInferRollout() ? t.dir : undefined })),
      )
      .catch(() => new Map<string, string>());
    for (const [terminalId, path] of found) {
      if (!manager.has(terminalId)) continue;
      const threadId = codexThreadIdFromPath(path);
      // The thread id makes the session resumable (`codex resume <id>`).
      if (!threadId || !reportSession(terminalId, threadId)) continue;
      if (transcript.pathOf(terminalId) !== path) {
        sendTranscript(terminalId, transcript.update(terminalId, path, "codex"));
      }
      const next = usage.update(terminalId, path, "codex");
      if (next) send({ type: "usage", terminalId, usage: next });
    }
  };

  // Between hooks, keep the conversation view current for live sessions.
  if (execute) {
    void refreshClaudeCaps();
    void refreshAgentModels();
    probes.push(
      setInterval(() => void refreshClaudeCaps(), CLAUDE_PROBE_INTERVAL_MS),
      setInterval(() => void refreshAgentModels(), AGENT_MODELS_INTERVAL_MS),
      setInterval(() => {
        void followCodex().finally(() => {
          for (const [terminalId] of transcript.paths()) {
            if (!manager.has(terminalId)) {
              subagents.delete(terminalId);
              transcript.remove(terminalId);
              continue;
            }
            flushTranscript(terminalId);
          }
        });
      }, TRANSCRIPT_POLL_MS),
    );
  }

  async function handleServerMessage(msg: LocalServerMessage, socket: WebSocket): Promise<void> {
    const valid = () => connected(socket);
    if (msg.type === "credentials") {
      // Only absence means Claude. An unknown discriminator must never
      // fall through to a different credential.
      if (msg.agent !== undefined && msg.agent !== "codex") return;
      if (typeof msg.requestId !== "string" || !msg.requestId || msg.requestId.length > 256) return;
      return answerCredentials(msg.requestId, msg.agent, valid);
    }
    if (msg.type === "dirs") return answerDirsRequest(msg, valid);
    if (!execute) {
      const error = "Local execution is disabled for this deployment";
      switch (msg.type) {
        case "spawn":
          sendRaw({ type: "spawn-error", terminalId: msg.terminalId, message: error });
          break;
        case "attach":
          sendRaw({
            type: "attach-error",
            terminalId: msg.terminalId,
            attachId: msg.attachId,
            message: error,
          });
          break;
        case "session-lookup":
          sendRaw({
            type: "session-lookup-result",
            requestId: msg.requestId,
            error,
            code: "not_found",
          });
          break;
        case "session-list":
          sendRaw({ type: "session-list-result", requestId: msg.requestId, error });
          break;
        case "session-export":
          sendRaw({
            type: "session-export-result",
            requestId: msg.requestId,
            error,
            code: "not_found",
          });
          break;
        case "transcript-request":
          sendRaw({
            type: "transcript-backfill",
            requestId: msg.requestId,
            terminalId: msg.terminalId,
            entries: [],
            done: true,
            error,
          });
          break;
        case "limits-refresh":
          sendRaw({ type: "limits-refresh-result", requestId: msg.requestId, error });
          break;
      }
      return;
    }
    switch (msg.type) {
      case "spawn":
        if (
          msg.spec.kind === "agent" &&
          msg.spec.resumeSessionId &&
          !owners.available(owner, msg.spec.resumeSessionId)
        ) {
          sendRaw({
            type: "spawn-error",
            terminalId: msg.terminalId,
            message: "Session unavailable",
          });
          return;
        }
        // The session's first turn is this prompt, not something typed into it.
        transcript.setLaunchPrompt(
          msg.terminalId,
          msg.spec.kind === "agent" ? msg.spec.prompt : undefined,
        );
        await manager.spawn(msg, () => {
          if (!valid()) return false;
          if (msg.spec.kind !== "agent" || !msg.spec.resumeSessionId) return true;
          const id = msg.spec.resumeSessionId;
          return (
            (msg.spec.claimSession || owners.owns(owner, id)) &&
            owners.bind(owner, id, msg.terminalId)
          );
        });
        return;
      case "input":
        manager.input(msg.terminalId, msg.dataB64);
        return;
      case "resize":
        manager.resize(msg.terminalId, msg.cols, msg.rows);
        return;
      case "kill":
        manager.kill(msg.terminalId, msg.signal);
        return;
      case "attach":
        manager.attach(msg.terminalId, msg.attachId);
        return;
      case "detach":
        manager.detach(msg.terminalId);
        return;
      case "transcript-request":
        return answerTranscriptRequest(msg, valid);
      case "limits-refresh":
        return answerLimitsRefresh(msg.requestId, valid);
      case "session-lookup":
        return answerSessionLookup(msg, valid);
      case "session-list":
        return answerSessionList(msg, valid);
      case "session-export":
        return answerSessionExport(msg, valid);
      case "pong":
        return;
    }
  }

  /**
   * Optio asked whether this machine has a Claude Code or Codex session
   * started outside Optio, to claim it (see session-lookup.ts): read-only,
   * and only a session that ran in an allowlisted dir comes back with a dir.
   */
  async function answerSessionLookup(
    msg: Extract<LocalServerMessage, { type: "session-lookup" }>,
    valid: () => boolean,
  ): Promise<void> {
    try {
      if (!owners.available(owner, msg.sessionId)) throw new Error("Unavailable");
      const result = await lookupSession({
        sessionId: msg.sessionId,
        agent: msg.agent,
        allowedDirs: allowedDirs().map((d) => d.path),
      });
      if (!valid()) return;
      if (
        !owners.available(owner, msg.sessionId) ||
        (result.code === "outside_allowlist" && !opts.canInferRollout())
      )
        throw new Error("Unavailable");
      // The local transcript path is only for the daemon's tracker.
      sendRaw({
        type: "session-lookup-result",
        requestId: msg.requestId,
        session: result.session,
        error: result.error,
        code: result.code,
      });
    } catch {
      if (!valid()) return;
      sendRaw({
        type: "session-lookup-result",
        requestId: msg.requestId,
        error: "Session unavailable",
        code: "not_found",
      });
    }
  }

  /**
   * Optio asked which Claude Code and Codex sessions are on this machine
   * (see session-list.ts): read-only, only those that ran in shared folders,
   * and none that belongs to another pairing. Titles only if allowed here.
   */
  async function answerSessionList(
    msg: Extract<LocalServerMessage, { type: "session-list" }>,
    valid: () => boolean,
  ): Promise<void> {
    const { requestId } = msg;
    try {
      const query = msg.query ?? {};
      const titles = grants().sessionTitles;
      const dirs = allowedDirs().map((d) => d.path);
      const page = await machineSessions.list({
        search: typeof query.search === "string" ? query.search : undefined,
        agent: query.agent === "claude-code" || query.agent === "codex" ? query.agent : undefined,
        includeScripted: query.includeScripted === true,
        cursor: typeof query.cursor === "string" ? query.cursor : undefined,
        limit: Number.isFinite(query.limit) ? query.limit : undefined,
        titles,
        allowedDirs: dirs,
        available: (id) => owners.available(owner, id),
        active: valid,
      });
      if (!valid()) return;
      // Folders or titles withdrawn, or a session taken by another pairing, while it was
      // reading: this page may say too much.
      const now = allowedDirs().map((d) => d.path);
      if (
        titles !== grants().sessionTitles ||
        dirs.some((d) => !now.includes(d)) ||
        page.sessions.some((s) => !owners.available(owner, s.sessionId))
      )
        throw new Error("Settings changed");
      sendRaw({
        type: "session-list-result",
        requestId,
        page: {
          ...page,
          // With another deployment on this machine, how much runs elsewhere is about that one.
          ...(opts.canInferRollout()
            ? {}
            : { hiddenCount: null, missingCount: null, unverifiedCount: null }),
          // A provisioned workspace has no pairing of its own to change.
          ...(titles || opts.provisioned ? {} : { titlesCommand: titlesCommand(pair) }),
        },
      });
    } catch {
      if (!valid()) return;
      sendRaw({
        type: "session-list-result",
        requestId,
        error: "Could not list this machine's sessions. Try again.",
      });
    }
  }

  /** The person moves a session to a pod: hand its transcript over (session-export.ts). */
  async function answerSessionExport(
    msg: Extract<LocalServerMessage, { type: "session-export" }>,
    valid: () => boolean,
  ): Promise<void> {
    const answer = await exporter.answer(msg);
    if (!valid()) return exporter.closeAll();
    sendRaw({ type: "session-export-result", requestId: msg.requestId, ...answer });
  }

  /**
   * Optio asked for this machine's agent limits now (the refresh button on
   * Codex's usage pill): ask Codex directly, report them like the periodic
   * read does, and answer with them — or with why Codex couldn't say.
   */
  async function answerLimitsRefresh(requestId: string, valid: () => boolean): Promise<void> {
    try {
      const codex = await fetchCodexLimitsLive();
      if (!valid()) return;
      const limits: LocalHostAgentLimits = codex ? { codex } : readAgentLimits();
      lastLimitsKey = JSON.stringify(limits);
      send({ type: "agent-limits", limits });
      send({ type: "limits-refresh-result", requestId, limits });
    } catch {
      if (!valid()) return;
      send({
        type: "limits-refresh-result",
        requestId,
        error: "Could not read agent limits",
      });
    }
  }

  /**
   * Optio asked to add or remove an allowlisted directory (from the Machines
   * page or the New work form) — what `optio local add|remove` does here.
   * The answer carries the whole new list, which becomes the host's dirs.
   */
  async function answerDirsRequest(
    msg: Extract<LocalServerMessage, { type: "dirs" }>,
    valid: () => boolean,
  ): Promise<void> {
    const { requestId, op, path } = msg;
    if (!grants().remoteDirs || !["add", "remove"].includes(op)) {
      sendRaw({
        type: "dirs-result",
        requestId,
        error:
          "Remote directories are disabled for this pairing — use `optio local add|remove` on it",
      });
      return;
    }
    try {
      const change =
        op === "add"
          ? await addAllowedDir(path, { remote: true, pairing: pair, active: valid })
          : removeAllowedDir(path, { remote: true, pairing: pair, active: valid });
      if (!valid()) return;
      sendRaw({
        type: "dirs-result",
        requestId,
        dirs: withFlagDirs(change.dirs, flagDirs),
        path: change.path,
      });
      status("Remote directory " + op + " " + JSON.stringify(change.path));
    } catch (err) {
      if (!valid()) return;
      const message =
        err instanceof DirAllowlistError
          ? err.message
          : `Couldn't ${op} ${path}: ${err instanceof Error ? err.message : String(err)}`;
      sendRaw({ type: "dirs-result", requestId, error: message });
    }
  }

  /**
   * The server asked for a finished session's conversation (its transcript
   * was never streamed): read it off disk and send it in batches, the last
   * one marked `done` — with the reason when there is nothing to send.
   */
  async function answerTranscriptRequest(
    msg: Extract<LocalServerMessage, { type: "transcript-request" }>,
    valid: () => boolean,
  ): Promise<void> {
    if (!owners.owns(owner, msg.agentSessionId, msg.terminalId)) {
      sendRaw({
        type: "transcript-backfill",
        requestId: msg.requestId,
        terminalId: msg.terminalId,
        entries: [],
        done: true,
        error: "Session unavailable for this deployment",
      });
      return;
    }
    if (msg.claimSession) {
      // An external CLI may have continued this conversation elsewhere
      // after our PTY exited. Do not import that history automatically.
      const dirs = allowedDirs().map((d) => d.path);
      const verified =
        (msg.agent === "claude-code" || msg.agent === "codex") &&
        (await lookupSession({
          agent: msg.agent,
          sessionId: msg.agentSessionId,
          allowedDirs: dirs,
        }).catch(() => null));
      if (!valid()) return;
      if (
        !verified ||
        verified.error !== undefined ||
        verified.session.live ||
        JSON.stringify(dirs) !== JSON.stringify(allowedDirs().map((d) => d.path))
      ) {
        sendRaw({
          type: "transcript-backfill",
          requestId: msg.requestId,
          terminalId: msg.terminalId,
          entries: [],
          done: true,
          error: "Could not verify claimed session history",
        });
        return;
      }
    }
    const {
      entries,
      error,
      subagents: children,
      usage: recordedUsage,
    } = readSessionTranscript({
      agent: msg.agent,
      sessionId: msg.agentSessionId,
      subagentsOnly: msg.subagentsOnly,
      claimSession: msg.claimSession,
      allowedDirs: allowedDirs().map((d) => d.path),
      launchPrompt: msg.prompt,
    });
    if (recordedUsage) send({ type: "usage", terminalId: msg.terminalId, usage: recordedUsage });
    for (const subagent of subagentFrames(children ?? []))
      sendRaw({
        type: "transcript-backfill",
        requestId: msg.requestId,
        terminalId: msg.terminalId,
        subagent,
        entries: [],
        done: false,
      });
    const batches: LocalTranscriptEntry[][] = [];
    for (let i = 0; i < entries.length; i += TRANSCRIPT_BATCH) {
      batches.push(entries.slice(i, i + TRANSCRIPT_BATCH));
    }
    if (batches.length === 0) batches.push([]);
    batches.forEach((batch, i) => {
      const done = i === batches.length - 1;
      sendRaw({
        type: "transcript-backfill",
        requestId: msg.requestId,
        terminalId: msg.terminalId,
        entries: batch,
        done,
        ...(done && error ? { error } : {}),
      });
    });
  }

  /** Re-detect git remotes for every allowlisted dir (persisting changes). */
  async function refreshDirs(): Promise<LocalHostDir[]> {
    if (!execute && !grants().remoteDirs) return [];
    const dirs: LocalHostDir[] = [];
    for (const entry of opts.current()?.dirs ?? []) {
      if (!active()) return [];
      const repoUrl = await detectRepoUrl(entry.path);
      dirs.push(repoUrl ? { path: entry.path, repoUrl } : { path: entry.path });
    }
    if (!active()) return [];
    if (!opts.provisioned && JSON.stringify(dirs) !== JSON.stringify(opts.current()?.dirs)) {
      editPairing(pair, (p) => {
        for (const entry of p.dirs) {
          const detected = dirs.find((d) => d.path === entry.path);
          if (detected) entry.repoUrl = detected.repoUrl;
        }
      });
    }
    const { paths, missing } = resolveFlagDirs(opts.dirs ?? []);
    for (const path of missing) status(yellow(`--dir ${path}: no such directory here (yet)`));
    const extra: LocalHostDir[] = [];
    for (const path of paths) {
      if (!active()) return [];
      if (dirs.some((d) => d.path === path)) continue;
      const repoUrl = await detectRepoUrl(path);
      extra.push(repoUrl ? { path, repoUrl } : { path });
    }
    flagDirs = extra;
    return allowedDirs();
  }

  async function register(client: ApiClient) {
    const { host } = await client.post<{ host: LocalHost }>("/api/local/hosts/register", {
      hostId: pair.hostId,
      hostname: pair.hostname,
      name: opts.name ?? (!pair.hostId ? hostname().slice(0, 100) : undefined),
      platform: process.platform,
      arch: process.arch,
      daemonVersion: CLI_VERSION,
      // Advertise directories in hello after verifying this specific socket.
      dirs: [],
    });
    if (
      !active() ||
      !host.id ||
      host.userId !== pair.userId ||
      host.workspaceId !== pair.workspaceId ||
      (pair.hostId && pair.hostId !== host.id)
    )
      throw new IdentityError("Registered host changed");
    if (!pair.hostId) {
      editPairing(pair, (p) => {
        p.hostId = host.id;
      });
      pair.hostId = host.id;
    }
    return host;
  }

  function mayRefreshCodex() {
    return !opts.provisioned && pair.grants.refreshCodex === true;
  }

  async function answerCredentials(
    requestId: string,
    agent: "codex" | undefined,
    valid: () => boolean,
  ) {
    const request = pair;
    const name = agent === "codex" ? "Codex" : "Claude";
    const result = { type: "credentials-result" as const, requestId, agent };
    const record = (outcome: "denied" | "failed" | "cancelled" | "sent") =>
      audit(request, "refresh", outcome, agent ?? "claude");
    status(name + " access token requested");
    if (!(agent === "codex" ? mayRefreshCodex() : request.grants.refreshClaude)) {
      record("denied");
      sendRaw({ ...result, error: name + " refresh disabled for this pairing" });
      return;
    }
    const creds =
      agent === "codex"
        ? await freshCodexCredentials().catch(() => null)
        : await freshClaudeCredentials()
            .then((response) => (response.error ? null : response.creds))
            .catch(() => null);
    if (!valid()) {
      record("cancelled");
      return;
    }
    if (!creds) {
      record("failed");
      sendRaw({ ...result, error: "No fresh " + name + " login. Sign in on this machine." });
      return;
    }
    const sent = sendRaw({
      ...result,
      token: creds.accessToken,
      expiresAt: creds.expiresAt,
    });
    record(sent ? "sent" : "failed");
    status(sent ? name + " access token sent" : "Could not send " + name + " access token");
  }

  /** One connection lifetime; resolves when the socket closes. */
  function connectOnce(
    client: ApiClient,
    host: LocalHost,
    dirs: LocalHostDir[],
    claudeCredentials: boolean,
    codexCredentials: boolean,
  ): Promise<void> {
    return new Promise((resolve) => {
      const protocols = ["optio-ws-v1"];
      const token = client.getToken();
      if (token) protocols.push(`optio-auth-${token}`);
      const nonce = challenge();
      const socket = new WebSocket(client.getWsUrl("/ws/local/daemon"), protocols, {
        headers: { "x-optio-local-challenge": nonce, "x-optio-local-host": host.id },
        rejectUnauthorized: true,
        followRedirects: false,
        handshakeTimeout: 10000,
        maxPayload: 1024 * 1024,
      });
      ws = socket;
      const timeout = setTimeout(() => socket.terminate(), 15000);
      let mismatch = false;
      let awaitingPong = false;
      const helloOnce = () => {
        clearTimeout(timeout);
        verified = true;
        backoff = BACKOFF_INITIAL_MS;
        // A fresh connection has no viewers: the server dropped all relay
        // subscriptions when the old socket died (without sending detach).
        // Stop streaming output until it re-issues attach for each viewer.
        manager.clearAllSubscriptions();
        const hello: LocalDaemonMessage = {
          type: "hello",
          hostId: host.id,
          daemonVersion: CLI_VERSION,
          dirs,
          terminals: manager.terminalsSync(),
          claudeCredentials,
          codexCredentials,
          transcriptBackfill: execute,
          subagentBackfill: execute,
          manageDirs: grants().remoteDirs,
          modelProviders: execute,
          refreshLimits: execute,
          claimSessions: execute,
          listSessions: execute,
          exportSessions: execute,
          answersQueries: execute,
          awsProfiles: execute ? listAwsProfiles() : [],
        };
        if (!sendRaw(hello)) return socket.terminate();
        state("connected");
        // Usage snapshots replace totals on the server, so resending is safe.
        for (const msg of pendingUsage.values()) send(msg);
        subagents.clear(); // Replay child rows after reconnect; their per-agent seqs are stable.
        for (const [terminalId] of transcript.paths()) {
          const current = usage.current(terminalId);
          if (current) send({ type: "usage", terminalId, usage: current });
        }
        status(green("connected to " + pair.server + " as host " + JSON.stringify(host.id)));
        // Attention that changed while offline: bring the server up to date.
        for (const [terminalId, entry] of attentionByTerminal) {
          if (!entry.acked) {
            send({ type: "attention", terminalId, state: entry.state, reason: entry.reason });
          }
        }
        pingTimer = setInterval(() => {
          if (awaitingPong) return socket.terminate();
          awaitingPong = true;
          send({ type: "ping" });
        }, PING_INTERVAL_MS);
        if (!execute) return;
        // Agent subscription limits read off this machine (Codex session
        // logs). Once on connect, then every few minutes; the reader only
        // touches file tails so this is cheap.
        sendAgentLimits();
        limitsTimer = setInterval(sendAgentLimits, AGENT_LIMITS_INTERVAL_MS);
        // The server keeps the last catalog per host; a reconnect re-sends it.
        sendAgentModels();
      };

      socket.on("message", (raw) => {
        // Reject requests immediately. Leave the verified transport alive
        // for the supervisor to flush exit-only frames on an online unpair.
        if (ws !== socket || !active()) return;
        try {
          const msg = JSON.parse(raw.toString());
          if (!verified) {
            if (msg?.type !== "identity") throw new IdentityError("Expected server proof");
            verifyIdentity(msg, nonce, [host.id, pair.userId, pair.workspaceId], pair.publicKey);
            helloOnce();
            return;
          }
          if (msg?.type === "pong") awaitingPong = false;
          if (typeof msg?.type !== "string") return;
          void handleServerMessage(msg, socket).catch(() =>
            status(red("Could not handle Local request")),
          );
        } catch {
          mismatch = !verified;
          socket.terminate();
        }
      });
      socket.on("error", () => {
        if (!shuttingDown) status(red("WebSocket connection failed"));
      });
      socket.on("close", (code) => {
        clearTimeout(timeout);
        verified = false;
        if (limitsTimer) {
          clearInterval(limitsTimer);
          limitsTimer = null;
        }
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (ws === socket) {
          manager.cancelPendingClaims();
          exporter.closeAll();
          ws = null;
        }
        if (!shuttingDown) {
          state(mismatch ? "identity mismatch" : "disconnected");
          status(yellow(mismatch ? "Server identity mismatch" : "Disconnected (" + code + ")"));
        }
        resolve();
      });
    });
  }

  function wait(ms?: number) {
    return new Promise<void>((resolve) => {
      const timer = ms === undefined ? undefined : setTimeout(() => wake?.(), ms);
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
    });
  }

  status("Optio Local v" + CLI_VERSION + " for " + pair.server);
  while (!shuttingDown) {
    pair = opts.pair;
    if (!active()) {
      await wait();
      continue;
    }
    try {
      state("connecting");
      const client = await verifiedClient(pair, active);
      if (!active()) continue;
      const dirs = await refreshDirs();
      if (!active()) continue;
      if (execute && !dirs.length)
        status(yellow("No starting directories. Use optio local add <dir> --pairing " + pair.name));
      const host = await register(client);
      const [claude, codex] = await Promise.all([
        pair.grants.refreshClaude && hasClaudeCredentials().catch(() => false),
        mayRefreshCodex() && hasCodexCredentials().catch(() => false),
      ]);
      if (!active()) continue;
      await connectOnce(client, host, dirs, claude, codex);
    } catch (err) {
      if (!shuttingDown) {
        state(err instanceof IdentityError ? "identity mismatch" : "disconnected");
        status(
          red(
            err instanceof IdentityError
              ? err.message
              : "Connection failed. Check server, TLS and login.",
          ),
        );
      }
    }
    if (shuttingDown) break;
    if (pair.revision !== opts.pair.revision) continue;
    status(dim("Reconnecting in " + Math.round(backoff / 1000) + "s"));
    await wait(backoff);
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }
}
