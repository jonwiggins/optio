/**
 * What an agent team's members are really doing, and how each kind of work is
 * ended (agent-teams.ts decides when). Nothing here deletes work or history,
 * and nothing throws away code: what wasn't pushed is looked for first, kept
 * where it is, and named in the report.
 */
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { PersistentAgentPodLifecycle, TaskState } from "@optio/shared";
import { db } from "../db/client.js";
import {
  agentPods,
  interactiveSessions,
  localTerminals,
  persistentAgents,
  prReviewRuns,
  workDefinitions,
  workRuns,
  type agentTeamMembers,
} from "../db/schema.js";
import type { TeamEndReason } from "@optio/shared";
import { logger } from "../logger.js";

type Member = typeof agentTeamMembers.$inferSelect;
type Run = typeof workRuns.$inferSelect;

export interface ChildState {
  missing?: boolean;
  /** Its own state in words. */
  state: string;
  /** How it ended, when it has by itself. */
  ended: "done" | "failed" | "stopped" | null;
  /** In the middle of something. */
  busy?: boolean;
  result?: string | null;
  /** A pull request it opened. */
  link?: string | null;
  blockedOn?: string | null;
  /** The hold is one somebody has to act on. */
  needsHelp?: boolean;
}

const OVER = ["completed", "failed", "cancelled"];
const words = (s: string) => (s === "pr_opened" ? "PR open" : s.replace(/_/g, " "));

function runState(r: Run): ChildState {
  const base: ChildState = {
    state: words(r.state),
    ended: null,
    busy: ["provisioning", "running"].includes(r.state),
    result: r.resultSummary,
    link: r.prUrl ? `Pull request: ${r.prUrl}` : null,
  };
  switch (r.state) {
    case "completed":
      return { ...base, ended: "done" };
    case "cancelled":
      return {
        ...base,
        ended: "stopped",
        result: ["It was cancelled.", codeNote(r)].filter(Boolean).join("\n"),
      };
    case "failed":
      // A Job run with attempts left is started again by the reconciler.
      if (
        r.kind === "standalone" &&
        (r.retryCount ?? 0) < (r.maxRetries ?? 0) &&
        !r.recoveryRequired
      )
        return { ...base, state: "retrying" };
      return {
        ...base,
        ended: "failed",
        result: [r.errorMessage ?? r.resultSummary ?? "It failed.", codeNote(r)]
          .filter(Boolean)
          .join("\n"),
      };
    case "pr_opened":
      // A task that follows its PR to the merge is still at work.
      return r.autoResume ? base : { ...base, ended: "done" };
    case "needs_attention":
      return { ...base, blockedOn: r.errorMessage || "It needs attention.", needsHelp: true };
    default: {
      const held = !base.busy && r.errorMessage ? r.errorMessage : null;
      return held ? { ...base, blockedOn: held, needsHelp: false } : base;
    }
  }
}

/** Where a repo task's own work is, once nobody works on it. */
function codeNote(r: Run): string | null {
  if (r.kind !== "repo" || r.worktreeState === "removed") return null;
  if (r.runTarget === "local")
    return `Anything it didn't push is still in ${r.localDir ?? "its folder"} on the machine.`;
  if (!r.lastPodId && !r.podId) return null;
  return `Anything it didn't push is kept in its worktree, /workspace/tasks/${r.id} in the repo's pod (branch optio/task-${r.id}). Retrying the task continues from it.`;
}

/** Reads every member's work in one query per kind. */
export async function childStates(members: Member[]): Promise<Map<string, ChildState>> {
  const ids = (kinds: string[]) =>
    members.filter((m) => kinds.includes(m.childKind)).map((m) => m.childId);
  const rows = async <T extends { id: string }>(
    wanted: string[],
    load: (w: string[]) => Promise<T[]>,
  ) => new Map((wanted.length ? await load(wanted) : []).map((r) => [r.id, r]));
  const [runs, definitions, agents, sessions, terminals, reviews] = await Promise.all([
    rows(
      [
        ...ids(["repo-task", "run"]),
        ...members.flatMap((m) => (m.runId && m.childKind === "standalone" ? [m.runId] : [])),
      ],
      (w) => db.select().from(workRuns).where(inArray(workRuns.id, w)),
    ),
    rows(ids(["standalone", "repo-blueprint", "local-blueprint"]), (w) =>
      db.select().from(workDefinitions).where(inArray(workDefinitions.id, w)),
    ),
    rows(ids(["persistent-agent"]), (w) =>
      db.select().from(persistentAgents).where(inArray(persistentAgents.id, w)),
    ),
    rows(ids(["pod-session"]), (w) =>
      db.select().from(interactiveSessions).where(inArray(interactiveSessions.id, w)),
    ),
    rows(ids(["local-terminal", "run"]), (w) =>
      db.select().from(localTerminals).where(inArray(localTerminals.id, w)),
    ),
    rows(ids(["pr-review"]), (w) =>
      db.select().from(prReviewRuns).where(inArray(prReviewRuns.id, w)),
    ),
  ]);
  const gone: ChildState = { missing: true, state: "not started", ended: null };
  const of = (m: Member): ChildState => {
    switch (m.childKind) {
      case "standalone": {
        if (m.runId) {
          const run = runs.get(m.runId);
          return run ? runState(run) : gone;
        }
        break;
      }
      case "persistent-agent": {
        const a = agents.get(m.childId);
        if (!a) return gone;
        if (a.state === "archived")
          return { state: "archived", ended: "stopped", result: m.result ?? "It was archived." };
        const busy = ["provisioning", "running"].includes(a.state);
        if (a.state === "failed")
          return {
            state: "failed",
            ended: null,
            blockedOn: a.lastFailureReason || "It keeps failing.",
            needsHelp: true,
          };
        if (a.state === "paused")
          return { state: "paused", ended: null, blockedOn: "It is paused." };
        const held =
          !busy && a.lastFailureReason?.match(/^(Usage budget reached|Agent work is paused)/);
        return {
          state: words(a.state),
          ended: null,
          busy,
          ...(held ? { blockedOn: a.lastFailureReason } : {}),
        };
      }
      case "pod-session": {
        const s = sessions.get(m.childId);
        if (!s) return gone;
        return {
          state: s.state === "ended" ? "ended" : "open",
          ended: s.state === "ended" ? "done" : null,
        };
      }
      case "pr-review": {
        const r = reviews.get(m.childId);
        if (!r) return gone;
        const ended = r.state === "completed" ? "done" : r.state === "failed" ? "failed" : null;
        return {
          state: words(r.state),
          ended,
          busy: r.state === "running",
          result: r.errorMessage ?? r.resultSummary,
        };
      }
      case "repo-task":
      case "run":
      case "local-terminal": {
        const run = runs.get(m.childId);
        if (run) return runState(run);
        const t = terminals.get(m.childId);
        if (!t) return gone;
        const failed = t.state === "error" || (t.state === "exited" && !!t.exitCode);
        return {
          state: t.state,
          ended: failed ? "failed" : t.state === "exited" ? "done" : null,
          busy: ["launching", "running"].includes(t.state),
          result: t.errorMessage,
        };
      }
    }
    const d = definitions.get(m.childId);
    if (!d) return gone;
    return { state: d.enabled ? "waiting for its trigger" : "off", ended: null };
  };
  return new Map(members.map((m) => [m.id, of(m)]));
}

// ── Ending ──────────────────────────────────────────────────────────────────

const GIT_CHECK_OK = "optio-git-check-ok";
/** How long a pod with unpushed code is kept after its agent is archived. */
const KEEP_CODE_MS = 24 * 3_600_000;

/**
 * Whether a checkout in a pod has changes or commits that aren't on its
 * remote; "unknown" when the pod can't answer, which is treated the same way.
 */
async function unpushed(
  podId: string | null,
  dir: string,
): Promise<"no" | "yes" | "unknown" | "no-pod"> {
  if (!podId) return "no-pod";
  const { getPod, podHandle } = await import("./agent-pod-pool.js");
  const pod = await getPod(podId);
  if (!pod?.podName) return "no-pod";
  let session: { stdout: AsyncIterable<Buffer | string>; close(): void } | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const { getRuntime } = await import("./container-service.js");
    const script = `cd '${dir}' 2>/dev/null || { echo ${GIT_CHECK_OK}; exit 0; }; git status --porcelain | head -n 5 && git log --branches HEAD --not --remotes --oneline | head -n 5 && echo ${GIT_CHECK_OK}`;
    const read = (async () => {
      session = await getRuntime().exec(podHandle(pod), ["bash", "-c", script], {
        tty: false,
      });
      let out = "";
      for await (const chunk of session.stdout) out += chunk.toString();
      return out.trim();
    })();
    const out = await Promise.race([
      read,
      new Promise<string>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), 15_000);
      }),
    ]);
    if (!out.endsWith(GIT_CHECK_OK)) return "unknown";
    return out === GIT_CHECK_OK ? "no" : "yes";
  } catch (err) {
    logger.debug({ err, podId }, "Couldn't look for unpushed code");
    return "unknown";
  } finally {
    clearTimeout(timer);
    session?.close();
  }
}

export interface Ended {
  finished: boolean;
  note?: string | null;
}

/** Ends a member's work. `finished: false` = asked to stop, not stopped yet. */
export async function endChild(m: Member, reason: TeamEndReason): Promise<Ended> {
  switch (m.childKind) {
    case "persistent-agent":
      return archiveAgent(m);
    case "pod-session":
      return endPodSession(m);
    case "pr-review": {
      if (m.runId)
        await (await import("./pr-review-service.js")).setControlIntent(m.runId, "cancel");
      return { finished: true };
    }
    case "standalone":
      if (m.runId) return endRun(m, m.runId);
      return endDefinition(m, reason);
    case "repo-blueprint":
    case "local-blueprint":
      return endDefinition(m, reason);
    case "repo-task":
    case "run":
    case "local-terminal":
      return endRun(m, m.childId);
  }
}

async function endRun(m: Member, id: string): Promise<Ended> {
  const load = async () => (await db.select().from(workRuns).where(eq(workRuns.id, id)))[0];
  let run = await load();
  if (!run) return m.childKind === "standalone" ? { finished: false } : endTerminal(id);
  if (!OVER.includes(run.state) || runState(run).state === "retrying") {
    try {
      if (run.kind === "standalone") {
        await (await import("./workflow-service.js")).cancelWorkflowRun(id);
        return { finished: true };
      } else {
        const { transitionTask } = await import("./task-service.js");
        await transitionTask(
          id,
          TaskState.CANCELLED,
          "agent_team_stop",
          "Stopped with its agent team",
        );
      }
    } catch (err) {
      // It moved on by itself, or can't be cancelled in this state yet.
      logger.debug({ err, id }, "Team member's run not cancelled");
    }
    run = await load();
    if (!run) return { finished: true };
  }
  if (!OVER.includes(run.state) || runState(run).state === "retrying") return { finished: false };
  return {
    finished: true,
    note: [run.prUrl && `Pull request: ${run.prUrl}`, codeNote(run)].filter(Boolean).join("\n"),
  };
}

async function endTerminal(id: string): Promise<Ended> {
  const { getTerminal, killTerminal } = await import("./local-terminal-service.js");
  const terminal = await getTerminal(id);
  if (!terminal) return { finished: false };
  if (["pending", "launching", "running"].includes(terminal.state)) await killTerminal(terminal);
  return {
    finished: true,
    note: `Its files are as it left them in ${terminal.dir} on the machine.`,
  };
}

/** A definition is switched off, never deleted. Stopping also ends what it is running now. */
async function endDefinition(m: Member, reason: TeamEndReason): Promise<Ended> {
  await db
    .update(workDefinitions)
    .set({ enabled: false, updatedAt: new Date() })
    .where(eq(workDefinitions.id, m.childId));
  const notes = ["It was switched off, not deleted. Switch it on again to keep it."];
  if (reason === "expired") return { finished: true, note: notes[0] };
  const [runs, terminals] = await Promise.all([
    db
      .select({ id: workRuns.id })
      .from(workRuns)
      .where(
        and(
          eq(workRuns.workId, m.childId),
          notInArray(workRuns.state, ["completed", "failed", "cancelled"]),
        ),
      ),
    db
      .select({ id: localTerminals.id })
      .from(localTerminals)
      .where(
        and(
          eq(localTerminals.blueprintId, m.childId),
          inArray(localTerminals.state, ["pending", "launching", "running"]),
        ),
      ),
  ]);
  let finished = true;
  for (const { id } of runs) finished = (await endRun(m, id)).finished && finished;
  for (const { id } of terminals) await endTerminal(id);
  return { finished, note: notes.join("\n") };
}

async function archiveAgent(m: Member): Promise<Ended> {
  const [agent] = await db
    .select()
    .from(persistentAgents)
    .where(eq(persistentAgents.id, m.childId));
  if (!agent) return { finished: true };
  if (agent.state !== "archived") {
    const { setControlIntent } = await import("./persistent-agent-service.js");
    const { enqueueReconcile } = await import("./reconcile-queue.js");
    await setControlIntent(agent.id, "archive", agent.workspaceId);
    await enqueueReconcile(
      { kind: "persistent-agent", id: agent.id },
      { reason: "agent_team_end" },
    );
    return { finished: false };
  }
  if (!agent.repoId) return { finished: true };
  // Its checkout goes away with its pod, so look before the pod is let go.
  const [pod] = await db
    .select()
    .from(agentPods)
    .where(and(eq(agentPods.pool, "persistent-agent"), eq(agentPods.poolKey, agent.id)));
  const found = await unpushed(pod?.id ?? null, "/workspace/repo");
  if (found === "no") return { finished: true };
  if (found === "no-pod")
    return {
      finished: true,
      note: "Its pod was already gone, so only what it pushed can be recovered.",
    };
  const until = new Date(Date.now() + KEEP_CODE_MS);
  // Both: the pod's own time, and the time its last turn gives it when it lets go of the pod.
  await db
    .update(persistentAgents)
    .set({ idlePodTimeoutMs: KEEP_CODE_MS, podLifecycle: PersistentAgentPodLifecycle.STICKY })
    .where(eq(persistentAgents.id, agent.id));
  await db.update(agentPods).set({ keepWarmUntil: until }).where(eq(agentPods.id, pod.id));
  return {
    finished: true,
    note: `${found === "yes" ? "It has code it didn't push" : "Optio couldn't check whether it pushed all its code"}: /workspace/repo in pod ${pod.podName}. The pod is kept until ${until.toISOString()}; copy the code out before then.`,
  };
}

async function endPodSession(m: Member): Promise<Ended> {
  const [session] = await db
    .select()
    .from(interactiveSessions)
    .where(eq(interactiveSessions.id, m.childId));
  if (!session || session.state === "ended") return { finished: true };
  if (session.repoUrl) {
    const dir = session.worktreePath ?? `/workspace/sessions/${session.id}`;
    const found = await unpushed(session.podId, dir);
    if (found === "yes" || found === "unknown") {
      // Ending a session removes its files, so this one is only interrupted.
      await (await import("./session-turn-service.js")).interruptSessionChat(session.id);
      return {
        finished: true,
        note: `Its agent was stopped, but the session stays open because it ${found === "yes" ? "has code that wasn't pushed" : "may have code that wasn't pushed"} in ${dir}. End it yourself once you have the code.`,
      };
    }
  }
  await (await import("./interactive-session-service.js")).endSession(session.id);
  return { finished: true };
}
