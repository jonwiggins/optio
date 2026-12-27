/**
 * What an agent team's members are really doing, and how each kind of work is
 * ended (agent-teams.ts decides when). Nothing here deletes work or history,
 * and nothing throws away code: what wasn't pushed is looked for first, kept
 * where it is, and named in the report.
 */
import { and, desc, eq, inArray, notInArray } from "drizzle-orm";
import {
  PersistentAgentPodLifecycle,
  TaskState,
  isCodexSignInError,
  isDuplicateMcpNameError,
  type TeamChildKind,
} from "@optio/shared";
import { db } from "../db/client.js";
import {
  agentPods,
  interactiveSessions,
  localTerminalTranscripts,
  localTerminals,
  persistentAgents,
  prReviewRuns,
  prReviews,
  repos,
  workDefinitions,
  workflowTriggers,
  workRuns,
  type agentTeamMembers,
} from "../db/schema.js";
import { logger } from "../logger.js";
import { provisioningWaitReason } from "./provisioning-retry.js";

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
  /** A task that goes on working on its pull request until it is merged. */
  followsPr?: boolean;
  /** The hold is one somebody has to act on. */
  needsHelp?: boolean;
  /** Runs on a person's machine, where it has none of Optio's tools. */
  machine?: boolean;
}

const OVER: Run["state"][] = ["completed", "failed", "cancelled"];
const LIVE = ["pending", "launching", "running"] as const;
const words = (s: string) => (s === "pr_opened" ? "PR open" : s.replace(/_/g, " "));

/** What a run's row alone doesn't say. */
interface RunContext {
  /** Whether it follows its pull request: its own setting, else its repo's. */
  followsPr: boolean;
  /** Its terminal on a machine is still there. */
  terminalLive: boolean;
}

/** The reconciler's rule (reconcile-snapshot.ts), read for many runs at once. */
async function runContexts(runs: Run[]): Promise<Map<string, RunContext>> {
  const undecided = runs.filter((r) => r.kind === "repo" && r.autoResume === null && r.repoUrl);
  const terminalIds = runs.flatMap((r) => r.localTerminalId ?? []);
  const [found, live] = await Promise.all([
    undecided.length
      ? db
          .select({
            repoUrl: repos.repoUrl,
            workspaceId: repos.workspaceId,
            autoResume: repos.autoResume,
          })
          .from(repos)
          .where(
            inArray(
              repos.repoUrl,
              undecided.map((r) => r.repoUrl!),
            ),
          )
      : [],
    terminalIds.length
      ? db
          .select({ id: localTerminals.id })
          .from(localTerminals)
          .where(and(inArray(localTerminals.id, terminalIds), inArray(localTerminals.state, LIVE)))
      : [],
  ]);
  const liveIds = new Set(live.map((t) => t.id));
  return new Map(
    runs.map((r) => {
      const of = found.filter((x) => x.repoUrl === r.repoUrl);
      const repo = r.workspaceId ? of.find((x) => x.workspaceId === r.workspaceId) : of[0];
      return [
        r.id,
        {
          followsPr: r.autoResume ?? repo?.autoResume ?? false,
          terminalLive: !!r.localTerminalId && liveIds.has(r.localTerminalId),
        },
      ];
    }),
  );
}
const stateOf = async (r: Run) => runState(r, (await runContexts([r])).get(r.id)!);

/** How a run ended, or null while it hasn't: a retry is coming, or it follows its pull request. */
export async function runEnded(id: string): Promise<ChildState["ended"]> {
  const [run] = await db.select().from(workRuns).where(eq(workRuns.id, id));
  return run ? (await stateOf(run)).ended : "failed";
}

function runState(r: Run, ctx: RunContext): ChildState {
  const state = rowState(r, ctx.followsPr);
  // Its agent goes on in the terminal, whatever the row says.
  return ctx.terminalLive && state.ended
    ? { ...state, state: `${state.state}, terminal open`, ended: null, busy: true }
    : state;
}

function rowState(r: Run, followsPr: boolean): ChildState {
  const base: ChildState = {
    state: words(r.state),
    ended: null,
    busy: ["provisioning", "running"].includes(r.state),
    result: r.resultSummary,
    link: r.prUrl ? `Pull request: ${r.prUrl}` : null,
    machine: r.runTarget === "local",
    followsPr: r.kind === "repo" && followsPr,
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
        !r.recoveryRequired &&
        // It leaves these to a person (decideFailed).
        !isDuplicateMcpNameError(r.errorMessage) &&
        !isCodexSignInError(r.errorMessage)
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
      return followsPr ? base : { ...base, ended: "done" };
    case "needs_attention":
      return { ...base, blockedOn: r.errorMessage || "It needs attention.", needsHelp: true };
    default: {
      const held = !base.busy && r.errorMessage ? r.errorMessage : null;
      if (held) return { ...base, blockedOn: held, needsHelp: false };
      // Tried again by itself, so its team sees why but isn't told each time.
      const waiting = provisioningWaitReason(r);
      return waiting ? { ...base, state: `${base.state}. ${waiting}` } : base;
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
  const [runs, definitions, agents, sessions, terminals, reviews, schedules] = await Promise.all([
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
    rows(ids(["pr-review"]), (w) =>
      db.select({ id: prReviews.id }).from(prReviews).where(inArray(prReviews.id, w)),
    ),
  ]);
  const contexts = await runContexts([...runs.values()]);
  const said = await lastWords([...runs.values()], [...terminals.values()]);
  const ofRun = (run: Run): ChildState => {
    const s = runState(run, contexts.get(run.id)!);
    const words = said.get(run.localTerminalId ?? "");
    return s.ended === "done" && words && !s.result ? { ...s, result: words } : s;
  };
  const gone: ChildState = { missing: true, state: "not started", ended: null };
  const of = (m: Member): ChildState => {
    switch (m.childKind) {
      case "standalone": {
        if (m.runId) {
          const run = runs.get(m.runId);
          return run ? ofRun(run) : gone;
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
          !busy &&
          a.lastFailureReason?.match(/^(Usage budget reached|Agent work is paused|Agent team:)/);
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
        if (schedules.has(m.childId)) return { state: "waiting for its trigger", ended: null };
        const r = reviews.get(m.childId);
        if (!r) return gone;
        const ended =
          ({ completed: "done", failed: "failed", cancelled: "stopped" } as const)[
            r.state as "completed" | "failed" | "cancelled"
          ] ?? null;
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
        if (run) return ofRun(run);
        const t = terminals.get(m.childId);
        if (!t) return gone;
        const failed = t.state === "error" || (t.state === "exited" && !!t.exitCode);
        return {
          state: t.state,
          ended: failed ? "failed" : t.state === "exited" ? "done" : null,
          busy: ["launching", "running"].includes(t.state),
          result: t.errorMessage ?? said.get(t.id),
          machine: true,
        };
      }
    }
    const d = definitions.get(m.childId);
    if (!d) return gone;
    return { state: d.enabled ? "waiting for its trigger" : "off", ended: null };
  };
  return new Map(members.map((m) => [m.id, of(m)]));
}

/**
 * The last thing an agent on a machine said, for runs that are over: it can't
 * report, so this is what its coordinator hears.
 */
async function lastWords(
  runs: Run[],
  terminals: (typeof localTerminals.$inferSelect)[],
): Promise<Map<string, string>> {
  const ids = [
    ...runs.flatMap((r) => (r.localTerminalId && !r.resultSummary ? r.localTerminalId : [])),
    ...terminals.filter((t) => t.state === "exited").map((t) => t.id),
  ];
  if (!ids.length) return new Map();
  const rows = await db
    .selectDistinctOn([localTerminalTranscripts.terminalId])
    .from(localTerminalTranscripts)
    .where(
      and(
        inArray(localTerminalTranscripts.terminalId, ids),
        eq(localTerminalTranscripts.role, "assistant"),
        eq(localTerminalTranscripts.kind, "text"),
      ),
    )
    .orderBy(localTerminalTranscripts.terminalId, desc(localTerminalTranscripts.seq));
  return new Map(rows.map((r) => [r.terminalId, r.text]));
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
export async function endChild(m: Member): Promise<Ended> {
  switch (m.childKind) {
    case "persistent-agent":
      return archiveAgent(m);
    case "pod-session":
      return endPodSession(m);
    case "pr-review": {
      // Its record is the schedule of a review an agent made.
      if (!m.runId) {
        await switchOff(m.childKind, m.childId);
        return { finished: true, note: "What an agent had it review by itself is off." };
      }
      await (await import("./pr-review-service.js")).setControlIntent(m.runId, "cancel");
      return { finished: true };
    }
    case "standalone":
      if (m.runId) return endRun(m, m.runId);
      return endDefinition(m);
    case "repo-blueprint":
    case "local-blueprint":
      return endDefinition(m);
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
  // Its pull request is open and it is waiting for it: that stays, for a person
  // to go on with. Only nobody works on it by itself any more.
  if (
    (m.takenOn || m.endReason === "expired") &&
    run.kind === "repo" &&
    run.state === "pr_opened" &&
    !(await isLive(run))
  ) {
    if (m.takenOn)
      return {
        finished: true,
        note: `Pull request: ${run.prUrl}\nIt stays open, and is the person's again as they had it.`,
      };
    await db.update(workRuns).set({ autoResume: false }).where(eq(workRuns.id, id));
    return {
      finished: true,
      note: `Pull request: ${run.prUrl}\nIt stays open. Its agent won't work on it again unless you resume the task.`,
    };
  }
  let cancelled = false;
  const over = async (r: Run) =>
    OVER.includes(r.state) &&
    (cancelled || rowState(r, false).state !== "retrying") &&
    !(await isLive(r));
  if (!(await over(run))) {
    try {
      if (run.kind === "standalone") {
        await (await import("./workflow-service.js")).cancelWorkflowRun(id);
        cancelled = true;
      } else {
        const { transitionTask } = await import("./task-service.js");
        // Reviews and steps Optio started for it go with it.
        const parts = await db
          .select({ id: workRuns.id })
          .from(workRuns)
          .where(and(eq(workRuns.parentTaskId, id), notInArray(workRuns.state, OVER)));
        for (const part of [...parts.map((p) => p.id), id])
          await transitionTask(
            part,
            TaskState.CANCELLED,
            "agent_team_stop",
            "Stopped with its agent team",
          );
      }
    } catch (err) {
      // It moved on by itself, or can't be cancelled in this state yet.
      logger.debug({ err, id }, "Team member's run not cancelled");
    }
    if (run.localTerminalId && (await isLive(run))) await endTerminal(run.localTerminalId);
    run = await load();
    if (!run) return { finished: true };
  }
  if (!(await over(run))) return { finished: false };
  return {
    finished: true,
    note: [run.prUrl && `Pull request: ${run.prUrl}`, codeNote(run)].filter(Boolean).join("\n"),
  };
}
const isLive = async (r: Run) => (await runContexts([r])).get(r.id)!.terminalLive;

async function endTerminal(id: string): Promise<Ended> {
  const { getTerminal, killTerminal } = await import("./local-terminal-service.js");
  const terminal = await getTerminal(id);
  if (!terminal) return { finished: false };
  if (LIVE.some((state) => state === terminal.state)) await killTerminal(terminal);
  return {
    finished: true,
    note: `Its files are as it left them in ${terminal.dir} on the machine.`,
  };
}

/** What it does by itself stops: a definition as a whole, a review's triggers. */
async function switchOff(kind: TeamChildKind, id: string): Promise<void> {
  const off = { enabled: false, updatedAt: new Date() };
  if (kind === "pr-review")
    await db
      .update(workflowTriggers)
      .set({ ...off, nextFireAt: null })
      .where(and(eq(workflowTriggers.targetType, "pr_review"), eq(workflowTriggers.targetId, id)));
  else await db.update(workDefinitions).set(off).where(eq(workDefinitions.id, id));
}

/** A definition is switched off, never deleted, and what it is running now is ended. */
async function endDefinition(m: Member): Promise<Ended> {
  await switchOff(m.childKind, m.childId);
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
  return {
    finished,
    note: "It was switched off, not deleted, because no person had approved it to go on without the team's limits. Switch it on or save all of it to keep it.",
  };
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
