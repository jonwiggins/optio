import { canJoinSession, watchSessionAccess } from "../services/session-sharing-service.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getRuntime } from "../services/container-service.js";
import {
  getSession,
  addSessionPr,
  addSessionLinks,
} from "../services/interactive-session-service.js";
import { isAuthDisabled } from "../services/oauth/index.js";
import { POOLED_CHECKOUT_DIR, READY_MARKER_SETUP } from "../utils/pod-env.js";
import { getPod, podHandle } from "../services/agent-pod-pool.js";
import { logger } from "../logger.js";
import { shellQuote, createPodLinkScanner } from "@optio/shared";
import type { ContainerHandle, ExecSession } from "@optio/shared";
import { authenticateWs } from "./ws-auth.js";
import { requireWsRole } from "./ws-authz.js";
import { acceptWs, serializeWsInput } from "./ws-connection.js";
import { isMessageWithinSizeLimit, WS_CLOSE_MESSAGE_TOO_LARGE } from "./ws-limits.js";

const terminalQuery = z.union([
  z.object({ terminal: z.literal("agent"), turnId: z.string().uuid() }),
  z.object({ terminal: z.enum(["1", "2"]).optional(), turnId: z.never().optional() }),
]);

// This client may interact with the CLI, never create a shell or join a
// different turn. -N forbids starting a tmux server and -E keeps the agent's
// environment intact. The supervisor disables bindings before publishing the
// terminal. Repeat that on attach so the client has no tmux command prefix.
function agentAttachCommand(turnId: string) {
  return [
    ["env", "TERM=xterm-256color", "COLORTERM=truecolor"],
    ["tmux", "-L", `optio-agent-${turnId}`, "-N"],
    ["set-option", "-g", "prefix", "None", ";"],
    ["set-option", "-g", "prefix2", "None", ";"],
    ["unbind-key", "-a", ";"],
    ["attach-session", "-E", "-t", "=agent"],
  ].flat();
}

export function buildSessionTerminalSetupScript(input: {
  agentShell: boolean;
  sessionId: string;
  worktreePath: string;
  branch: string;
  shellName: string;
  terminal: boolean;
}): string {
  const { agentShell, sessionId, worktreePath, branch, shellName, terminal } = input;
  return (
    agentShell
      ? [
          "set -e",
          `cd ${shellQuote(POOLED_CHECKOUT_DIR)}`,
          'export TERM=xterm-256color COLORTERM=truecolor LANG="${LANG:-C.UTF-8}"',
          // An end racing the final attach either kills this shell or fences
          // its creation. Never leave a lock descriptor in the tmux server.
          "exec 9>/workspace/.session-shell.lock",
          "flock 9",
          "[ ! -e /workspace/.session-ended ] || exit 1",
          `tmux -L optio has-session -t =${shellQuote(shellName)} 2>/dev/null || tmux -L optio -f /dev/null new-session -d -s ${shellQuote(shellName)} -c "$PWD" 'bash -l' 9>&-`,
          "flock -u 9",
          "exec 9>&-",
          `exec tmux -L optio attach-session -t =${shellQuote(shellName)}`,
        ]
      : [
          "set -e",
          // Wait for repo to be ready
          ...READY_MARKER_SETUP,
          'for i in $(seq 1 60); do [ -f "$OPTIO_READY_MARKER_FILE" ] && break; sleep 1; done',
          '[ -f "$OPTIO_READY_MARKER_FILE" ] || { echo "Repo not ready"; exit 1; }',
          // Acquire repo lock for worktree setup
          "exec 9>/workspace/.repo-lock",
          "flock 9",
          "cd /workspace/repo",
          "git fetch origin 2>/dev/null || true",
          // Create worktree if not exists
          `if [ ! -d "${worktreePath}" ]; then`,
          `  git branch -D "${branch}" 2>/dev/null || true`,
          `  git worktree add "${worktreePath}" -b "${branch}" origin/$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo main) 2>/dev/null || git worktree add "${worktreePath}" -b "${branch}" HEAD`,
          `fi`,
          "flock -u 9",
          "exec 9>&-",
          // Launch interactive shell in worktree. An exec gets no TERM or locale
          // of its own: without them programs drop to no color (or 256) and
          // mangle anything outside ASCII. The viewer is xterm.js.
          `cd "${worktreePath}"`,
          'export TERM=xterm-256color COLORTERM=truecolor LANG="${LANG:-C.UTF-8}"',
          "command -v tmux >/dev/null || { echo 'This agent image needs tmux for recoverable sessions. Update the image.'; exit 1; }",
          `terminalDir=${shellQuote(worktreePath)}`,
          ...(terminal
            ? [
                `currentDir=$(tmux -L optio display-message -p -t ${shellQuote(`session-${sessionId}`)} '#{pane_current_path}' 2>/dev/null || true)`,
                '[ -z "$currentDir" ] || { [ ! -d "$currentDir" ] || terminalDir="$currentDir"; }',
              ]
            : []),
          `exec tmux -L optio -f /dev/null new-session -A -s ${shellQuote(shellName)} -c "$terminalDir" 'bash -l'`,
        ]
  ).join("\n");
}

export async function sessionTerminalWs(app: FastifyInstance) {
  app.get("/ws/sessions/:sessionId/terminal", { websocket: true }, async (socket, req) => {
    // Synchronously, before any await: the client's first resize and any
    // early keystrokes are held until the shell exists (see ws-connection.ts).
    const conn = acceptWs(socket, req);
    if (!conn) return;

    const user = await authenticateWs(socket, req);
    if (!user) return conn.discard();

    const { sessionId } = z.object({ sessionId: z.string() }).parse(req.params);
    const query = terminalQuery.safeParse(req.query ?? {});
    if (!query.success) {
      socket.close(4400, "Invalid terminal pane");
      return conn.discard();
    }
    const { terminal, turnId } = query.data;
    const log = logger.child({ sessionId, terminal });

    const reject = (error: string) => {
      if (conn.closed) return;
      socket.send(JSON.stringify({ error }));
      socket.close();
      conn.discard();
    };

    const session = await getSession(sessionId);
    if (!session) return reject("Session not found");

    if (!(await canJoinSession("pod", session, user))) {
      socket.close(4403, "Not authorized for this session");
      return conn.discard();
    }

    // The terminal writes straight to a shell in the repo pod — viewers are
    // read-only and must not reach it.
    if (!(await requireWsRole(socket, user, "member", session.workspaceId))) {
      return conn.discard();
    }

    if (session.state !== "active") return reject("Session is not active");
    const shellName = `session-${session.id}${terminal ? `-terminal-${terminal}` : ""}`;
    const agentShell = !!session.agentRuntime;
    if (
      session.assistant ||
      (terminal === "agent" && !agentShell) ||
      (agentShell &&
        (!terminal ||
          !session.repoUrl ||
          session.workspaceId !== user.workspaceId ||
          session.userId !== (isAuthDisabled() ? null : user.id)))
    ) {
      socket.close(4403, "Only the owner of a repository session can open its shell");
      return conn.discard();
    }
    if (!agentShell && !session.podId) return reject("Session has no pod assigned");

    if (conn.closed) return;
    const checkAccess = watchSessionAccess("pod", session, user, socket);
    let mayInput = checkAccess;
    const rt = getRuntime();
    let handle: ContainerHandle;
    if (terminal === "agent") {
      // A non-null binding is essential: the ordinary checkout path can
      // provision an unbound session. Never create a pod just to attach.
      const { agentTerminalEnabled } = await import("../services/agent-terminal.js");
      const { sessionRepo, sessionPod } = await import("../services/session-pod.js");
      const { latestSessionTurn, subscribeSessionChat } =
        await import("../services/session-turn-service.js");
      if (!session.podId || !agentTerminalEnabled(session))
        return reject("Agent terminal unavailable");
      const checkTurn = async () => {
        if (!(await checkAccess())) return false;
        const [current, turn] = await Promise.all([
          getSession(sessionId),
          latestSessionTurn(sessionId),
        ]);
        if (
          !current ||
          current.state !== "active" ||
          current.podId !== session.podId ||
          current.userId !== session.userId ||
          current.workspaceId !== session.workspaceId ||
          current.repoUrl !== session.repoUrl ||
          current.agentRuntime !== session.agentRuntime ||
          !agentTerminalEnabled(current) ||
          turn?.id !== turnId ||
          turn.state !== "running" ||
          turn.finishedAt
        )
          return false;
        await sessionRepo(current);
        return !conn.closed;
      };
      mayInput = async () => {
        const valid = await checkTurn().catch(() => false);
        if (!valid && !conn.closed) socket.close(4403, "Agent terminal unavailable");
        return valid && !conn.closed;
      };
      try {
        // The terminal path validates the existing pool, session key,
        // workspace and credential isolation key on every new connection.
        const pod = await sessionPod(session, await sessionRepo(session), "terminal");
        if (!(await mayInput())) return;
        handle = podHandle(pod);
      } catch {
        return reject("Agent terminal unavailable");
      }
      // Close idle viewers even if a turn ended on another API replica or
      // a policy changed. Never move an existing stream to a new turn.
      conn.onClose(
        subscribeSessionChat(sessionId, (frame) => {
          if (frame.type === "agent_terminal" && frame.turnId === turnId && frame.state === "ended")
            socket.close();
        }),
      );
      let timer: NodeJS.Timeout;
      const recheck = () => {
        timer = setTimeout(async () => {
          if (await mayInput()) recheck();
        }, 5000);
        timer.unref();
      };
      recheck();
      conn.onClose(() => clearTimeout(timer));
    } else if (agentShell) {
      const { sessionRepo, sessionPod, prepareSessionShell, SessionRepoPolicyError } =
        await import("../services/session-pod.js");
      try {
        const repo = await sessionRepo(session);
        const pod = await sessionPod(session, repo, "terminal");
        if (conn.closed || !(await mayInput())) return;
        handle = podHandle(pod);
        await prepareSessionShell(session, handle);
        if (conn.closed || !(await mayInput())) return;
        // A policy may have changed while the pod was provisioning.
        await sessionRepo(session);
        const current = await getSession(sessionId);
        if (current?.state !== "active" || current.podId !== pod.id)
          return reject("Session checkout is no longer available");
      } catch (err) {
        if (err instanceof SessionRepoPolicyError) return reject(err.message);
        return reject(
          "Could not prepare the checkout. Check the branch, repository access and agent image.",
        );
      }
    } else {
      const pod = await getPod(session.podId!);
      if (!pod?.podName)
        return reject(
          "Session pod was cleaned up due to inactivity. Please end this session and start a new one.",
        );
      handle = podHandle(pod);
    }
    if (conn.closed) return;

    // Set up worktree and launch shell
    const worktreePath = session.worktreePath ?? "/workspace/repo";
    const branch = session.branch;

    const setupScript = buildSessionTerminalSetupScript({
      agentShell,
      sessionId: session.id,
      worktreePath,
      branch,
      shellName,
      terminal: !!terminal,
    });

    let execSession: ExecSession | null = null;
    const detected = new Set<string>();
    // Raw PTY data can contain credentials. Never derive or persist links
    // from this stream, not even on disconnect.
    const scan = terminal === "agent" ? null : createPodLinkScanner(session.repoUrl);
    const decoder = new TextDecoder();
    let output = "";
    let scanTimer: ReturnType<typeof setTimeout> | undefined;
    let columns = 80;
    const flushLinks = (final = false) => {
      if (!scan) return;
      clearTimeout(scanTimer);
      scanTimer = undefined;
      const links = scan(output, columns, final).filter(
        (link) => !detected.has(`${link.kind}:${link.url}`),
      );
      output = "";
      if (!links.length) return;
      for (const link of links) detected.add(`${link.kind}:${link.url}`);
      addSessionLinks(sessionId, links).catch((err) =>
        log.warn({ err }, "Failed to register session links"),
      );
      for (const link of links.filter((link) => link.kind === "pr" && link.provider === "github")) {
        const prNumber = Number(link.url.split("/").pop());
        addSessionPr(sessionId, link.url, prNumber).catch((err) =>
          log.warn({ err }, "Failed to register session PR"),
        );
      }
    };
    const scanForWorkLinks = (chunk: Buffer) => {
      if (!scan) return;
      output = (output + decoder.decode(chunk, { stream: true })).slice(-65536);
      if (!scanTimer) scanTimer = setTimeout(flushLinks, 150);
    };
    conn.onClose(() => flushLinks(true));

    try {
      const command =
        terminal === "agent" ? agentAttachCommand(turnId) : ["bash", "-c", setupScript];
      execSession = await rt.exec(handle, command, { tty: true });
      // Registered before anything else so a client that left while the
      // shell was starting still gets it closed (right away, in that case).
      conn.onClose(() => {
        log.info("Session terminal disconnected");
        execSession?.close();
      });
      if (conn.closed) return;

      if (terminal === "agent") {
        // Exec attachment can race revocation or completion. Do not expose
        // even the initial redraw until the binding is validated again.
        const close = () => {
          if (!conn.closed) socket.close();
        };
        execSession.stdout.on("error", close);
        execSession.stderr.on("error", close);
        execSession.stdin.on("error", close);
        if (!(await mayInput())) return;
      }
      if (agentShell) socket.send(JSON.stringify({ type: "terminal_ready" }));
      // Pipe exec stdout → WebSocket + scan for PR URLs
      execSession.stdout.on("data", (chunk: Buffer) => {
        if (socket.readyState === 1) {
          socket.send(chunk);
        }
        scanForWorkLinks(chunk);
      });

      execSession.stderr.on("data", (chunk: Buffer) => {
        if (socket.readyState === 1) {
          socket.send(chunk);
        }
        scanForWorkLinks(chunk);
      });

      // Handle exec session end
      execSession.stdout.on("end", () => {
        if (socket.readyState === 1) {
          socket.close();
        }
      });

      // Pipe WebSocket → exec stdin, starting with what arrived during setup.
      conn.ready(
        serializeWsInput(socket, async (data: Buffer | string) => {
          if (!(await mayInput()) || conn.closed) return;
          if (!isMessageWithinSizeLimit(data)) {
            socket.close(WS_CLOSE_MESSAGE_TOO_LARGE, "Message too large");
            return;
          }

          const str = typeof data === "string" ? data : data.toString("utf-8");

          // Check for resize messages
          try {
            const parsed = JSON.parse(str);
            if (parsed.type === "resize" && parsed.cols && parsed.rows) {
              columns = parsed.cols;
              execSession?.resize(parsed.cols, parsed.rows);
              return;
            }
          } catch {
            // Not JSON, treat as terminal input
          }

          execSession?.stdin.write(typeof data === "string" ? data : data);
        }),
      );
    } catch (err) {
      log.error({ err }, "Failed to start terminal exec session");
      reject("Failed to start terminal");
    }
  });
}
