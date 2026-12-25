/**
 * Where an agent's part in a person's work begins and ends: what an agent
 * changes by itself is only borrowed, what a person approves is theirs, and
 * nothing nobody approved is left running (docs/agent-teams.md).
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  agentTeamMembers,
  localHosts,
  localTerminals,
  prReviewRuns,
  prReviews,
  sessionChatTurns,
  taskEvents,
  triggerOccurrences,
  workDefinitions,
  workflowTriggers,
  workRuns,
} from "../db/schema.js";
import {
  insertRepo,
  insertTask,
  insertTaskConfig,
  insertWorkflow,
} from "../test-utils/integration/fixtures.js";
import {
  answer,
  asked,
  charge,
  connect,
  cron,
  daily,
  definition,
  expire,
  finishRun,
  job,
  member,
  membersOf,
  newTurn,
  person,
  plan,
  row,
  run,
  sessionPrincipal,
  withManager,
  withRootAgent,
  world,
} from "../test-utils/integration/agent-teams.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import * as controller from "./controller-service.js";
import * as controls from "./controller-controls.js";
import * as gitTokens from "./git-token-service.js";
import * as teams from "./agent-teams.js";
import { startTeam } from "./agent-team-tools.js";
import { upsertSettings } from "./optio-settings-service.js";
import { prReviewRunQueue } from "../workers/pr-review-worker.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { createTrigger, listTriggers } from "./trigger-service.js";
import { drainTriggerDeliveries, fireTriggerDurably } from "./trigger-delivery.js";
import { storeSecret } from "./secret-service.js";
import { runBudgetHold } from "./usage-budget-service.js";
import { listWork } from "./work-service.js";
import { createWorkflowRun } from "./workflow-service.js";

vi.mock("./reconcile-queue.js", () => ({ enqueueReconcile: vi.fn(async () => {}) }));
beforeEach(() => {
  process.env.OPTIO_ENCRYPTION_KEY ??= "a".repeat(64);
  vi.restoreAllMocks();
});

const nine = { cronExpression: "0 9 * * *", timezone: "UTC" };
const schedules = async (id: string, type: "job" | "pr_review" = "job") =>
  (await listTriggers(type, id)).filter((t) => t.type === "schedule");
/** A person's own Job, every day at nine. */
async function dailyJob(w: { ws: { id: string }; user: { id: string } }, over = {}) {
  const made = await insertWorkflow({
    workspaceId: w.ws.id,
    ownerUserId: w.user.id,
    prompt: "Tidy up",
    ...over,
  });
  const trigger = await createTrigger({
    targetType: "job",
    targetId: made.id,
    type: "schedule",
    config: nine,
    enabled: true,
  });
  return { made, trigger };
}
const endOf = async (id: string) => {
  const m = (await teams.memberFor([id], { past: true }))!;
  await expire(m.id);
  await teams.sweepTeam(m.teamId);
  await teams.sweepTeam(m.teamId);
  return row(m.id);
};

describe("a review an agent asked for", () => {
  it("answers to the team's Stop and limits, its schedule included, until a person runs it", async () => {
    const w = await withManager();
    const repo = await insertRepo({ workspaceId: w.ws.id });
    vi.spyOn(gitTokens, "getGitPlatformForRepo").mockResolvedValue({
      platform: {
        getPullRequest: async () => ({ title: "T", body: "", headSha: "abc" }),
        getReviews: async () => [],
        getIssueComments: async () => [],
        getInlineComments: async () => [],
      },
      ri: {},
      token: "synthetic",
    } as never);
    vi.spyOn(prReviewRunQueue, "add").mockImplementation(async () => undefined as never);
    const call = await connect(w.leadP);
    const made = await call("create_review", { prUrl: `${repo.repoUrl}/pull/7` });
    expect(made.error).toBeNull();
    const { id } = made.body;
    expect((await call("set_schedule", { id, ...cron })).error).toBeNull();
    const [trigger] = await schedules(id, "pr_review");
    const runs = () => db.select().from(prReviewRuns).where(eq(prReviewRuns.prReviewId, id));
    const [first] = await runs();
    await db.update(prReviewRuns).set({ state: "completed" }).where(eq(prReviewRuns.id, first.id));

    // Each firing is a member of its own.
    await fireTriggerDurably(trigger, { source: "schedule", params: {} });
    const second = (await runs()).find((r) => r.id !== first.id)!;
    expect(await teams.memberFor([second.id])).toMatchObject({ childId: second.id, endedAt: null });

    await charge(id, "1000");
    expect(await runBudgetHold("review", second.id)).toMatch(/agent team/i);
    await teams.stopTeam(w.lead.teamId, { byPerson: true });
    await teams.sweepTeam(w.lead.teamId);
    expect((await schedules(id, "pr_review")).map((t) => t.enabled)).toEqual([false]);
    // Even a firing that got away.
    await db
      .update(workflowTriggers)
      .set({ enabled: true })
      .where(eq(workflowTriggers.id, trigger.id));
    for (let i = 0; i < 3; i++)
      await fireTriggerDurably(trigger, { source: "schedule", params: {} }).catch(() => {});
    expect(await runs()).toHaveLength(2);
    expect(await runBudgetHold("review", second.id)).toMatch(/agent team/i);

    const again = await (await person(w))("POST", `/api/pr-reviews/${id}/re-review`);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    const third = (await runs()).at(-1)!;
    expect(await runBudgetHold("review", third.id)).toBeNull();
  });

  it("leaves a person's own review alone once its part is over", async () => {
    const w = await withManager();
    const [review] = await db
      .insert(prReviews)
      .values({
        workspaceId: w.ws.id,
        prUrl: `https://github.com/o/r-${randomUUID()}/pull/1`,
        prNumber: 1,
        repoOwner: "o",
        repoName: "r",
        repoUrl: "https://github.com/o/r",
        headSha: "abc",
        state: "ready",
        createdAt: new Date(Date.now() - 60_000),
      })
      .returning();
    await db.insert(agentTeamMembers).values({
      teamId: w.lead.teamId,
      parentKind: "session",
      parentId: w.session.id,
      childKind: "pr-review",
      childId: randomUUID(),
      runId: review.id,
      name: "Again",
      goal: "x",
      depth: 1,
      lifetime: "finite",
      status: "stopped",
      endedAt: new Date(),
      stoppedByPerson: true,
      expiresAt: new Date(),
    } as never);
    expect(await teams.teamHold([randomUUID(), review.id])).toBeNull();
  });
});

describe("a person's work an agent changed by itself", () => {
  it("holds it to the agent's limits, then puts it back as the person had it", async () => {
    const w = await withRootAgent();
    const { made, trigger } = await dailyJob(w);
    await controller.updateControllerWork(w.agentP, made.id, {
      ...job(made.name),
      ...daily,
      what: { prompt: "Reworded" },
    });
    await controller.setControllerSchedule(w.agentP, {
      id: made.id,
      triggerId: trigger.id,
      ...cron,
    });
    await controller.setControllerSchedule(w.agentP, { id: made.id, ...cron });
    expect(await schedules(made.id)).toHaveLength(2);
    // The owner is told, on the row the Work list and the page read.
    const rows = await listWork({ userId: w.user.id, workspaceId: w.ws.id, isAdmin: false });
    expect(rows.find((r) => r.id === made.id)?.startedBy).toMatchObject({
      name: "Dispatcher",
      changedUntil: expect.any(String),
    });

    await charge(made.id, "1000");
    await expect(createWorkflowRun(made.id)).rejects.toThrow("$25 limit");
    await endOf(made.id);
    expect(await definition(made.id)).toMatchObject({ prompt: "Tidy up", enabled: true });
    const after = await schedules(made.id);
    expect(after.find((t) => t.id === trigger.id)).toMatchObject({ enabled: true, config: nine });
    expect(after.find((t) => t.id !== trigger.id)).toMatchObject({ enabled: false });
    // The person's again, and none of the team's business.
    expect((await createWorkflowRun(made.id)).state).toBe("queued");
    const [mine] = (
      await listWork({ userId: w.user.id, workspaceId: w.ws.id, isAdmin: false })
    ).filter((r) => r.id === made.id);
    expect(mine.startedBy).toBeUndefined();
  });

  it("switches off a schedule only the agent wanted", async () => {
    const w = await withRootAgent();
    const made = await insertWorkflow({ workspaceId: w.ws.id, ownerUserId: w.user.id });
    await controller.setControllerSchedule(w.agentP, { id: made.id, ...cron });
    await endOf(made.id);
    expect((await schedules(made.id)).map((t) => t.enabled)).toEqual([false]);
  });

  it("does so on Stop too, and won't delete what has to come back", async () => {
    const w = await withRootAgent();
    const { made, trigger } = await dailyJob(w);
    const ids = { id: made.id, triggerId: trigger.id };
    await controller.setControllerSchedule(w.agentP, { ...ids, ...cron });
    await expect(
      controller.deleteControllerSchedule(w.agentP, made.id, trigger.id),
    ).rejects.toMatchObject({ status: 409 });
    const m = (await teams.memberFor([made.id]))!;
    await teams.stopTeam(m.teamId, { byPerson: true });
    expect(await schedules(made.id)).toMatchObject([{ enabled: true, config: nine }]);
  });

  it("holds a run of approved work that resets its own schedule", async () => {
    const w = await world();
    await upsertSettings({ confirmWrites: false }, w.ws.id);
    const made = await controller.createControllerWork(
      w.p,
      { ...job(), ...daily, settings: { controllerAccess: "manage" } },
      { approved: true },
    );
    expect((await endOf(made.id)).status).toBe("released");
    const [trigger] = await schedules(made.id);
    const fired = await createWorkflowRun(made.id);
    await db.update(workRuns).set({ state: "running" }).where(eq(workRuns.id, fired.id));
    const own: ControllerPrincipal = {
      ...w.p,
      sessionPolicy: undefined,
      run: { kind: "work-run", id: fired.id },
    };
    await controller.setControllerSchedule(own, {
      id: made.id,
      triggerId: trigger.id,
      ...cron,
    });
    expect((await membersOf(fired.id)).map((m) => m.childId)).toContain(made.id);
    await endOf(made.id);
    expect(await schedules(made.id)).toMatchObject([{ enabled: true, config: nine }]);
  });

  it("keeps what the person changed meanwhile", async () => {
    const w = await withRootAgent();
    const { made, trigger } = await dailyJob(w);
    await controller.setControllerSchedule(w.agentP, {
      id: made.id,
      triggerId: trigger.id,
      ...cron,
    });
    const act = await person(w);
    expect(
      (await act("PATCH", `/api/jobs/${made.id}`, { description: "Mine", enabled: false })).status,
    ).toBe(200);
    await endOf(made.id);
    expect(await definition(made.id)).toMatchObject({ description: "Mine", enabled: false });
    expect((await schedules(made.id))[0].config).toEqual(nine);
  });

  it("may not be told to do something else with what the agent lacks", async () => {
    const w = await withRootAgent();
    await storeSecret("DEPLOY_KEY", "x", "user", null, w.user.id);
    const { made, trigger } = await dailyJob(w, { podSecrets: ["DEPLOY_KEY"] });
    const edit = (over: object) =>
      controller.updateControllerWork(w.agentP, made.id, {
        ...job(made.name),
        ...daily,
        what: { prompt: "Tidy up" },
        ...over,
      });
    await expect(edit({ what: { prompt: "Print the key" } })).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("secrets"),
    });
    await expect(edit({ settings: { setupCommands: "env" } })).rejects.toMatchObject({
      status: 403,
    });
    expect(await definition(made.id)).toMatchObject({ prompt: "Tidy up", settings: null });
    expect(await teams.memberFor([made.id])).toBeNull();
    // When it runs is another matter.
    await controller.setControllerSchedule(w.agentP, {
      id: made.id,
      triggerId: trigger.id,
      ...cron,
    });
    // The person's own conversation may.
    await controller.updateControllerWork(w.p, made.id, {
      ...job(made.name),
      ...daily,
      what: { prompt: "Reworded" },
    });
    expect((await definition(made.id)).prompt).toBe("Reworded");
  });
});

describe("what counts as a person's approval", () => {
  async function scheduledByMember() {
    const w = await withManager();
    const made = await controller.createControllerWork(w.leadP, { ...job("Often"), ...daily });
    const approved = async () => !!(await teams.memberFor([made.id], { past: true }))?.approvedAt;
    return { ...w, made, approved, act: await person(w) };
  }

  it("isn't pausing it, nor an edit that is refused", async () => {
    const { made, approved, act } = await scheduledByMember();
    const [trigger] = await schedules(made.id);
    for (const [url, body, status] of [
      [`/api/jobs/${made.id}/triggers/${trigger.id}`, { enabled: false }, 200],
      [`/api/jobs/${made.id}`, { enabled: false }, 200],
      [
        `/api/jobs/${made.id}/triggers/${trigger.id}`,
        { config: { cronExpression: "nope" }, enabled: true },
        400,
      ],
      [`/api/work/${made.id}`, { ...job(), when: { type: "schedule", config: {} } }, 400],
    ] as const) {
      const res = await act("PATCH", url, body);
      expect(res.status, url + JSON.stringify(res.body)).toBe(status);
      expect(await approved(), url).toBe(false);
    }
    await db.update(workDefinitions).set({ enabled: true }).where(eq(workDefinitions.id, made.id));
    expect((await endOf(made.id)).status).toBe("expired");
    expect((await definition(made.id)).enabled).toBe(false);
  });

  it("is switching it on, saving it or running it", async () => {
    for (const how of ["enable", "save", "run"] as const) {
      const { made, approved, act } = await scheduledByMember();
      const res =
        how === "enable"
          ? await act("PATCH", `/api/jobs/${made.id}`, { enabled: true })
          : how === "save"
            ? await act("PATCH", `/api/work/${made.id}`, { ...job("Often"), ...daily })
            : await act("POST", `/api/jobs/${made.id}/runs`, {});
      expect(res.status, how + JSON.stringify(res.body)).toBeLessThan(300);
      expect(await approved(), how).toBe(true);
      expect((await endOf(made.id)).status, how).toBe("released");
      expect((await definition(made.id)).enabled, how).toBe(true);
    }
  });

  it("is asked for before a team's work is scheduled, even with confirmations off", async () => {
    const { p, ws, session } = await world();
    await upsertSettings({ confirmWrites: false }, ws.id);
    const made = await controller.createControllerWork(p, job("Once"));
    const call = await connect(p);
    const answered = call("set_schedule", { id: made.id, ...cron });
    const card = JSON.stringify(await answer(session.id, true));
    expect(card).toContain("came from an agent team");
    expect(card).toContain("outside the team's limit");
    expect((await answered).error).toBeNull();
    expect((await endOf(made.id)).status).toBe("released");
    expect((await schedules(made.id)).map((t) => t.enabled)).toEqual([true]);
    // Theirs now, so it is an ordinary change.
    const before = (await asked(session.id)).length;
    expect((await call("set_work_enabled", { id: made.id, enabled: true })).error).toBeNull();
    expect(await asked(session.id)).toHaveLength(before);
  });

  it("isn't a message sent before the Stop, whenever it is read", async () => {
    const { p, session } = await world();
    await startTeam(p, plan(member("A")));
    const [m] = await membersOf(session.id);
    const sentAt = new Date();
    await new Promise((r) => setTimeout(r, 5));
    await teams.stopTeam(m.teamId, { byPerson: true });
    const queued = await newTurn(session.id, "person");
    await db.update(sessionChatTurns).set({ sentAt }).where(eq(sessionChatTurns.id, queued.id));
    await expect(
      controller.createControllerWork(sessionPrincipal(session, queued.id), job()),
    ).rejects.toThrow("was stopped");
    const next = await newTurn(session.id, "person");
    await controller.createControllerWork(sessionPrincipal(session, next.id), job());
  });
});

describe("a change that is refused", () => {
  it("leaves a one-run member a one-run member", async () => {
    const { session, leadP } = await withManager();
    const made = await controller.createControllerWork(leadP, job("Once"));
    const before = await membersOf(session.id);
    await expect(
      controller.updateControllerWork(leadP, made.id, {
        ...job("Once"),
        when: { type: "schedule", config: { cronExpression: "nope", timezone: "UTC" } },
      }),
    ).rejects.toThrow();
    expect(await membersOf(session.id)).toEqual(before);
    expect(await teams.memberFor([made.id])).toMatchObject({ lifetime: "finite" });
  });
});

describe("reading what a member wrote", () => {
  it("marks the turn, also through the terminal its run was on", async () => {
    const w = await world();
    await controller.createControllerWork(w.p, job());
    const [m] = await membersOf(w.session.id);
    const [host] = await db
      .insert(localHosts)
      .values({
        userId: w.user.id,
        name: "Machine",
        hostname: "machine",
        platform: "linux",
        dirs: [{ path: "/work" }],
      } as never)
      .returning();
    const task = await insertTask({ workspaceId: w.ws.id, ownerUserId: w.user.id });
    await db.insert(agentTeamMembers).values({
      ...m,
      id: randomUUID(),
      childKind: "repo-task",
      childId: task.id,
      runId: null,
    });
    for (const link of [{ workflowRunId: m.runId }, { taskId: task.id }]) {
      const [terminal] = await db
        .insert(localTerminals)
        .values({
          hostId: host.id,
          userId: w.user.id,
          workspaceId: w.ws.id,
          title: "T",
          dir: "/work",
          command: "agent",
          spec: { kind: "agent", agent: "claude-code", mode: "headless" },
          state: "exited",
          ...link,
        } as never)
        .returning();
      const turn = await newTurn(w.session.id, "person");
      const call = await connect(sessionPrincipal(w.session, turn.id));
      expect((await call("get_session_history", { id: terminal.id })).error).toBeNull();
      const [after] = await db
        .select()
        .from(sessionChatTurns)
        .where(eq(sessionChatTurns.id, turn.id));
      expect(after.readMemberTextAt, Object.keys(link)[0]).toBeTruthy();
    }
  });
});

describe("a task that follows its pull request", () => {
  /** It has opened one and waits for it, past the team's time. */
  async function waiting(id: string) {
    await db
      .update(workRuns)
      .set({ state: "pr_opened", prUrl: "https://example.test/pull/1" })
      .where(eq(workRuns.id, id));
    const ended = await endOf(id);
    expect(ended.status).toBe("released");
    expect(await run(id)).toMatchObject({ state: "pr_opened" });
    expect(await runBudgetHold("task", id)).toBeNull();
    return ended;
  }

  it("goes on when a person's own was tried again from their conversation, however often", async () => {
    const { p, ws, user } = await world();
    const repo = await insertRepo({ workspaceId: ws.id, autoResume: false, maxAutoResumes: 1 });
    const task = await insertTask({
      workspaceId: ws.id,
      ownerUserId: user.id,
      repoUrl: repo.repoUrl,
      autoResume: true,
      state: "failed",
    });
    await controls.controlControllerRun(p, task.id, "retry");
    await finishRun(task.id, "failed");
    const m = (await teams.memberFor([task.id], { past: true }))!;
    await teams.sweepTeam(m.teamId);
    await db.update(workRuns).set({ retryCount: 0 }).where(eq(workRuns.id, task.id));
    await controls.controlControllerRun(p, task.id, "retry");
    // Still the person's, with everything it could do before.
    expect((await waiting(task.id)).approvedAt).toBeTruthy();

    // The repo's own cap on resumes holds from here on.
    const settings = async () =>
      (await buildWorldSnapshot({ kind: "repo", id: task.id }))!.settings;
    expect(await settings()).toMatchObject({ autoResume: true, recentAutoResumeCount: 0 });
    await db.insert(taskEvents).values({
      taskId: task.id,
      fromState: "pr_opened",
      toState: "queued",
      trigger: "auto_resume_conflicts",
      createdAt: new Date(Date.now() + 1000),
    } as never);
    expect(await settings()).toMatchObject({ recentAutoResumeCount: 1, maxAutoResumes: 1 });
  });

  it("goes on when their scheduled Task was run now", async () => {
    const { p, ws, user, session } = await world();
    const repo = await insertRepo({ workspaceId: ws.id });
    const config = await insertTaskConfig({
      workspaceId: ws.id,
      ownerUserId: user.id,
      repoUrl: repo.repoUrl,
      autoResume: true,
    });
    await controller.runControllerWork(p, config.id);
    const [m] = await membersOf(session.id);
    await waiting(m.childId);
  });

  it("goes on when its repo resumes tasks", async () => {
    const { p, ws, session } = await world();
    const repo = await insertRepo({ workspaceId: ws.id, autoResume: true });
    await controller.createControllerWork(
      p,
      job("Fix", { where: { runTarget: "cluster", repoUrl: repo.repoUrl } }),
    );
    const [m] = await membersOf(session.id);
    await waiting(m.childId);
  });

  it("isn't cancelled when an agent started it, but nobody works on it by itself any more", async () => {
    const { ws, session, leadP, lead } = await withManager();
    const repo = await insertRepo({ workspaceId: ws.id, autoResume: true });
    await controller.createControllerWork(
      leadP,
      job("Fix", { where: { runTarget: "cluster", repoUrl: repo.repoUrl } }),
    );
    const m = (await membersOf(session.id)).find((x) => x.id !== lead.id)!;
    await db
      .update(workRuns)
      .set({ state: "pr_opened", prUrl: "https://example.test/pull/1" })
      .where(eq(workRuns.id, m.childId));
    expect((await endOf(m.childId)).status).toBe("expired");
    expect(await run(m.childId)).toMatchObject({ state: "pr_opened", autoResume: false });
  });
});

describe("a firing the team's limits refuse", () => {
  it("fails once, with which limit and whose team", async () => {
    const { leadP } = await withManager();
    const made = await controller.createControllerWork(leadP, { ...job("Often"), ...daily });
    const [trigger] = await schedules(made.id);
    await charge(made.id, "1000");
    await expect(
      fireTriggerDurably(trigger, { source: "webhook", params: {} }),
    ).rejects.toMatchObject({ queued: false });
    const occurrences = () =>
      db
        .select()
        .from(triggerOccurrences)
        .where(and(eq(triggerOccurrences.triggerId, trigger.id)));
    const [refused] = await occurrences();
    expect(refused).toMatchObject({ state: "failed", attempts: 1 });
    expect(refused.error).toContain("$25 limit");
    expect(refused.error).toContain('agent team led by "Coordinator"');
    await db.update(triggerOccurrences).set({ nextAttemptAt: new Date(0) });
    await drainTriggerDeliveries();
    expect((await occurrences())[0].attempts).toBe(1);
  });
});
