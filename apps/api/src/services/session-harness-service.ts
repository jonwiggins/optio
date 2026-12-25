/** Interactive work runs the same harnesses and MCP environment as other pod work. */
import {
  agentTerminalEnabled,
  rememberTerminalState,
  type TerminalState,
} from "./agent-terminal.js";
import { agentTerminalCommand, terminalReader } from "./agent-terminal-command.js";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { getAdapter } from "@optio/agent-adapters";
import { DEFAULT_MAX_TURNS_CODING, getProviderCatalog, providerForAgentType } from "@optio/shared";
import { STDIN_EOF_SENTINEL } from "@optio/container-runtime";
import { db } from "../db/client.js";
import { interactiveSessions } from "../db/schema.js";
import { createSession, getSession, listSessionChatEvents } from "./interactive-session-service.js";
import { getSettings } from "./optio-settings-service.js";
import { sessionRepo, sessionPod, sessionGitEnv } from "./session-pod.js";
import { acquireSlot, releaseSlot, podHandle } from "./agent-pod-pool.js";
import { getRuntime } from "./container-service.js";
import { pooledAgentEnv } from "./pooled-agent-env.js";
import { buildAgentEnvironment } from "./agent-environment-service.js";
import {
  buildPooledAgentCommand,
  buildInitialClaudeStreamMessage,
} from "./pooled-agent-command.js";
import { buildPooledStartScript } from "../utils/pod-env.js";
import { runHome } from "../utils/harness-config.js";
import { getEventParser } from "./event-parsers.js";
import {
  claimSessionTurn,
  finishSessionTurn,
  broadcastSessionChat,
  watchTurnControl,
  turnShouldStop,
} from "./session-turn-service.js";
import {
  Redactor,
  redactRunSecretsEnabled,
  redactTokenPatternsEnabled,
  runSecretValues,
} from "./log-redaction.js";
import { sessionFrame, expireSessionApprovals } from "./session-tool-approval.js";
import { logger } from "../logger.js";
import { startedByPerson, messageFrame } from "./turn-origin.js";
import { attributeRunCredentials, withRunCredentials } from "./run-credentials.js";
import { assistantInstructions, buildSessionPrompt } from "./session-prompt.js";
import { assistantBoard, boardTurnShown } from "./optio-board.js";

export async function ensureOptioSession(userId: string | null, workspaceId: string | null) {
  const where = and(
    eq(interactiveSessions.assistant, true),
    eq(interactiveSessions.assistantDefault, true),
    eq(interactiveSessions.state, "active"),
    userId ? eq(interactiveSessions.userId, userId) : isNull(interactiveSessions.userId),
    workspaceId
      ? eq(interactiveSessions.workspaceId, workspaceId)
      : isNull(interactiveSessions.workspaceId),
  );
  const [existing] = await db.select().from(interactiveSessions).where(where);
  if (existing) return existing;
  try {
    return await createOptioSession(userId, workspaceId, "Optio Agent", true);
  } catch (err) {
    // Another tab may have created the same private session concurrently.
    const [winner] = await db.select().from(interactiveSessions).where(where);
    if (winner) return winner;
    throw err;
  }
}

export async function createOptioSession(
  userId: string | null,
  workspaceId: string | null,
  title = "New session",
  assistantDefault = false,
) {
  const settings = await getSettings(workspaceId);
  return createSession({
    userId: userId ?? undefined,
    workspaceId,
    title,
    assistant: true,
    assistantDefault,
    agentRuntime: settings.agentRuntime,
    agentOptions: assistantOptions(settings),
    initialPrompt: assistantInstructions(settings.systemPrompt),
    settings: { controllerAccess: "manage" },
  });
}

/** Exact owner matching: even workspace admins cannot enter another person's assistant. */
export async function getOptioSession(
  id: string,
  userId: string | null,
  workspaceId: string | null,
) {
  const session = await getSession(id);
  return session?.assistant &&
    session.state === "active" &&
    session.userId === userId &&
    session.workspaceId === workspaceId
    ? session
    : null;
}

function assistantOptions(settings: Awaited<ReturnType<typeof getSettings>>) {
  const field = getProviderCatalog(providerForAgentType(settings.agentRuntime))?.modelField;
  return {
    ...settings.agentOptions,
    ...(field && settings.model ? { [field]: settings.model } : {}),
  };
}

/**
 * The receipt prevents duplicate prompts across sockets/replicas. No automatic replay.
 * The turn's credentials are recorded for the session (run-credentials.ts).
 */
export function runHarnessSession(...args: Parameters<typeof runHarnessSessionTurn>) {
  return withRunCredentials(() => runHarnessSessionTurn(...args));
}

async function runHarnessSessionTurn(
  sessionId: string,
  prompt: string,
  requestId: string = randomUUID(),
  claimedTurn?: Extract<Awaited<ReturnType<typeof claimSessionTurn>>, { accepted: true }>["turn"],
) {
  const claim = claimedTurn
    ? { accepted: true as const, turn: claimedTurn }
    : await claimSessionTurn(sessionId, requestId, prompt);
  if (!claim.accepted) throw new Error(claim.reason);
  const turnId = claim.turn.id;
  let completed = false;
  // Live harness output and its persisted copy use the same per-turn redactor.
  let redactor: Redactor | undefined;
  const emitOutput = (frame: Record<string, unknown>) =>
    sessionFrame(sessionId, redactor ? redactor.redactJson(frame) : frame);
  let native = false;
  const publishTerminal = async (state: TerminalState) => {
    await rememberTerminalState(turnId, state);
    broadcastSessionChat(sessionId, { type: "agent_terminal", turnId, state });
  };
  let blocked: "error" | "credentials" | undefined;
  let podId: string | undefined;
  let stopWatch: (() => void) | undefined;
  let stopRun: (() => Promise<void>) | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    let session = await getSession(sessionId);
    if (!session || session.state !== "active" || !session.agentRuntime)
      throw new Error("Session is not active");
    if (session.workspaceId && session.userId) {
      const { getUserRole } = await import("./workspace-service.js");
      const role = await getUserRole(session.workspaceId, session.userId);
      if (role !== "member" && role !== "admin")
        throw new Error("The session owner no longer has permission to run work in this workspace");
    }
    const { origin } = claim.turn;
    if (session.assistant && session.title === "New session" && startedByPerson(origin)) {
      await db
        .update(interactiveSessions)
        .set({ title: prompt.replace(/\s+/g, " ").slice(0, 60) })
        .where(
          and(eq(interactiveSessions.id, sessionId), eq(interactiveSessions.title, "New session")),
        );
    }
    const settings = await getSettings(session.workspaceId);
    if (session.assistant) {
      const [updated] = await db
        .update(interactiveSessions)
        .set({
          agentRuntime: settings.agentRuntime,
          agentOptions: assistantOptions(settings),
          initialPrompt: assistantInstructions(settings.systemPrompt),
        })
        .where(eq(interactiveSessions.id, sessionId))
        .returning();
      session = { ...session, ...updated };
    }
    const { usageBudgetHold } = await import("./usage-budget-service.js");
    const hold = await usageBudgetHold({
      workspaceId: session.workspaceId,
      ownerUserId: session.userId,
      workId: sessionId,
    });
    if (hold) throw new Error(hold);
    const runtime = session.agentRuntime!;
    const history = await listSessionChatEvents(sessionId, { limit: 1000 });
    const board = session.assistant
      ? await assistantBoard({ workspaceId: session.workspaceId, userId: session.userId })
      : undefined;
    const fullPrompt = buildSessionPrompt(session, history, prompt, origin, board);
    await sessionFrame(sessionId, messageFrame(origin, prompt, { requestId }));
    if (origin === "board") await boardTurnShown(requestId);
    broadcastSessionChat(sessionId, {
      type: "status",
      status: "thinking",
      provisioning: !!session.repoUrl,
      runtime,
      model: String(
        session.agentOptions?.[getProviderCatalog(providerForAgentType(runtime))!.modelField] ?? "",
      ),
    });
    native = agentTerminalEnabled(session);
    if (native) await publishTerminal("starting");
    const repo = await sessionRepo(session);
    attributeRunCredentials({
      kind: "session",
      id: sessionId,
      workspaceId: session.workspaceId,
      userId: session.userId,
      repoUrl: session.repoUrl || null,
    });
    const env = await pooledAgentEnv(
      { agentRuntime: runtime, agentOptions: session.agentOptions },
      fullPrompt,
      session.workspaceId,
      session.userId,
      session.assistant ? undefined : { sessionId },
    );
    if (runtime === "gemini") env.OPTIO_GEMINI_APPROVAL_MODE ||= "yolo";
    Object.assign(
      env,
      await buildAgentEnvironment(
        {
          repoUrl: session.repoUrl || null,
          agentType: runtime,
          workspaceId: session.workspaceId,
          ownerUserId: session.userId,
          settings: session.settings,
          runId: turnId,
          controllerRunKind: "session-turn",
          controllerOnly: session.assistant,
          optioBoard: !!board,
        },
        logger,
      ),
    );
    // The assistant's step limit (5–50) is meant for chat. A repo session does
    // coding work and gets the same limit as a coding task.
    const maxTurns = session.assistant
      ? settings.maxTurns
      : (repo?.maxTurnsCoding ?? DEFAULT_MAX_TURNS_CODING);
    const command = native
      ? agentTerminalCommand(runtime, env, turnId, maxTurns)
      : buildPooledAgentCommand(runtime, env, { maxTurns, label: "interactive session" });
    const runDir = runHome(turnId).podDir;
    const initialStdin =
      (!native && runtime === "claude-code" ? buildInitialClaudeStreamMessage(fullPrompt) : "") +
      STDIN_EOF_SENTINEL +
      "\n";
    // Every user-controlled harness runs outside the API process. Native shell
    // and filesystem tools can bypass a prompt/MCP allowlist and otherwise read
    // the API's service-account token, environment and other users' run files.
    // Legacy OPTIO_ASSISTANT_PLACEMENT=api-pod must not restore that boundary.
    const pod = await sessionPod(session, repo, "turn");
    await acquireSlot(pod.id);
    podId = pod.id;
    if (session.repoUrl) await sessionGitEnv(session, env);
    if (redactRunSecretsEnabled() || redactTokenPatternsEnabled()) {
      redactor = new Redactor(
        redactRunSecretsEnabled() ? runSecretValues(env) : new Map(),
        redactTokenPatternsEnabled(),
      );
    }
    const rt = getRuntime();
    const handle = podHandle(pod);
    const script = buildPooledStartScript({
      env,
      runId: turnId,
      workDir: session.worktreePath!,
      agentCommand: command,
      checkout: session.repoUrl ? "session" : false,
    });
    // Recheck after provisioning, including a policy change during setup.
    if (session.repoUrl) await sessionRepo(session);
    if (native && (await turnShouldStop(turnId)))
      throw new Error("Session turn cancelled before startup.");
    const started = await rt.startRun(handle, { runId: turnId, runDir, script, initialStdin });
    stopRun = async () => {
      await rt.killRun(handle, { runId: turnId, runDir, pid: started.pid, signal: "TERM" });
    };
    stopWatch = watchTurnControl(sessionId, turnId, () => {
      void stopRun?.().catch(() => {});
    });
    timer = setTimeout(() => {
      void stopRun?.().catch(() => {});
    }, 20 * 60_000);
    timer.unref();
    const attached = await rt.attachRun(handle, { runId: turnId, runDir, fromByte: 0 });
    if (session.repoUrl)
      broadcastSessionChat(sessionId, { type: "status", status: "thinking", provisioning: false });
    const terminal = native
      ? terminalReader(publishTerminal, (event) => emitOutput(event))
      : undefined;
    const parse = getEventParser(runtime);
    const usage = getAdapter(runtime).createResultParser();
    let buffer = "";
    const line = async (value: string) => {
      if (terminal) return terminal.line(value);
      if (!value.startsWith('{"type":"optio.subagent",')) usage.push(value);
      for (const entry of parse(value, sessionId).entries) {
        if (entry.metadata?.subagent) {
          await emitOutput({
            type: "subagent",
            content: entry.content,
            batch: entry.metadata.subagent,
          });
          continue;
        }
        if (session.repoUrl && (entry.type === "tool_use" || entry.type === "tool_result")) {
          // Commands and output can include arbitrary credentials. Emit only
          // activity, before sessionFrame persists and broadcasts the frame.
          await emitOutput({
            type: entry.type,
            content: entry.type === "tool_use" ? "Running a tool" : "Tool returned a result",
          });
        }
        if (entry.type === "text" && entry.content && !entry.content.startsWith("[optio]"))
          await emitOutput({ type: "text", content: entry.content + "\n" });
        if (entry.type === "error") await emitOutput({ type: "error", message: entry.content });
      }
    };
    try {
      const decoder = new TextDecoder();
      for await (const chunk of attached.output) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        if (terminal && buffer.length > 1024 * 1024)
          throw new Error("Agent terminal event too large.");
        for (const value of lines) await line(value);
      }
      buffer += decoder.decode();
      if (buffer) await line(buffer);
      const exit = await attached.exit;
      const result = (terminal ?? usage).finish(exit.kind === "exited" ? exit.code : 1);
      const { recordSessionUsage } = await import("../ws/session-chat.js");
      await recordSessionUsage(turnId, sessionId, result);
      completed =
        exit.kind === "exited" &&
        exit.code === 0 &&
        result.success &&
        (!native || !(await turnShouldStop(turnId)));
      if (!completed)
        throw new Error(
          result.error ||
            `The ${runtime} session stopped. Check its credentials in Settings and its session history before retrying.`,
        );
    } finally {
      attached.close();
    }
  } catch (err) {
    await stopRun?.().catch(() => {});
    logger.error({ err, sessionId, turnId }, "Session harness failed");
    const message = err instanceof Error ? err.message : "Session failed";
    blocked =
      /Secret not found|no .* secret found|auth failed|credential .*removed|missing (?:api key|credential)/i.test(
        message,
      )
        ? "credentials"
        : "error";
    await emitOutput({
      type: "error",
      requestId,
      blocked,
      message,
    });
  } finally {
    clearTimeout(timer);
    stopWatch?.();
    await expireSessionApprovals(turnId);
    if (podId) await releaseSlot(podId).catch(() => {});
    if (native) await publishTerminal("ended");
    await finishSessionTurn(turnId, completed);
    broadcastSessionChat(sessionId, {
      type: "status",
      status: "ready",
      blocked,
      recoverStart: !completed && sessionId === requestId,
    });
  }
}
