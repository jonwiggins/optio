import { SubagentTracker, subagentFrames } from "./subagent-tracker.js";
import { listAwsProfiles } from "./aws-profiles.js";
import { dirname, join } from "node:path";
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
import {
  getHostIdForServer,
  loadLocalConfig,
  saveLocalConfig,
  setHostIdForServer,
} from "../config/local-store.js";
import { dim, green, red, yellow } from "../output/colors.js";
import { AttentionTracker } from "./attention.js";
import { DirAllowlistError, addAllowedDir, removeAllowedDir } from "./dir-allowlist.js";
import { detectRepoUrl } from "./git-remote.js";
import { resolveFlagDirs, withFlagDirs } from "./flag-dirs.js";
import { hostIdentity } from "./host-identity.js";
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
import { fetchCodexLimitsLive, readAgentLimits } from "./codex-limits.js";
import { probeClaudeCli, probeCodexModels, type ClaudeCliCaps } from "./cli-probes.js";
import {
  freshClaudeCredentials,
  hasClaudeCredentials,
  renewClaudeLogin,
} from "./claude-credentials.js";
import { TerminalManager, ensureSpawnHelperExecutable } from "./terminal-manager.js";

/**
 * The `optio local up` daemon: registers this machine as a host, keeps one
 * outbound WebSocket to /ws/local/daemon, and serves the protocol
 * (spawn/input/resize/kill/attach/detach). Reconnects forever with
 * exponential backoff; on each reconnect it re-registers (dirs may have
 * changed) and re-sends hello with the current terminals so the server can
 * reconcile. See docs/optio-local.md.
 */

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
const SHUTDOWN_FLUSH_MS = 200;

interface RememberedAttention {
  state: LocalAttentionState;
  reason: string;
  /** Whether the server has received this state (false while offline). */
  acked: boolean;
}

export async function runDaemon(opts: {
  client: ApiClient;
  /** Optio may add / remove allowlisted directories (`--no-remote-dirs` turns it off). */
  remoteDirs?: boolean;
  /** `--dir`: directories offered for this run only, not written to local.json. */
  dirs?: string[];
  /** `--name`: the machine's name in Optio. */
  name?: string;
}): Promise<void> {
  const { client } = opts;
  const remoteDirs = opts.remoteDirs !== false;
  // The `--dir` directories as last resolved (refreshDirs).
  let flagDirs: LocalHostDir[] = [];
  const allowedDirs = (): LocalHostDir[] => withFlagDirs(loadLocalConfig().dirs, flagDirs);

  const hookSettingsPath = claudeHookSettingsPath();
  writeClaudeHookSettings(hookSettingsPath);
  const shimDir = writeClaudeShim(join(dirname(hookSettingsPath), "bin"));
  const zdotDir = writeZshDotDir(join(dirname(hookSettingsPath), "zsh"));
  ensureSpawnHelperExecutable();

  let ws: WebSocket | null = null;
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
  void refreshClaudeCaps();
  setInterval(() => void refreshClaudeCaps(), CLAUDE_PROBE_INTERVAL_MS).unref();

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
  void refreshAgentModels();
  setInterval(() => void refreshAgentModels(), AGENT_MODELS_INTERVAL_MS).unref();
  let shuttingDown = false;
  let backoff = BACKOFF_INITIAL_MS;

  /** Last attention per terminal, re-emitted after reconnect if unacked. */
  const attentionByTerminal = new Map<string, RememberedAttention>();

  const status = (line: string): void => {
    const ts = new Date().toTimeString().slice(0, 8);
    process.stdout.write(`${dim(`[${ts}]`)} ${line}\n`);
  };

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
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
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
    getHookServerPort: () => hookServer.port,
    getClaudeCaps: () => claudeCaps,
    onStatus: status,
  });

  // Agent session ids already reported, so each terminal sends its id once.
  const reportedSessions = new Map<string, string>();
  const reportSession = (terminalId: string, agentSessionId: string) => {
    if (reportedSessions.get(terminalId) === agentSessionId) return;
    reportedSessions.set(terminalId, agentSessionId);
    send({ type: "session", terminalId, agentSessionId });
  };

  const hookServer = await startHookServer(
    (id) => manager.hookTokenFor(id),
    (terminalId, eventName, payload) => {
      // A hook from a terminal whose process just exited (the final Stop) still
      // carries its session id, usage and transcript, sent ahead of its `exit`;
      // attention is over for it.
      if (manager.isLive(terminalId)) attention.hookEvent(terminalId, eventName);
      // The agent's own session id makes the run resumable (`claude --resume`).
      if (payload.sessionId) reportSession(terminalId, payload.sessionId);
      // Every hook names the transcript; Stop is when a turn's usage is
      // complete, but folding on each event keeps the header fresh mid-turn too.
      if (payload.transcriptPath) {
        const next = usage.update(terminalId, payload.transcriptPath);
        if (next) send({ type: "usage", terminalId, usage: next });
        sendTranscript(terminalId, transcript.update(terminalId, payload.transcriptPath));
      }
    },
  );

  // Codex has no hooks Optio can use without asking the person to trust them;
  // its session is the rollout file its process holds open (codex-sessions.ts).
  const codexSessions = new CodexSessionFinder();
  const followCodex = async () => {
    const found = await codexSessions
      .scan(manager.livePids())
      .catch(() => new Map<string, string>());
    for (const [terminalId, path] of found) {
      if (!manager.has(terminalId)) continue;
      const threadId = codexThreadIdFromPath(path);
      // The thread id makes the session resumable (`codex resume <id>`).
      if (threadId) reportSession(terminalId, threadId);
      if (transcript.pathOf(terminalId) !== path) {
        sendTranscript(terminalId, transcript.update(terminalId, path, "codex"));
      }
      const next = usage.update(terminalId, path, "codex");
      if (next) send({ type: "usage", terminalId, usage: next });
    }
  };

  // Between hooks, keep the conversation view current for live sessions.
  const transcriptTimer = setInterval(() => {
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
  }, TRANSCRIPT_POLL_MS);
  transcriptTimer.unref();

  function handleServerMessage(msg: LocalServerMessage): void {
    switch (msg.type) {
      case "spawn":
        // The session's first turn is this prompt, not something typed into it.
        transcript.setLaunchPrompt(
          msg.terminalId,
          msg.spec.kind === "agent" ? msg.spec.prompt : undefined,
        );
        void manager.spawn(msg);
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
      case "credentials":
        void answerCredentials(msg.requestId);
        return;
      case "transcript-request":
        void answerTranscriptRequest(msg);
        return;
      case "dirs":
        void answerDirsRequest(msg);
        return;
      case "limits-refresh":
        void answerLimitsRefresh(msg.requestId);
        return;
      case "session-lookup":
        void answerSessionLookup(msg);
        return;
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
  ): Promise<void> {
    try {
      const result = await lookupSession({
        sessionId: msg.sessionId,
        agent: msg.agent,
        allowedDirs: allowedDirs().map((d) => d.path),
      });
      // The local transcript path is only for the daemon's tracker.
      sendRaw({
        type: "session-lookup-result",
        requestId: msg.requestId,
        session: result.session,
        error: result.error,
        code: result.code,
      });
      status(
        result.error !== undefined
          ? dim(`session ${msg.sessionId.slice(0, 8)} can't be claimed: ${result.error}`)
          : `found session ${msg.sessionId.slice(0, 8)} to claim in ${result.session.dir}`,
      );
    } catch (err) {
      sendRaw({
        type: "session-lookup-result",
        requestId: msg.requestId,
        error: err instanceof Error ? err.message : String(err),
        code: "not_found",
      });
    }
  }

  /**
   * Optio asked for this machine's agent limits now (the refresh button on
   * Codex's usage pill): ask Codex directly, report them like the periodic
   * read does, and answer with them — or with why Codex couldn't say.
   */
  async function answerLimitsRefresh(requestId: string): Promise<void> {
    try {
      const codex = await fetchCodexLimitsLive();
      const limits: LocalHostAgentLimits = codex ? { codex } : readAgentLimits();
      lastLimitsKey = JSON.stringify(limits);
      send({ type: "agent-limits", limits });
      send({ type: "limits-refresh-result", requestId, limits });
    } catch (err) {
      send({
        type: "limits-refresh-result",
        requestId,
        error: err instanceof Error ? err.message : String(err),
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
  ): Promise<void> {
    const { requestId, op, path } = msg;
    if (!remoteDirs) {
      sendRaw({
        type: "dirs-result",
        requestId,
        error:
          "This machine's daemon runs with --no-remote-dirs — use `optio local add|remove` on it",
      });
      return;
    }
    try {
      const change =
        op === "add"
          ? await addAllowedDir(path, { remote: true })
          : removeAllowedDir(path, { remote: true });
      sendRaw({
        type: "dirs-result",
        requestId,
        dirs: withFlagDirs(change.dirs, flagDirs),
        path: change.path,
      });
      status(
        op === "add"
          ? `${change.alreadyAdded ? "refreshed" : "added"} ${change.path} (asked by Optio)`
          : `removed ${change.path} (asked by Optio)`,
      );
    } catch (err) {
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
  ): Promise<void> {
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
    status(
      error
        ? dim(`no conversation to send for terminal ${msg.terminalId}: ${error}`)
        : `sent the conversation of terminal ${msg.terminalId} (${entries.length} entries)`,
    );
  }

  /** Re-detect git remotes for every allowlisted dir (persisting changes). */
  async function refreshDirs(): Promise<LocalHostDir[]> {
    const config = loadLocalConfig();
    const dirs: LocalHostDir[] = [];
    let changed = false;
    for (const entry of config.dirs) {
      const repoUrl = await detectRepoUrl(entry.path);
      if (repoUrl !== entry.repoUrl) {
        if (repoUrl) entry.repoUrl = repoUrl;
        else delete entry.repoUrl;
        changed = true;
      }
      dirs.push(repoUrl ? { path: entry.path, repoUrl } : { path: entry.path });
    }
    if (changed) saveLocalConfig(config);
    const { paths, missing } = resolveFlagDirs(opts.dirs ?? []);
    for (const path of missing) status(yellow(`--dir ${path}: no such directory here (yet)`));
    const extra: LocalHostDir[] = [];
    for (const path of paths) {
      if (dirs.some((d) => d.path === path)) continue;
      const repoUrl = await detectRepoUrl(path);
      extra.push(repoUrl ? { path, repoUrl } : { path });
    }
    flagDirs = extra;
    return [...dirs, ...extra];
  }

  async function register(dirs: LocalHostDir[]): Promise<LocalHost> {
    const { host } = await client.post<{ host: LocalHost }>("/api/local/hosts/register", {
      // The id this server gave us last time: the machine keeps its host
      // (terminals, automations) when its hostname changes. A remote
      // workspace is told its pre-registered row (OPTIO_LOCAL_HOST_ID).
      ...hostIdentity({
        savedHostId: getHostIdForServer(loadLocalConfig(), client.serverUrl),
        name: opts.name,
      }),
      platform: process.platform,
      arch: process.arch,
      daemonVersion: CLI_VERSION,
      dirs,
    });
    setHostIdForServer(client.serverUrl, host.id);
    return host;
  }

  /**
   * The server asked for this machine's Claude login (to refresh the
   * cluster's token). Only the access token is sent; a machine that isn't
   * logged in answers with the reason.
   */
  async function answerCredentials(requestId: string): Promise<void> {
    const { creds, renewed, error } = await freshClaudeCredentials({
      renew: async () => {
        status("the Claude login here has expired — running `claude` once to renew it");
        return renewClaudeLogin();
      },
    });
    if (!creds || error) {
      send({ type: "credentials-result", requestId, error: error ?? "No Claude Code login" });
      if (error) status(yellow(error));
      return;
    }
    send({
      type: "credentials-result",
      requestId,
      token: creds.accessToken,
      expiresAt: creds.expiresAt,
    });
    status(
      renewed
        ? "renewed the Claude login and sent its OAuth token to refresh the server's"
        : "sent the Claude OAuth token from this machine to refresh the server's",
    );
  }

  /** One connection lifetime; resolves when the socket closes. */
  function connectOnce(
    host: LocalHost,
    dirs: LocalHostDir[],
    claudeCredentials: boolean,
  ): Promise<void> {
    return new Promise((resolve) => {
      const protocols = ["optio-ws-v1"];
      const token = client.getToken();
      if (token) protocols.push(`optio-auth-${token}`);
      const socket = new WebSocket(client.getWsUrl("/ws/local/daemon"), protocols);
      ws = socket;

      socket.on("open", () => {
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
          transcriptBackfill: true,
          subagentBackfill: true,
          manageDirs: remoteDirs,
          modelProviders: true,
          refreshLimits: true,
          claimSessions: true,
          answersQueries: true,
          awsProfiles: listAwsProfiles(),
        };
        socket.send(JSON.stringify(hello));
        // Usage snapshots replace totals on the server, so resending is safe.
        for (const msg of pendingUsage.values()) send(msg);
        subagents.clear(); // Replay child rows after reconnect; their per-agent seqs are stable.
        for (const [terminalId] of transcript.paths()) {
          const current = usage.current(terminalId);
          if (current) send({ type: "usage", terminalId, usage: current });
        }
        status(green(`connected to ${client.serverUrl} as host "${host.name}" (${host.id})`));
        // Attention that changed while offline: bring the server up to date.
        for (const [terminalId, entry] of attentionByTerminal) {
          if (!entry.acked) {
            send({ type: "attention", terminalId, state: entry.state, reason: entry.reason });
          }
        }
        pingTimer = setInterval(() => send({ type: "ping" }), PING_INTERVAL_MS);
        // Agent subscription limits read off this machine (Codex session
        // logs). Once on connect, then every few minutes; the reader only
        // touches file tails so this is cheap.
        sendAgentLimits();
        limitsTimer = setInterval(sendAgentLimits, AGENT_LIMITS_INTERVAL_MS);
        // The server keeps the last catalog per host; a reconnect re-sends it.
        sendAgentModels();
      });

      socket.on("message", (raw) => {
        let msg: LocalServerMessage;
        try {
          msg = JSON.parse(raw.toString()) as LocalServerMessage;
        } catch {
          return;
        }
        try {
          handleServerMessage(msg);
        } catch (err) {
          status(red(`failed to handle ${msg.type}: ${err instanceof Error ? err.message : err}`));
        }
      });

      socket.on("error", (err) => {
        if (!shuttingDown) status(red(`connection error: ${err.message}`));
      });

      socket.on("close", (code, reason) => {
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
          ws = null;
        }
        if (!shuttingDown) {
          const why = reason.toString() || `code ${code}`;
          status(yellow(`disconnected (${why})`));
        }
        resolve();
      });
    });
  }

  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(transcriptTimer);
    status(yellow("shutting down — killing terminals"));
    manager.killAll();
    try {
      ws?.close(1000, "daemon shutting down");
    } catch {
      // ignore
    }
    void hookServer.close();
    setTimeout(() => process.exit(0), SHUTDOWN_FLUSH_MS);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  status(`optio local daemon v${CLI_VERSION} — hook server on 127.0.0.1:${hookServer.port}`);

  while (!shuttingDown) {
    try {
      const dirs = await refreshDirs();
      if (dirs.length === 0) {
        status(
          yellow("no directories in the allowlist — run `optio local add <dir>` (or pass --dir)"),
        );
      }
      const host = await register(dirs);
      // Re-probed per connection: a `claude login` since the last one counts.
      const claudeCredentials = await hasClaudeCredentials().catch(() => false);
      await connectOnce(host, dirs, claudeCredentials);
    } catch (err) {
      if (!shuttingDown) {
        status(red(err instanceof Error ? err.message : String(err)));
      }
    }
    if (shuttingDown) break;
    status(dim(`reconnecting in ${Math.round(backoff / 1000)}s`));
    await sleep(backoff);
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
