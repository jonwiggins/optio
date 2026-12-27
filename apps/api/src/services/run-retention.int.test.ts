/**
 * Run retention against a real Postgres (services/run-retention.ts): the
 * logs, transcripts and prompts of work that finished before the cutoff go;
 * recent work, running work and active sessions keep everything; with
 * retention off nothing is touched; a large backlog drains in batches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { TaskState } from "@optio/shared";
import { db } from "../db/client.js";
import {
  interactiveSessions,
  localHosts,
  localSubagentEntries,
  localSubagents,
  localTerminals,
  localTerminalSnapshots,
  localTerminalTranscripts,
  persistentAgentMessages,
  persistentAgents,
  persistentAgentTurns,
  prReviewChatMessages,
  prReviewRuns,
  prReviews,
  sessionChatEvents,
  sessionChatTurns,
  taskEvents,
  taskLogs,
  taskMessages,
  workRuns,
} from "../db/schema.js";
import {
  insertSessionWithChatEvents,
  insertTask,
  insertWorkflow,
  insertWorkflowRun,
} from "../test-utils/integration/fixtures.js";
import {
  RETENTION_BATCH,
  RUN_RETENTION,
  pruneRunData,
  resetRetentionRest,
} from "./run-retention.js";
import { getTerminal, handleUsage, presentTerminals } from "./local-terminal-service.js";
import { storeSubagent } from "./local-subagent-service.js";
import { adoptTaskPrs, type ConfirmedPr } from "./task-pr-service.js";
import { setDeploymentSetting } from "./deployment-settings.js";
import { RunPrunedError, isPromptPruned } from "./pruned-run.js";

const DAY = 86_400_000;
const NOW = new Date();
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const RETAIN = 30;

afterEach(() => vi.unstubAllEnvs());

beforeEach(async () => {
  resetRetentionRest();
  await setDeploymentSetting(RUN_RETENTION.key, null, null);
  // Each test sees only its own rows.
  await db.execute(sql`DO $$ BEGIN
    SET LOCAL client_min_messages = warning;
    TRUNCATE tasks, pr_reviews, persistent_agents, interactive_sessions, local_hosts,
      work_definitions CASCADE;
  END $$`);
});

async function logsOf(taskId: string) {
  return db.select().from(taskLogs).where(eq(taskLogs.taskId, taskId));
}
async function run(id: string) {
  const [row] = await db.select().from(workRuns).where(eq(workRuns.id, id));
  return row;
}
async function addLogs(owner: Partial<typeof taskLogs.$inferInsert>, n = 2) {
  await db
    .insert(taskLogs)
    .values(Array.from({ length: n }, (_, i) => ({ ...owner, content: `line ${i}` })));
}

/** A finished repo task with logs, a message, a state event and a result. */
async function finishedTask(
  endedDaysAgo: number,
  state: "completed" | "failed" | "cancelled" = "completed",
) {
  const task = await insertTask({
    state,
    prompt: "the secret plan",
    resultSummary: "did the thing",
    errorMessage: state === "completed" ? null : "it broke",
    completedAt: ago(endedDaysAgo),
    costUsd: "1.25",
    inputTokens: 100,
  });
  await addLogs({ taskId: task.id });
  await db.insert(taskMessages).values({ taskId: task.id, content: "please also fix y" });
  await db
    .insert(taskEvents)
    .values({ taskId: task.id, toState: state, trigger: "test", message: "ended" });
  return task;
}

async function reviewRun(endedDaysAgo: number, state: "completed" | "running", prClosed = true) {
  const [review] = await db
    .insert(prReviews)
    .values({
      prUrl: `https://github.com/o/r/pull/${Math.floor(Math.random() * 1e6)}`,
      prNumber: 1,
      repoOwner: "o",
      repoName: "r",
      repoUrl: "https://github.com/o/r",
      headSha: "abc",
      state: state === "running" ? "reviewing" : "submitted",
      updatedAt: ago(endedDaysAgo),
    })
    .returning();
  const [r] = await db
    .insert(prReviewRuns)
    .values({
      prReviewId: review.id,
      state,
      prompt: "review this",
      resultSummary: "looks fine",
      completedAt: state === "completed" ? ago(endedDaysAgo) : null,
      updatedAt: ago(endedDaysAgo),
    })
    .returning();
  // Optio knows the PR's state from a task on it (reviews don't record it).
  await insertTask({
    state: "completed",
    completedAt: ago(1),
    prUrl: review.prUrl,
    prState: prClosed ? "merged" : "open",
  });
  await addLogs({ prReviewRunId: r.id });
  await db
    .insert(prReviewChatMessages)
    .values({ prReviewId: review.id, runId: r.id, role: "user", content: "why?" });
  return { review, run: r };
}

async function agentTurn(finishedDaysAgo: number | null) {
  const [agent] = await db
    .insert(persistentAgents)
    .values({
      slug: `a-${Math.random().toString(36).slice(2, 8)}`,
      name: "it",
      initialPrompt: "x",
    })
    .returning();
  const [turn] = await db
    .insert(persistentAgentTurns)
    .values({
      agentId: agent.id,
      turnNumber: 1,
      wakeSource: "user",
      wakePayload: { messages: ["hi"] },
      promptUsed: "turn prompt",
      summary: "turn summary",
      finishedAt: finishedDaysAgo === null ? null : ago(finishedDaysAgo),
      execState: finishedDaysAgo === null ? "started" : "exited",
    })
    .returning();
  await addLogs({ persistentAgentTurnId: turn.id });
  await db.insert(persistentAgentMessages).values({
    agentId: agent.id,
    senderType: "user",
    body: "hello agent",
    processedAt: ago(finishedDaysAgo ?? 40),
    turnId: turn.id,
  });
  return turn;
}

async function session(endedDaysAgo: number | null) {
  const s = await insertSessionWithChatEvents(3, {
    state: endedDaysAgo === null ? "active" : "ended",
    endedAt: endedDaysAgo === null ? null : ago(endedDaysAgo),
    initialPrompt: "session prompt",
  });
  await db.insert(sessionChatTurns).values({
    sessionId: s.id,
    requestId: crypto.randomUUID(),
    promptHash: "h",
    prompt: "turn text",
    state: endedDaysAgo === null ? "running" : "completed",
  });
  return s;
}

async function terminal(
  endedDaysAgo: number | null,
  link: { taskId?: string; workflowRunId?: string; resumedFromTerminalId?: string } = {},
) {
  const [host] = await db
    .insert(localHosts)
    .values({ name: "h", hostname: "h", platform: "linux" })
    .returning();
  const [t] = await db
    .insert(localTerminals)
    .values({
      hostId: host.id,
      title: "t",
      dir: "/w",
      spec: {},
      state: endedDaysAgo === null ? "running" : "exited",
      endedAt: endedDaysAgo === null ? null : ago(endedDaysAgo),
      preview: "screen text",
      ...link,
    })
    .returning();
  await db.insert(localTerminalTranscripts).values({
    terminalId: t.id,
    seq: 1,
    role: "user",
    kind: "text",
    text: "hi",
  });
  await db
    .insert(localTerminalSnapshots)
    .values({ terminalId: t.id, data: Buffer.from("x"), cols: 80, rows: 24 });
  // A subagent (Claude Code's Task tool) with its own transcript.
  await db.insert(localSubagents).values({
    terminalId: t.id,
    agentId: "sub-1",
    summary: {
      id: "sub-1",
      parentId: null,
      runtime: "claude",
      name: "search the codebase for the secret plan",
      status: "completed",
      startedAt: null,
      lastActivityAt: null,
      entryCount: 2,
      toolCalls: 0,
      usage: null,
    },
  });
  await db.insert(localSubagentEntries).values(
    [1, 2].map((seq) => ({
      terminalId: t.id,
      agentId: "sub-1",
      seq,
      entry: {
        seq,
        role: "assistant",
        kind: "text",
        text: "subagent says",
        detail: null,
        toolName: null,
      },
    })) as Array<typeof localSubagentEntries.$inferInsert>,
  );
  return t;
}

async function subagentsOf(terminalId: string) {
  return {
    agents: await db.select().from(localSubagents).where(eq(localSubagents.terminalId, terminalId)),
    entries: await db
      .select()
      .from(localSubagentEntries)
      .where(eq(localSubagentEntries.terminalId, terminalId)),
  };
}

describe("run retention", () => {
  it("removes old finished work's logs, transcripts and prompts, and keeps the run row", async () => {
    const old = await finishedTask(45);
    const oldFailed = await finishedTask(45, "failed");
    const job = await insertWorkflow();
    const oldJobRun = await insertWorkflowRun(job.id, {
      state: "completed",
      prompt: "job prompt",
      output: { answer: 42 },
      finishedAt: ago(45),
    });
    await addLogs({ taskId: oldJobRun.id });
    const oldReview = await reviewRun(45, "completed");
    const oldTurn = await agentTurn(45);
    const oldSession = await session(45);
    const oldTerminal = await terminal(45);

    expect(await pruneRunData(NOW, RETAIN)).toBeGreaterThan(0);

    for (const t of [old, oldFailed]) {
      expect(await logsOf(t.id)).toHaveLength(0);
      expect(await db.select().from(taskMessages).where(eq(taskMessages.taskId, t.id))).toEqual([]);
      const r = await run(t.id);
      expect(r).toMatchObject({
        prompt: "",
        resultSummary: null,
        errorMessage: null,
        title: "it task",
        state: t.state,
        costUsd: "1.25",
        inputTokens: 100,
      });
      expect(isPromptPruned(r)).toBe(true);
      // The state history stays.
      expect(await db.select().from(taskEvents).where(eq(taskEvents.taskId, t.id))).toHaveLength(1);
    }
    expect(await logsOf(oldJobRun.id)).toHaveLength(0);
    expect(await run(oldJobRun.id)).toMatchObject({ prompt: null, output: null });

    expect(
      await db.select().from(taskLogs).where(eq(taskLogs.prReviewRunId, oldReview.run.id)),
    ).toEqual([]);
    const [rr] = await db.select().from(prReviewRuns).where(eq(prReviewRuns.id, oldReview.run.id));
    expect(rr).toMatchObject({ prompt: null, resultSummary: null, state: "completed" });
    expect(
      await db
        .select()
        .from(prReviewChatMessages)
        .where(eq(prReviewChatMessages.prReviewId, oldReview.review.id)),
    ).toEqual([]);

    expect(
      await db.select().from(taskLogs).where(eq(taskLogs.persistentAgentTurnId, oldTurn.id)),
    ).toEqual([]);
    const [tr] = await db
      .select()
      .from(persistentAgentTurns)
      .where(eq(persistentAgentTurns.id, oldTurn.id));
    expect(tr).toMatchObject({ promptUsed: null, wakePayload: null, summary: null });
    expect(
      await db
        .select()
        .from(persistentAgentMessages)
        .where(eq(persistentAgentMessages.turnId, oldTurn.id)),
    ).toEqual([]);

    expect(
      await db
        .select()
        .from(sessionChatEvents)
        .where(eq(sessionChatEvents.sessionId, oldSession.id)),
    ).toEqual([]);
    const [s] = await db
      .select()
      .from(interactiveSessions)
      .where(eq(interactiveSessions.id, oldSession.id));
    expect(s.initialPrompt).toBe("");
    const [ct] = await db
      .select()
      .from(sessionChatTurns)
      .where(eq(sessionChatTurns.sessionId, oldSession.id));
    expect(ct.prompt).toBeNull();

    expect(
      await db
        .select()
        .from(localTerminalTranscripts)
        .where(eq(localTerminalTranscripts.terminalId, oldTerminal.id)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(localTerminalSnapshots)
        .where(eq(localTerminalSnapshots.terminalId, oldTerminal.id)),
    ).toEqual([]);
    const [lt] = await db
      .select()
      .from(localTerminals)
      .where(eq(localTerminals.id, oldTerminal.id));
    expect(lt.preview).toBeNull();
    // The terminal's subagents go with its transcript (#941's stores).
    expect(await subagentsOf(oldTerminal.id)).toEqual({ agents: [], entries: [] });
  });

  it("keeps recent work, running work and active sessions whole", async () => {
    const recent = await finishedTask(5);
    const running = await insertTask({
      state: "running",
      execState: "started",
      prompt: "still going",
      completedAt: null,
      updatedAt: ago(90),
    });
    await addLogs({ taskId: running.id });
    // Terminal state but its agent is recorded as started: not finished.
    const stillAttached = await insertTask({
      state: "failed",
      execState: "started",
      completedAt: ago(90),
      prompt: "attached",
    });
    await addLogs({ taskId: stillAttached.id });
    const queuedOld = await insertTask({ state: "queued", createdAt: ago(90), updatedAt: ago(90) });
    await addLogs({ taskId: queuedOld.id });
    // Failed long ago, but its PR is open: still watched, may be resumed.
    const openPr = await insertTask({
      state: "failed",
      completedAt: ago(90),
      prUrl: "https://github.com/o/r/pull/7",
      prState: "open",
    });
    await addLogs({ taskId: openPr.id });
    const liveReview = await reviewRun(60, "running");
    const liveTurn = await agentTurn(null);
    const activeSession = await session(null);
    const recentSession = await session(3);
    const liveTerminal = await terminal(null);

    await pruneRunData(NOW, RETAIN);

    expect(await logsOf(recent.id)).toHaveLength(2);
    expect(await run(recent.id)).toMatchObject({
      prompt: "the secret plan",
      resultSummary: "did the thing",
    });
    expect(isPromptPruned(await run(recent.id))).toBe(false);
    for (const t of [running, stillAttached, queuedOld, openPr]) {
      expect(await logsOf(t.id)).toHaveLength(2);
      expect((await run(t.id)).prompt).not.toBe("");
    }
    expect(
      await db.select().from(taskLogs).where(eq(taskLogs.prReviewRunId, liveReview.run.id)),
    ).toHaveLength(2);
    expect(
      await db
        .select()
        .from(prReviewChatMessages)
        .where(eq(prReviewChatMessages.prReviewId, liveReview.review.id)),
    ).toHaveLength(1);
    expect(
      await db.select().from(taskLogs).where(eq(taskLogs.persistentAgentTurnId, liveTurn.id)),
    ).toHaveLength(2);
    expect(
      await db
        .select()
        .from(persistentAgentMessages)
        .where(eq(persistentAgentMessages.turnId, liveTurn.id)),
    ).toHaveLength(1);
    for (const s of [activeSession, recentSession]) {
      expect(
        await db.select().from(sessionChatEvents).where(eq(sessionChatEvents.sessionId, s.id)),
      ).toHaveLength(3);
    }
    expect(
      await db
        .select()
        .from(localTerminalTranscripts)
        .where(eq(localTerminalTranscripts.terminalId, liveTerminal.id)),
    ).toHaveLength(1);
    const liveSubagents = await subagentsOf(liveTerminal.id);
    expect(liveSubagents.agents).toHaveLength(1);
    expect(liveSubagents.entries).toHaveLength(2);
  });

  it("never touches a run whose outcome is unknown (recovery_required), however old", async () => {
    const uncertain = await insertTask({
      state: "failed",
      prompt: "inspect me first",
      resultSummary: "half done",
      errorMessage: "the instance went away",
      completedAt: ago(400),
      recoveryRequired: true,
    });
    await addLogs({ taskId: uncertain.id });
    await db.insert(taskMessages).values({ taskId: uncertain.id, content: "what happened?" });
    const job = await insertWorkflow();
    const uncertainJobRun = await insertWorkflowRun(job.id, {
      state: "failed",
      prompt: "job prompt",
      finishedAt: ago(400),
      recoveryRequired: true,
    });
    await addLogs({ taskId: uncertainJobRun.id });

    await pruneRunData(NOW, RETAIN);

    expect(await logsOf(uncertain.id)).toHaveLength(2);
    expect(
      await db.select().from(taskMessages).where(eq(taskMessages.taskId, uncertain.id)),
    ).toHaveLength(1);
    const r = await run(uncertain.id);
    expect(r).toMatchObject({
      prompt: "inspect me first",
      resultSummary: "half done",
      errorMessage: "the instance went away",
    });
    expect(isPromptPruned(r)).toBe(false);
    expect(await logsOf(uncertainJobRun.id)).toHaveLength(2);
    expect((await run(uncertainJobRun.id)).prompt).toBe("job prompt");
  });

  it("the housekeeping pass follows the setting in force: the app's, unless the config sets one", async () => {
    vi.stubEnv("OPTIO_RUN_LOG_RETENTION_DAYS", "");
    const old = await finishedTask(45);
    // Nothing saved, nothing configured: off.
    expect(await pruneRunData(NOW)).toBe(0);
    expect(await logsOf(old.id)).toHaveLength(2);

    // The config says off ("0") over the app's 30 days: nothing goes.
    await setDeploymentSetting(RUN_RETENTION.key, RETAIN, null);
    vi.stubEnv("OPTIO_RUN_LOG_RETENTION_DAYS", "0");
    expect(await pruneRunData(NOW)).toBe(0);
    expect(await logsOf(old.id)).toHaveLength(2);

    // Unset, the app's 30 days apply.
    vi.stubEnv("OPTIO_RUN_LOG_RETENTION_DAYS", "");
    expect(await pruneRunData(NOW)).toBeGreaterThan(0);
    expect(await logsOf(old.id)).toHaveLength(0);
  });

  it("off (null days) deletes nothing, however old", async () => {
    const old = await finishedTask(4000);
    const oldSession = await session(4000);
    expect(await pruneRunData(NOW, null)).toBe(0);
    expect(await logsOf(old.id)).toHaveLength(2);
    expect((await run(old.id)).prompt).toBe("the secret plan");
    expect(
      await db
        .select()
        .from(sessionChatEvents)
        .where(eq(sessionChatEvents.sessionId, oldSession.id)),
    ).toHaveLength(3);
  });

  it("drains a large backlog in batches, then rests once it has caught up", async () => {
    const task = await finishedTask(100);
    const n = RETENTION_BATCH * 2 + 10;
    for (let i = 0; i < n; i += 1000) {
      await addLogs({ taskId: task.id }, Math.min(1000, n - i));
    }
    const before = (await logsOf(task.id)).length;
    expect(before).toBe(n + 2);

    await pruneRunData(NOW, RETAIN);
    expect((await logsOf(task.id)).length).toBe(before - RETENTION_BATCH);
    await pruneRunData(new Date(NOW.getTime() + 1), RETAIN);
    expect((await logsOf(task.id)).length).toBe(before - 2 * RETENTION_BATCH);
    // The pass that empties the backlog finds less than a batch: caught up.
    await pruneRunData(new Date(NOW.getTime() + 2), RETAIN);
    expect(await logsOf(task.id)).toHaveLength(0);

    // Resting: new old rows wait for the next pass.
    await addLogs({ taskId: task.id }, 1);
    expect(await pruneRunData(new Date(NOW.getTime() + 3), RETAIN)).toBe(0);
    expect(await logsOf(task.id)).toHaveLength(1);
    resetRetentionRest();
    await pruneRunData(new Date(NOW.getTime() + 4), RETAIN);
    expect(await logsOf(task.id)).toHaveLength(0);
  });

  it("a second pass over caught-up rows changes nothing", async () => {
    const old = await finishedTask(45);
    await pruneRunData(NOW, RETAIN);
    const first = await run(old.id);
    resetRetentionRest();
    expect(await pruneRunData(new Date(NOW.getTime() + 1), RETAIN)).toBe(0);
    expect(await run(old.id)).toEqual(first);
  });

  it("a task whose prompt was removed can't be retried or redone; a recent one isn't marked", async () => {
    const { controlTask } = await import("./task-control-service.js");
    const old = await finishedTask(45, "failed");
    await pruneRunData(NOW, RETAIN);
    for (const action of ["retry", "redo"] as const) {
      await expect(controlTask(old.id, action)).rejects.toBeInstanceOf(RunPrunedError);
    }
    expect((await run(old.id)).state).toBe("failed");
    const recent = await finishedTask(1, "failed");
    expect(isPromptPruned(await run(recent.id))).toBe(false);
  });

  it("no path re-queues a task whose prompt was removed, a new prompt included", async () => {
    const taskService = await import("./task-service.js");
    const { controlTask } = await import("./task-control-service.js");
    const { handleSlackAction } = await import("./slack-service.js");
    const { bulkRoutes } = await import("../routes/bulk.js");
    const { buildRouteTestApp } = await import("../test-utils/build-route-test-app.js");

    const old = await finishedTask(45, "failed");
    await pruneRunData(NOW, RETAIN);
    expect(isPromptPruned(await run(old.id))).toBe(true);
    const stillFailed = async () => {
      const r = await run(old.id);
      expect(r.state).toBe("failed");
      expect(r.prompt).toBe("");
    };

    // The choke point every path goes through.
    await expect(
      taskService.transitionTask(old.id, TaskState.QUEUED, "user_retry"),
    ).rejects.toBeInstanceOf(RunPrunedError);
    await expect(taskService.forceRedoTask(old.id)).rejects.toBeInstanceOf(RunPrunedError);
    await stillFailed();

    // Resume and force-restart (HTTP, the controller, the PR panel), even
    // with a fresh prompt: the agent would run without its task.
    await expect(
      controlTask(old.id, "resume", { prompt: "carry on with the plan" }),
    ).rejects.toThrow(/removed by the retention policy/);
    await expect(
      controlTask(old.id, "restart", { prompt: "start over on the branch" }),
    ).rejects.toBeInstanceOf(RunPrunedError);
    await stillFailed();

    // The Slack "Retry" button says why and leaves it alone.
    const slack = await handleSlackAction("retry_task", old.id);
    expect(slack.text).toMatch(/removed by the retention policy/);
    await stillFailed();

    // Bulk retry skips it and retries the rest.
    const other = await finishedTask(1, "failed");
    const app = await buildRouteTestApp(bulkRoutes, {
      user: { id: crypto.randomUUID(), workspaceId: null, workspaceRole: "admin" },
    });
    try {
      const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/retry-failed" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ retried: 1, total: 2 });
    } finally {
      await app.close();
    }
    await stillFailed();
    expect((await run(other.id)).state).toBe("queued");
  });

  it("keeps a Local run's terminal while its run still needs it", async () => {
    // Each task ran on a terminal that exited long ago.
    const localTask = (overrides: Parameters<typeof insertTask>[0]) =>
      insertTask({ runTarget: "local", prompt: "local plan", ...overrides });
    const prOpen = await localTask({
      state: "pr_opened",
      prUrl: "https://github.com/o/r/pull/11",
      prState: "open",
    });
    const attention = await localTask({ state: "needs_attention" });
    const uncertain = await localTask({
      state: "failed",
      completedAt: ago(90),
      recoveryRequired: true,
    });
    const failedOpenPr = await localTask({
      state: "failed",
      completedAt: ago(90),
      prUrl: "https://github.com/o/r/pull/12",
      prState: "open",
    });
    const job = await insertWorkflow();
    const runningJobRun = await insertWorkflowRun(job.id, { state: "running" });
    const prOpenTerminal = await terminal(60, { taskId: prOpen.id });
    // A person resumed that terminal's chat, twice: the resumes carry no task
    // link of their own, only their lineage.
    const resumed = await terminal(45, { resumedFromTerminalId: prOpenTerminal.id });
    const resumedAgain = await terminal(40, { resumedFromTerminalId: resumed.id });
    // Even a long chain of resumes must still find the open PR at its root.
    const links = Array.from({ length: 50 }, () => crypto.randomUUID());
    await db.insert(localTerminals).values(
      links.map((id, i) => ({
        id,
        hostId: prOpenTerminal.hostId,
        title: "resume",
        dir: "/w",
        spec: {},
        state: "exited" as const,
        endedAt: ago(40),
        resumedFromTerminalId: links[i - 1] ?? resumedAgain.id,
      })),
    );
    const kept = [
      await terminal(40, { resumedFromTerminalId: links.at(-1) }),
      prOpenTerminal,
      resumed,
      resumedAgain,
      await terminal(60, { taskId: attention.id }),
      await terminal(60, { taskId: uncertain.id }),
      await terminal(60, { taskId: failedOpenPr.id }),
      await terminal(60, { workflowRunId: runningJobRun.id }),
    ];
    // A finished Local task's terminal goes, as does one whose run is gone.
    const done = await localTask({ state: "completed", completedAt: ago(60) });
    const doneTerminal = await terminal(60, { taskId: done.id });
    const orphan = await terminal(60, { taskId: crypto.randomUUID() });
    // A resume of a finished task's terminal goes with it.
    const doneResumed = await terminal(45, { resumedFromTerminalId: doneTerminal.id });

    await pruneRunData(NOW, RETAIN);

    for (const t of kept) {
      expect(
        await db
          .select()
          .from(localTerminalTranscripts)
          .where(eq(localTerminalTranscripts.terminalId, t.id)),
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(localTerminalSnapshots)
          .where(eq(localTerminalSnapshots.terminalId, t.id)),
      ).toHaveLength(1);
      const sub = await subagentsOf(t.id);
      expect(sub.agents).toHaveLength(1);
      expect(sub.entries).toHaveLength(2);
      const [row] = await db.select().from(localTerminals).where(eq(localTerminals.id, t.id));
      expect(row.preview).toBe("screen text");
    }
    for (const t of [doneTerminal, orphan, doneResumed]) {
      expect(
        await db
          .select()
          .from(localTerminalTranscripts)
          .where(eq(localTerminalTranscripts.terminalId, t.id)),
      ).toEqual([]);
      expect(await subagentsOf(t.id)).toEqual({ agents: [], entries: [] });
    }
  });

  it("keeps a session's total, its subagents included, after their summaries are deleted", async () => {
    const usage = (costUsd: number | null, model = "claude-opus-5") => ({
      inputTokens: 10,
      outputTokens: 3,
      cacheReadTokens: 6,
      cacheWriteTokens: 1,
      turns: 1,
      model,
      costUsd,
      updatedAt: "2026-09-17T00:00:00.000Z",
    });
    const session = async (parent: number | null, children: Array<number | null>) => {
      const t = await terminal(null);
      if (parent !== null) await handleUsage(t.hostId, t.id, usage(parent));
      for (const [i, cost] of children.entries())
        await storeSubagent(t.hostId, t.id, {
          agent: {
            id: `agent-${i}`,
            parentId: null,
            runtime: "claude",
            name: "private words",
            status: "completed",
            startedAt: null,
            lastActivityAt: null,
            entryCount: 1,
            toolCalls: 0,
            usage: usage(cost, cost === null ? "unknown" : undefined),
          },
          entries: [],
        });
      await db
        .update(localTerminals)
        .set({ state: "exited", exitCode: 0, endedAt: ago(45) })
        .where(eq(localTerminals.id, t.id));
      return t;
    };
    const sessions = [
      await session(0.1, [0.3, 0.2]),
      await session(0.1, [null]),
      await session(null, [0.2, 0.2]),
      await session(0.1, []),
    ];
    const ledger = () => db.execute(sql`SELECT * FROM usage_ledger ORDER BY id`);
    const shown = async () => {
      const rows = await Promise.all(sessions.map((t) => getTerminal(t.id)));
      return (await presentTerminals(rows.map((r) => r!))).map((r) => ({
        costUsd: r.costUsd,
        usage: r.usage,
      }));
    };
    const before = await shown();
    const billed = await ledger();
    expect(before.map((r) => r.costUsd)).toEqual(["0.6", null, "0.4", "0.1"]);
    expect(before[1].usage).toMatchObject({ turns: 2, costUsd: null });

    await pruneRunData(NOW, RETAIN);

    for (const t of sessions) {
      expect(await subagentsOf(t.id)).toEqual({ agents: [], entries: [] });
      expect(JSON.stringify(await getTerminal(t.id))).not.toContain("private words");
    }
    expect(await shown()).toEqual(before);
    expect(await ledger()).toEqual(billed);

    // A late report of the parent's own usage doesn't drop the subagents'.
    const [first, , orphan] = sessions;
    const late = { ...usage(0.15), turns: 2, updatedAt: "2026-09-18T00:00:00.000Z" };
    await handleUsage(first.hostId, first.id, late);
    await handleUsage(orphan.hostId, orphan.id, late);
    resetRetentionRest();
    await pruneRunData(NOW, RETAIN);
    expect((await shown()).map((r) => r.costUsd)).toEqual(["0.65", null, "0.55", "0.1"]);
  });

  it("keeps a submitted review's chat while its PR is still open", async () => {
    const open = await reviewRun(60, "completed", false);
    await pruneRunData(NOW, RETAIN);
    expect(
      await db
        .select()
        .from(prReviewChatMessages)
        .where(eq(prReviewChatMessages.prReviewId, open.review.id)),
    ).toHaveLength(1);
  });

  function adopted(url: string, state: ConfirmedPr["state"]): ConfirmedPr {
    return {
      url,
      state,
      number: Number(url.split("/").at(-1)),
      source: "tool_call",
      headBranch: "feature",
      headRepo: "o/r",
      baseBranch: "main",
    };
  }

  it("keeps an open secondary PR's task, logs, terminal and chat until every PR closes", async () => {
    const { review } = await reviewRun(60, "completed");
    const primary = "https://github.com/o/r/pull/11";
    const task = await insertTask({
      runTarget: "local",
      repoUrl: "https://github.com/o/r",
      state: "failed",
      completedAt: ago(60),
      prUrl: primary,
      prState: "closed",
      prompt: "local plan",
    });
    await addLogs({ taskId: task.id });
    const t = await terminal(60, { taskId: task.id });
    // The watcher only updates tasks.pr_state. The primary link stays stale.
    await adoptTaskPrs(task.id, [adopted(primary, "open"), adopted(review.prUrl, "open")]);
    await pruneRunData(NOW, RETAIN);
    expect((await run(task.id)).prompt).toBe("local plan");
    expect(await logsOf(task.id)).toHaveLength(2);
    expect((await subagentsOf(t.id)).agents).toHaveLength(1);
    expect(await db.select().from(prReviewChatMessages)).toHaveLength(1);

    await adoptTaskPrs(task.id, [adopted(review.prUrl, "merged")]);
    resetRetentionRest();
    await pruneRunData(NOW, RETAIN);
    expect(isPromptPruned(await run(task.id))).toBe(true);
    expect(await logsOf(task.id)).toHaveLength(0);
    expect((await subagentsOf(t.id)).agents).toHaveLength(0);
    expect(await db.select().from(prReviewChatMessages)).toHaveLength(0);
  });

  it.each(["open", null])(
    "keeps review chat when a closed PR also has state %s",
    async (prState) => {
      const { review } = await reviewRun(60, "completed");
      await insertTask({ prUrl: review.prUrl, prState });
      await pruneRunData(NOW, RETAIN);
      expect(await db.select().from(prReviewChatMessages)).toHaveLength(1);
    },
  );

  it("only takes PR closure from the review's own workspace and ignores stale primary links", async () => {
    const { review } = await reviewRun(60, "completed");
    const workspaceId = crypto.randomUUID();
    await db.update(prReviews).set({ workspaceId }).where(eq(prReviews.id, review.id));
    await pruneRunData(NOW, RETAIN);
    expect(await db.select().from(prReviewChatMessages)).toHaveLength(1);

    const task = await insertTask({ workspaceId, prUrl: review.prUrl, prState: "merged" });
    await adoptTaskPrs(task.id, [adopted(review.prUrl, "open")]);
    resetRetentionRest();
    await pruneRunData(NOW, RETAIN);
    expect(await db.select().from(prReviewChatMessages)).toHaveLength(0);
  });

  it("leaves a run alone that a retry re-queues while the sweep waits for its row", async () => {
    const old = await finishedTask(45, "failed");
    let releaseLock!: () => void;
    const locked = new Promise<void>((resolve) => (releaseLock = resolve));
    let rowLocked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (rowLocked = resolve));
    // A retry's transaction: it holds the row while the sweep reaches it,
    // then commits `queued`.
    const retry = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id = ${old.id} FOR UPDATE`);
      rowLocked();
      await locked;
      await tx.execute(
        sql`UPDATE tasks SET state = 'queued', completed_at = NULL WHERE id = ${old.id}`,
      );
    });
    await lockTaken;
    const sweep = pruneRunData(NOW, RETAIN);
    // Wait until the sweep is blocked on the row lock.
    for (let i = 0; i < 100; i++) {
      const [{ n }] = (await db.execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`)) as unknown as Array<{
        n: number;
      }>;
      if (n > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    releaseLock();
    await retry;
    await sweep;

    const r = await run(old.id);
    expect(r.state).toBe("queued");
    expect(r.prompt).toBe("the secret plan");
    expect(isPromptPruned(r)).toBe(false);
    // Its logs and messages stay too: they go only after the mark.
    expect(await logsOf(old.id)).toHaveLength(2);
  });

  it("ignores a caller's own retention marker when a task is created", async () => {
    const taskService = await import("./task-service.js");
    const task = await taskService.createTask({
      title: "mine",
      prompt: "do it",
      repoUrl: "https://github.com/o/r",
      repoBranch: "main",
      agentType: "claude-code",
      metadata: { retention: { prunedAt: "2026-01-01T00:00:00Z" }, resume: {}, keep: 1 },
    });
    const r = await run(task.id);
    expect(isPromptPruned(r)).toBe(false);
    expect(r.metadata).toEqual({ keep: 1 });
  });

  /**
   * The sweep's mark held uncommitted on the row while a re-queue reads the
   * run (still unmarked) and then writes: its write must fail once the mark
   * commits, not queue the emptied run.
   */
  async function requeueUnderPendingMark(requeue: (id: string) => Promise<unknown>) {
    const old = await finishedTask(45, "failed");
    let attempt!: Promise<unknown>;
    await db.transaction(async (tx) => {
      const [marker] = await tx.execute(sql`UPDATE tasks SET prompt = '',
        metadata = COALESCE(metadata, '{}'::jsonb)
          || '{"retention":{"prunedAt":"2026-12-01T00:00:00.000Z"}}'::jsonb
        WHERE id = ${old.id} RETURNING pg_backend_pid() AS pid`);
      attempt = requeue(old.id).then(
        () => null,
        (err: unknown) => err,
      );
      // Prove the write is waiting on *this* transaction before committing.
      // Otherwise the up-front check alone could make the test pass.
      await vi.waitFor(
        async () => {
          const blocked = await db.execute(sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND ${marker.pid}::int = ANY(pg_blocking_pids(pid))`);
          expect(blocked).toHaveLength(1);
        },
        { timeout: 5000 },
      );
    });
    const err = await attempt;
    const r = await run(old.id);
    return { err, r };
  }

  it("transitionTask's write refuses a run the sweep marked after it was read", async () => {
    const taskService = await import("./task-service.js");
    const { err, r } = await requeueUnderPendingMark((id) =>
      taskService.transitionTask(id, TaskState.QUEUED, "user_retry"),
    );
    expect(err).toBeInstanceOf(RunPrunedError);
    expect(r.state).toBe("failed");
    expect(isPromptPruned(r)).toBe(true);
  });

  it("forceRedoTask's write refuses a run the sweep marked after it was read", async () => {
    const taskService = await import("./task-service.js");
    const { err, r } = await requeueUnderPendingMark((id) => taskService.forceRedoTask(id));
    expect(err).toBeInstanceOf(RunPrunedError);
    expect(r.state).toBe("failed");
    expect(isPromptPruned(r)).toBe(true);
  });
});
