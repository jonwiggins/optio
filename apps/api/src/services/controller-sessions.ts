import { errorMessage } from "../utils/log-errors.js";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { interactiveSessions, localTerminals } from "../db/schema.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import { requireReach } from "./agent-team-reach.js";
import { ControllerError, requireManage, tenant } from "./controller-access.js";
import {
  listSessionChatEvents,
  listSessionSubagents,
  sessionSubagentHistory,
} from "./interactive-session-service.js";
import { listSubagents, subagentHistory } from "./local-subagent-service.js";
import { getTranscriptBefore } from "./local-terminal-service.js";
import { boardConfigured, expose, exposure } from "./board-exposure.js";
import { enqueueSessionMessage } from "./session-turn-service.js";
import { sendLocalTerminalInput } from "./local-terminal-input.js";
import { createLegacySessionChat } from "./legacy-session-chat-service.js";
import { logger } from "../logger.js";

/** Session operators get their own conversations, never another owner's (including admins). */
async function resolveSession(p: ControllerPrincipal, id: string) {
  if (!p.run?.sessionId)
    throw new ControllerError(403, "Session tools require an interactive operator");
  const [pod] = await db
    .select()
    .from(interactiveSessions)
    .where(
      and(
        eq(interactiveSessions.id, id),
        tenant(interactiveSessions.workspaceId, p.actor.workspaceId),
        tenant(interactiveSessions.userId, p.actor.userId),
      ),
    );
  if (pod) return { kind: "pod" as const, row: pod };
  const [local] = await db
    .select()
    .from(localTerminals)
    .where(
      and(
        eq(localTerminals.id, id),
        tenant(localTerminals.workspaceId, p.actor.workspaceId),
        tenant(localTerminals.userId, p.actor.userId),
      ),
    );
  if (local) return { kind: "local" as const, row: local };
  throw new ControllerError(404, "Session not found");
}

export async function controllerSubagents(
  p: ControllerPrincipal,
  id: string,
  offset: number,
  limit: number,
) {
  const target = await resolveSession(p, id);
  const agents = target.kind === "local" ? await listSubagents(id) : await listSessionSubagents(id);
  return {
    id,
    total: agents.length,
    agents: agents.slice(offset, offset + limit),
    nextOffset: offset + limit < agents.length ? offset + limit : null,
  };
}

export async function controllerSubagentHistory(
  p: ControllerPrincipal,
  id: string,
  agentId: string,
  after: number,
  limit: number,
) {
  const target = await resolveSession(p, id);
  const read = target.kind === "local" ? subagentHistory : sessionSubagentHistory;
  const rows = await read(id, agentId, after, limit + 1);
  const entries = rows.slice(0, limit).map((e) => ({
    seq: e.seq,
    role: e.role,
    type: e.kind,
    at: e.at,
    toolName: e.toolName,
    isError: e.isError,
    text: e.text.slice(0, 2000),
    truncated: e.text.length > 2000,
  }));
  return { id, agentId, entries, nextAfter: rows.length > limit ? entries.at(-1)?.seq : null };
}

export async function controllerSessionHistory(
  p: ControllerPrincipal,
  id: string,
  limit: number,
  beforeSeq?: number,
) {
  const target = await resolveSession(p, id);
  const cap = Math.max(1, Math.min(limit, 100));
  if (target.kind === "local") {
    const page = await getTranscriptBefore(id, beforeSeq ?? 2147483647, cap);
    return {
      id,
      href: `/work/${id}`,
      hasEarlier: page.hasEarlier,
      nextBeforeSeq: page.hasEarlier ? (page.entries[0]?.seq ?? null) : null,
      entries: page.entries.map((e) => ({
        seq: e.seq,
        role: e.role,
        type: e.kind,
        text: e.text.slice(0, 2000),
        truncated: e.text.length > 2000,
        at: e.at,
      })),
    };
  }
  const entries = await listSessionChatEvents(id, { limit: cap + 1, beforeSeq });
  return {
    id,
    href: `/work/${id}`,
    hasEarlier: entries.length > cap,
    nextBeforeSeq: entries.length > cap ? (entries.slice(-cap)[0]?.seq ?? null) : null,
    // A stranger's board post is shown to the person and never to an agent.
    entries: entries
      .slice(-cap)
      .filter((e) => !(e.metadata?.frame as { shownOnly?: boolean })?.shownOnly)
      .map((e) => ({
        seq: e.seq,
        type: e.logType,
        text: e.content.slice(0, 2000),
        truncated: e.content.length > 2000,
        at: e.timestamp,
      })),
  };
}

/** Use precisely the chat UI's transports: durable harness queue, legacy chat runner, or Local stdin. */
export async function sendControllerSessionMessage(
  p: ControllerPrincipal,
  id: string,
  body: string,
  requestId: string = randomUUID(),
) {
  requireManage(p);
  const target = await resolveSession(p, id);
  await requireReach(p, [id]);
  if (id === p.run?.sessionId) throw new ControllerError(409, "Cannot message your own session");
  if (!body.trim() || body.length > 20000 || /[\x00-\x08\x0b-\x1f\x7f]/.test(body))
    throw new ControllerError(
      400,
      "Message must be plain text (1–20000 characters), without terminal control keys",
    );
  // What this conversation read may be in the message.
  const fromBoard = boardConfigured() && (await exposure([p.run!.sessionId!])) !== "no";
  if (fromBoard) await expose([id]);
  if (target.kind === "local") {
    if (target.row.spec.kind !== "agent")
      throw new ControllerError(409, "This is a terminal, not an agent conversation");
    const failure = await sendLocalTerminalInput(target.row, body + "\r");
    if (failure) throw new ControllerError(409, failure.error);
    return {
      id,
      delivery: "sent",
      href: `/work/${id}`,
      note: "Sent through the session chat input. Inspect history for a reply; do not resend after an uncertain delivery.",
    };
  }
  if (target.row.state !== "active") throw new ControllerError(409, "Session is not active");
  if (target.row.agentRuntime) {
    try {
      await enqueueSessionMessage(id, requestId, body, { origin: "agent", fromBoard });
    } catch (err) {
      if (
        err instanceof Error &&
        /Session is not active|Request ID|queue is full/.test(err.message)
      )
        throw new ControllerError(409, errorMessage(err));
      throw err;
    }
    return { id, requestId, delivery: "queued", href: `/work/${id}` };
  }
  // Older pod sessions have a Claude chat alongside their terminal. Preserve
  // that conversation's native resume id rather than replacing it with a new harness session.
  return new Promise<{ id: string; requestId: string; delivery: string; href: string }>(
    (resolve, reject) => {
      void (async () => {
        const runner = await createLegacySessionChat(target.row, (frame) => {
          if (frame.type === "error") reject(new ControllerError(409, String(frame.message)));
        });
        await runner.runPrompt(body, requestId, () =>
          resolve({
            id,
            requestId,
            delivery: "started",
            href: `/work/${id}`,
          }),
        );
      })().catch((err) => {
        logger.warn(
          { sessionId: id, errorType: err instanceof Error ? err.name : "unknown" },
          "Controller session input failed",
        );
        reject(
          new ControllerError(
            409,
            "Unable to start session chat. Check the session state before retrying.",
          ),
        );
      });
    },
  );
}

/** Lifecycle controls share the same session owner checks as chat input. */
export async function controlControllerSession(
  p: ControllerPrincipal,
  id: string,
  action: "interrupt" | "end" | "cancel_queued" | "resume",
  requestId?: string,
) {
  requireManage(p);
  const target = await resolveSession(p, id);
  await requireReach(p, [id]);
  if (id === p.run?.sessionId) throw new ControllerError(409, "Cannot control your own session");
  if (action === "resume") {
    // The UI's "Resume chat": a fresh interactive terminal that picks the
    // agent's own session back up (`claude --resume`, `codex resume`). Ended
    // pod sessions have no resume in the UI either.
    if (target.kind !== "local")
      throw new ControllerError(
        409,
        "Only Local agent sessions can be resumed. Start new work for an ended pod session.",
      );
    // Only a finished session, as in every UI: resuming a live one would put a
    // second agent process on the same conversation.
    if (target.row.state !== "exited")
      throw new ControllerError(
        409,
        "Only a finished session can be resumed. Message it with send_session_message while it runs.",
      );
    const { resumeTerminal } = await import("./local-terminal-service.js");
    const { startMembers } = await import("./agent-teams.js");
    const [started] = await startMembers(p, [
      {
        kind: "local-terminal",
        name: target.row.title || "Resumed session",
        goal: "Continue the conversation",
        runtime: String((target.row.spec as { agent?: string }).agent ?? "") || null,
        lifetime: "kept",
        again: id,
        create: async () => {
          const made = await resumeTerminal(target.row).catch((err) => {
            throw new ControllerError(409, errorMessage(err, "Unable to resume"));
          });
          return { id: made.terminal.id, result: made };
        },
      },
    ]);
    if (!started.ok) throw started.error;
    const resumed = started.result as Awaited<ReturnType<typeof resumeTerminal>>;
    return {
      id,
      action,
      accepted: true,
      resumedId: resumed.terminal.id,
      reused: resumed.reused,
      state: resumed.terminal.state,
      href: `/work/${resumed.terminal.id}`,
      note: "The resumed conversation is a new session id: send messages and read history there.",
    };
  }
  if (target.kind === "local") {
    if (action === "cancel_queued")
      throw new ControllerError(400, "Local sessions do not have a pod message queue");
    if (action === "end") {
      if (!["running", "launching", "pending"].includes(target.row.state))
        throw new ControllerError(409, "Session is not active");
      const { killTerminal } = await import("./local-terminal-service.js");
      await killTerminal(target.row);
    } else {
      const failure = await sendLocalTerminalInput(target.row, "\x03");
      if (failure) throw new ControllerError(409, failure.error);
    }
  } else {
    if (target.row.state !== "active") throw new ControllerError(409, "Session is not active");
    if (action === "end") {
      const { endSession } = await import("./interactive-session-service.js");
      await endSession(id);
    } else if (action === "interrupt") {
      const { interruptSessionChat } = await import("./session-turn-service.js");
      await interruptSessionChat(id);
    } else {
      if (!requestId) throw new ControllerError(400, "cancel_queued requires requestId");
      const { cancelQueuedSessionMessage } = await import("./session-turn-service.js");
      if (!(await cancelQueuedSessionMessage(id, requestId)))
        throw new ControllerError(409, "Message is no longer queued");
    }
  }
  return { id, action, accepted: true };
}
