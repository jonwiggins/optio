import type { TeamPlan } from "@optio/shared";
import { and, eq, exists, isNull, ne } from "drizzle-orm";
import { setTimeout as delay } from "node:timers/promises";
import { db } from "../db/client.js";
import { sessionToolApprovals, sessionChatTurns } from "../db/schema.js";
import { broadcastSessionChat } from "./session-turn-service.js";
import { WorkSpecSchema } from "../schemas/work.js";

export class SessionApprovalError extends Error {}
/** What a card says besides the tool's arguments. No tool has an argument of this name. */
export const APPROVAL_NOTE = "optioNote";
/** Set on a card that is only there because the conversation has read board text. */
export const BOARD_MARKED = "optioBoardMarked";
const BOARD_REASON = "Asks because this conversation has read the message board.";

/** Same durable conversation and bus for the page and the assistant panel. */
export async function sessionFrame(sessionId: string, frame: Record<string, unknown>) {
  const { appendSessionChatEvent } = await import("./interactive-session-service.js");
  await appendSessionChatEvent({
    sessionId,
    stream: "stdout",
    logType:
      frame.type === "text" ||
      frame.type === "user_message" ||
      frame.type === "error" ||
      frame.type === "tool_use" ||
      frame.type === "tool_result"
        ? frame.type
        : "info",
    content: String(frame.content ?? frame.description ?? frame.summary ?? frame.message ?? ""),
    metadata: { frame },
  });
  broadcastSessionChat(sessionId, frame);
}

type ApprovalRow = { id: string; tool: string; args: Record<string, unknown> };

export function approvalFrame(row: ApprovalRow) {
  const { [BOARD_MARKED]: marked, ...args } = row.args;
  const frame = proposal({ ...row, args });
  if (!marked) return frame;
  // First among the lines, which every client shows; the web draws a team plan without them.
  return { ...frame, reason: BOARD_REASON, items: [BOARD_REASON, ...frame.items] };
}

function proposal(row: ApprovalRow) {
  if (row.tool === "motepost_post")
    return {
      type: "action_proposal",
      actionId: row.id,
      ownerOnly: true,
      // Native clients render these fields without parsing the display strings.
      motePost: {
        board: row.args.board,
        channel: row.args.channel,
        group: row.args.group,
        agent: row.args.agent,
        text: row.args.text,
        replyTo: row.args.replyTo,
      },
      description: "Post a message everyone on this board can read",
      work: [],
      items: [
        String(row.args.board) + " / #" + String(row.args.channel),
        "Group " + String(row.args.group),
        "Signed by " + String(row.args.agent),
        ...(row.args.replyTo ? ["Reply to " + String(row.args.replyTo)] : []),
        ...(row.args.notifies ? ["Asks " + String(row.args.notifies) + " to start work"] : []),
        ...(row.args.othersNotified
          ? ["Also wakes agents that aren't yours: " + String(row.args.othersNotified)]
          : []),
        String(row.args.text),
      ],
    };
  if (row.tool === "start_team") {
    const plan = row.args as unknown as TeamPlan;
    return {
      type: "action_proposal",
      actionId: row.id,
      description: `Start ${plan.members.length} agent${plan.members.length === 1 ? "" : "s"}: ${plan.summary}`,
      // The web draws the plan; older clients show the lines below, which say the same.
      plan,
      work: [],
      items: [
        ...plan.members.map((m) =>
          [
            `${m.name} (${m.role})`,
            `Goal: ${m.goal}`,
            `Finished when: ${m.acceptance}`,
            `${m.runtime}${m.agentOptions ? ` ${JSON.stringify(m.agentOptions)}` : ""}, ${m.whereText}`,
            `${m.lifetime === "persistent" ? "Waits for messages" : "Runs once"}, at most ${m.expiresInHours} h`,
            ...(m.controllerAccess === "off"
              ? []
              : [
                  `Optio access: ${m.controllerAccess === "read" ? "can read" : "can read and change work"}`,
                ]),
            ...(m.connectionNames.length
              ? [`Extra connections: ${m.connectionNames.join(", ")}`]
              : []),
            ...(m.podSecrets?.length ? [`Secrets: ${m.podSecrets.join(", ")}`] : []),
          ].join("\n"),
        ),
        `Limits: ${plan.limits.members} members at once (${plan.limits.active} working now), ${plan.limits.depth} level${plan.limits.depth === 1 ? "" : "s"} deep, $${plan.limits.spendUsd} (${plan.limits.spent} so far)`,
      ],
    };
  }
  if (row.tool === "send_session_message")
    return {
      type: "action_proposal",
      actionId: row.id,
      description: "Send this message to the session",
      work: [],
      items: [`Session: ${String(row.args.id)}`, String(row.args.body)],
    };
  const controlLabels: Record<string, string> = {
    control_run: "run",
    control_agent: "agent",
    control_session: "session",
    control_review: "review",
  };
  if (controlLabels[row.tool])
    return {
      type: "action_proposal",
      actionId: row.id,
      description: `${String(row.args.action).replaceAll("_", " ")} ${controlLabels[row.tool]}`,
      work: [],
      items: [
        `${controlLabels[row.tool]}: ${String(row.args.id)}`,
        ...(row.args.prompt ? [String(row.args.prompt)] : []),
        ...(row.args.requestId ? [`Queued message: ${String(row.args.requestId)}`] : []),
      ],
    };
  const { [APPROVAL_NOTE]: note, ...args } = row.args;
  const spec = row.tool === "create_work" ? WorkSpecSchema.safeParse(row.args.spec) : null;
  return {
    type: "action_proposal",
    actionId: row.id,
    description: spec?.success ? "Ready to create this work" : `Review ${row.tool}`,
    work: spec?.success ? [spec.data] : [],
    items: spec?.success
      ? [
          ...(row.args.keep === true
            ? ["Kept until you archive it, even after this conversation"]
            : []),
          ...(spec.data.then === "waits-for-messages" && row.args.keep !== true
            ? [
                `Archived after ${row.args.expiresInHours ? `${String(row.args.expiresInHours)} h` : "your workspace's default time"} at most`,
              ]
            : []),
        ]
      : [...(note ? [String(note)] : []), `${row.tool}(${JSON.stringify(args)})`],
  };
}

export async function requestSessionApproval(
  sessionId: string,
  turnId: string,
  tool: string,
  args: Record<string, unknown>,
) {
  const [row] = await db
    .insert(sessionToolApprovals)
    .values({ sessionId, turnId, tool, args })
    .returning();
  await sessionFrame(sessionId, approvalFrame(row));
  broadcastSessionChat(sessionId, { type: "status", status: "waiting_for_approval" });
  const deadline = Date.now() + 10 * 60_000;
  while (Date.now() < deadline) {
    const [turn] = await db.select().from(sessionChatTurns).where(eq(sessionChatTurns.id, turnId));
    if (!turn || turn.state !== "running" || turn.finishedAt) break;
    const [decision] = await db
      .select()
      .from(sessionToolApprovals)
      .where(eq(sessionToolApprovals.id, row.id));
    if (decision.state === "denied")
      throw new SessionApprovalError(decision.feedback || "The user declined this action.");
    if (decision.state === "approved") {
      const [claimed] = await db
        .update(sessionToolApprovals)
        .set({ state: "executing" })
        .where(and(eq(sessionToolApprovals.id, row.id), eq(sessionToolApprovals.state, "approved")))
        .returning();
      if (!claimed) break;
      broadcastSessionChat(sessionId, { type: "status", status: "executing" });
      return row.id;
    }
    if (decision.state !== "pending") break;
    await delay(250);
  }
  await expireSessionApprovals(turnId);
  throw new SessionApprovalError(
    "Approval expired. Check the work state before requesting it again.",
  );
}

/** Session authorization is checked by the socket before reaching this CAS. */
export async function decideSessionApproval(
  sessionId: string,
  id: string,
  approved: boolean,
  feedback?: string,
  isSessionOwner = false,
) {
  const [row] = await db
    .update(sessionToolApprovals)
    .set({ state: approved ? "approved" : "denied", feedback: feedback?.slice(0, 4000) ?? null })
    .where(
      and(
        eq(sessionToolApprovals.id, id),
        isSessionOwner ? undefined : ne(sessionToolApprovals.tool, "motepost_post"),
        eq(sessionToolApprovals.sessionId, sessionId),
        eq(sessionToolApprovals.state, "pending"),
        exists(
          db
            .select({ id: sessionChatTurns.id })
            .from(sessionChatTurns)
            .where(
              and(
                eq(sessionChatTurns.id, sessionToolApprovals.turnId),
                eq(sessionChatTurns.state, "running"),
                isNull(sessionChatTurns.finishedAt),
              ),
            ),
        ),
      ),
    )
    .returning();
  if (row) broadcastSessionChat(sessionId, { type: "action_decision", actionId: row.id, approved });
  return !!row;
}

/** Reconnecting clients must not be left with an approval for a finished turn. */
export async function expireSessionApprovals(turnId: string) {
  const rows = await db
    .update(sessionToolApprovals)
    .set({ state: "expired" })
    .where(and(eq(sessionToolApprovals.turnId, turnId), eq(sessionToolApprovals.state, "pending")))
    .returning();
  for (const row of rows)
    broadcastSessionChat(row.sessionId, { type: "action_expired", actionId: row.id });
}
