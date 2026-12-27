import { z } from "zod";
import type { interactiveSessions } from "../db/schema.js";
import { getRedisClient } from "./event-bus.js";

type Session = Pick<
  typeof interactiveSessions.$inferSelect,
  "agentRuntime" | "repoUrl" | "assistant" | "state"
> &
  Partial<Pick<typeof interactiveSessions.$inferSelect, "movedFrom">>;

/** Opt in on the API deployment. Never run Ask, a Job or a Task in a user-controlled PTY. */
export function agentTerminalEnabled(session: Session) {
  return (
    process.env.OPTIO_AGENT_TERMINAL === "true" &&
    session.state === "active" &&
    !!session.repoUrl &&
    !session.assistant &&
    // Resumes the CLI's own conversation, which only the chat does so far.
    !session.movedFrom &&
    (session.agentRuntime === "claude-code" || session.agentRuntime === "codex")
  );
}

const states = z.enum(["starting", "working", "needs_input", "stalled", "ended"]);
export type TerminalState = z.infer<typeof states>;

// Reconnecting to a different API replica only needs a presentation hint.
// The session row, active turn and pod binding authorize the actual connection.
const key = (turnId: string) => "optio:agent-terminal:" + turnId;
export async function terminalState(turnId: string): Promise<TerminalState> {
  const value = await getRedisClient()
    .get(key(turnId))
    .catch(() => null);
  return states.safeParse(value).data ?? "starting";
}

export async function rememberTerminalState(turnId: string, state: TerminalState) {
  await getRedisClient()
    .set(key(turnId), state, "EX", 25 * 60)
    .catch(() => {});
}

export async function stopOrphanTerminal(sessionId: string, turnId: string) {
  // The turn row and original pod binding survive a Redis restart.
  const { getSession } = await import("./interactive-session-service.js");
  const session = await getSession(sessionId);
  if (!session?.podId || !session.agentRuntime || !session.repoUrl || session.assistant) return;
  const { podHandle } = await import("./agent-pod-pool.js");
  const { boundSessionPod } = await import("./session-pod.js");
  const pod = await boundSessionPod(session);
  const { getRuntime } = await import("./container-service.js");
  const { runHome } = await import("../utils/harness-config.js");
  await getRuntime().killRun(podHandle(pod), {
    runId: turnId,
    runDir: runHome(turnId).podDir,
    signal: "TERM",
  });
}
