import { relayedOrigin } from "../services/turn-origin.js";
import { errorMessage } from "../utils/log-errors.js";
import { agentTerminalEnabled, terminalState } from "../services/agent-terminal.js";
import { getProviderCatalog, providerForAgentType } from "@optio/shared";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { serializeWsInput, type WsConnection, type WsConnectionSocket } from "./ws-connection.js";
import { db } from "../db/client.js";
import {
  interactiveSessions,
  sessionChatTurns,
  sessionChatEvents,
  sessionToolApprovals,
} from "../db/schema.js";
import { getSession, listSessionChatEvents } from "../services/interactive-session-service.js";
import {
  enqueueSessionMessage,
  queuedSessionMessages,
  cancelQueuedSessionMessage,
  broadcastSessionChat,
  latestSessionTurn,
  subscribeSessionChat,
  interruptSessionChat,
} from "../services/session-turn-service.js";
import { approvalFrame, decideSessionApproval } from "../services/session-tool-approval.js";
import { mayPreviewInstance, type PreviewOrigin } from "../services/instance-preview-access.js";
import { getUserRole } from "../services/workspace-service.js";
import { getSettings } from "../services/optio-settings-service.js";
import { isMessageWithinSizeLimit } from "./ws-limits.js";

/** Two presentations of the same saved interactive session. */
export async function attachHarnessChat(
  socket: WsConnectionSocket & { send(data: string): unknown },
  conn: WsConnection,
  sessionId: string,
  mayInput: () => Promise<boolean>,
  panel?: { owner: string | null; workspace: string | null; origin: PreviewOrigin },
  isSessionOwner = false,
) {
  // The conversation belongs to a user, but any number of their sessions,
  // PATs and delegated clients can share it. Authorize each recipient.
  async function previewAccess() {
    if (!panel || !(panel.origin.loginSessionId || panel.origin.localPreview)) return null;
    const { owner, workspace, origin } = panel;
    const role = owner && workspace ? await getUserRole(workspace, owner) : null;
    if (!(await mayPreviewInstance(origin, owner, workspace, role))) return null;
    return (await getSettings(workspace)).enabledTools;
  }
  function cardVisible(frame: Record<string, unknown>, enabled: string[] | null) {
    return enabled !== null && (!enabled.length || enabled.includes(String(frame.previewTool)));
  }
  const send = (frame: Record<string, unknown>) => {
    if (conn.closed || socket.readyState !== 1) return;
    if (frame.type === "action_proposal" && frame.ownerOnly && !isSessionOwner) return;
    if (!panel && frame.type === "subagent") {
      socket.send(
        JSON.stringify({
          type: "chat_event",
          event: {
            taskId: sessionId,
            timestamp: new Date().toISOString(),
            type: "system",
            content: frame.content,
            metadata: { subagent: frame.batch },
          },
        }),
      );
      return;
    }
    if (!panel && relayedOrigin(frame)) {
      socket.send(
        JSON.stringify({
          type: "chat_event",
          event: {
            taskId: sessionId,
            timestamp: new Date().toISOString(),
            type: "info",
            content: frame.content,
            metadata: { frame },
          },
        }),
      );
      return;
    }
    if (!panel && ["text", "error", "tool_use", "tool_result"].includes(String(frame.type))) {
      socket.send(
        JSON.stringify({
          type: "chat_event",
          event: {
            taskId: sessionId,
            timestamp: new Date().toISOString(),
            type: frame.type === "user_message" ? "user_message" : frame.type,
            content: frame.content ?? frame.message,
          },
        }),
      );
    } else socket.send(JSON.stringify(frame));
  };
  const history = await listSessionChatEvents(sessionId, {
    limit: 1000,
    includeInstanceUpdates: !!panel,
  });
  const allowed = history.some(
    (e) => (e.metadata?.frame as Record<string, unknown> | undefined)?.instanceUpdate,
  )
    ? await previewAccess()
    : null;
  if (panel) {
    send({
      type: "history",
      sessionId,
      href: `/work/${sessionId}`,
      frames: history.flatMap((e) => {
        const frame = e.metadata?.frame as Record<string, unknown> | undefined;
        if (frame?.instanceUpdate && !cardVisible(frame, allowed)) return [];
        return frame &&
          ["text", "user_message", "error", "action_result"].includes(String(frame.type))
          ? [frame]
          : [];
      }),
    });
  } else {
    for (const e of history)
      send({
        type: "chat_event",
        catchUp: true,
        event: {
          taskId: sessionId,
          timestamp: e.timestamp,
          type: e.logType,
          content: e.content,
          metadata: e.metadata,
        },
      });
    send({ type: "history_done", count: history.length });
  }
  let terminalUpdate = false;
  conn.onClose(
    subscribeSessionChat(sessionId, (frame) => {
      if (frame.type === "agent_terminal") terminalUpdate = true;
      if (!frame.instanceUpdate) return send(frame);
      void previewAccess()
        .then((enabled) => {
          if (cardVisible(frame, enabled)) send(frame);
        })
        .catch(() => {}); // Fail closed for a card without disrupting ordinary chat.
    }),
  );
  const pending = await db
    .select()
    .from(sessionToolApprovals)
    .where(
      and(eq(sessionToolApprovals.sessionId, sessionId), eq(sessionToolApprovals.state, "pending")),
    );
  for (const row of pending) send(approvalFrame(row));
  const queue = await queuedSessionMessages(sessionId);
  const latest = await latestSessionTurn(sessionId);
  const session = await getSession(sessionId);
  const repoChat = !panel && session?.repoUrl && !session.assistant;
  const lastFrame = history.at(-1)?.metadata?.frame as Record<string, unknown> | undefined;
  const recoverStart =
    !!repoChat && latest?.state === "interrupted" && latest.requestId === session.id;
  send({
    recoverStart,
    savedPrompt: repoChat && !latest && !queue.length ? session.initialPrompt.trim() : undefined,
    provisioning: repoChat && latest?.state === "running" && !session.podId,
    blocked:
      repoChat && latest?.state === "interrupted" && !(recoverStart && !history.length)
        ? lastFrame?.requestId === latest.requestId && lastFrame.blocked === "credentials"
          ? "credentials"
          : "error"
        : undefined,
    type: "status",
    status: pending.length
      ? "waiting_for_approval"
      : latest?.state === "running"
        ? "thinking"
        : "ready",
    sessionId,
    runtime: session?.agentRuntime,
    model: session?.agentRuntime
      ? String(
          session.agentOptions?.[
            getProviderCatalog(providerForAgentType(session.agentRuntime))!.modelField
          ] ?? "",
        )
      : undefined,
  });
  if (
    !panel &&
    session &&
    agentTerminalEnabled(session) &&
    latest?.state === "running" &&
    !latest.finishedAt
  ) {
    const state = await terminalState(latest.id);
    // Never overwrite a live state transition received during this snapshot.
    if (!terminalUpdate) send({ type: "agent_terminal", turnId: latest.id, state });
  }
  send({ type: "queue", messages: queue });
  conn.ready(
    serializeWsInput(socket, async (data) => {
      let requestId: string | undefined;
      await (async () => {
        if (!isMessageWithinSizeLimit(data) || !(await mayInput())) return;
        const session = await getSession(sessionId);
        if (!session || session.state !== "active") throw new Error("Session has ended");
        const msg = JSON.parse(String(data));
        if (typeof msg.requestId === "string") requestId = msg.requestId;
        if (msg.type === "start" && !panel) {
          await enqueueSessionMessage(sessionId, sessionId, session.initialPrompt.trim(), {
            origin: "person",
          });
        } else if (msg.type === "message") {
          if (typeof msg.content !== "string" || !msg.content.trim())
            throw new Error("Empty message");
          const requestId =
            msg.requestId === undefined ? randomUUID() : z.string().uuid().parse(msg.requestId);
          await enqueueSessionMessage(sessionId, requestId, msg.content.trim(), {
            origin: "person",
            previewOrigin: panel && (await previewAccess()) ? panel.origin : undefined,
          });
        } else if (msg.type === "cancel_queued") {
          const requestId = z.string().uuid().parse(msg.requestId);
          if (!(await cancelQueuedSessionMessage(sessionId, requestId)))
            throw new Error("This message has already started or is no longer queued");
        } else if (msg.type === "approve" || msg.type === "deny") {
          if (
            !z.string().uuid().safeParse(msg.actionId).success ||
            !(await decideSessionApproval(
              sessionId,
              msg.actionId,
              msg.type === "approve",
              msg.feedback,
              isSessionOwner,
            ))
          )
            throw new Error("No pending action to decide");
        } else if (msg.type === "interrupt") {
          if (!panel) {
            await interruptSessionChat(sessionId);
            return;
          }
          await db.transaction(async (tx) => {
            await tx
              .select({ id: interactiveSessions.id })
              .from(interactiveSessions)
              .where(eq(interactiveSessions.id, sessionId))
              .for("update");
            const [pending] = await tx
              .select({ id: sessionChatTurns.id })
              .from(sessionChatTurns)
              .where(
                and(
                  eq(sessionChatTurns.sessionId, sessionId),
                  inArray(sessionChatTurns.state, ["queued", "running"]),
                ),
              )
              .limit(1);
            if (pending)
              throw new Error(
                "Wait for queued messages and the current request to finish before clearing the conversation",
              );
            await tx.delete(sessionChatEvents).where(eq(sessionChatEvents.sessionId, sessionId));
            // It still counts as having read the board: its pod and files stay
            // (board-exposure.ts).
          });
          broadcastSessionChat(sessionId, {
            type: "history",
            sessionId,
            href: `/work/${sessionId}`,
            frames: [],
          });
          send({ type: "status", status: "ready" });
        }
      })().catch((err) =>
        send({
          type: "error",
          requestId,
          message: errorMessage(err, "Unable to process message"),
        }),
      );
    }),
  );
}
