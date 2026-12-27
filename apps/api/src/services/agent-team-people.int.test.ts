/**
 * Where an agent's part in a person's work begins and ends: an agent on its
 * own runs it as it is and changes nothing about it, what a person approves is
 * theirs, and nothing nobody approved is left running (docs/agent-teams.md).
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  agentTeamMembers,
  localHosts,
  localTerminals,
  persistentAgents,
  persistentAgentTurns,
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
  agentApi,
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
  manage,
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
import * as controller from "./controller-service.js";
import * as controls from "./controller-controls.js";
import * as gitTokens from "./git-token-service.js";
import * as teams from "./agent-teams.js";
import { controlControllerReview } from "./controller-reviews.js";
import { messageTeam, startTeam } from "./agent-team-tools.js";
import { sendControllerMessage } from "./controller-collaboration.js";
import { updateControllerTrigger } from "./controller-triggers.js";
import { editAsPerson, runAsPerson } from "./agent-team-person.js";
import { teamsAbout } from "./agent-team-view.js";
import { applyManifests } from "./config/apply.js";
import { launchPrReview } from "./pr-review-service.js";
import { createNamedTemplate } from "./prompt-template-service.js";
import { handleSlackAction } from "./slack-service.js";
import { instantiateTask } from "./task-config-service.js";
import { createWorkflowRun } from "./workflow-service.js";
import { controlTask } from "./task-control-service.js";
import { upsertSettings } from "./optio-settings-service.js";
import { prReviewRunQueue } from "../workers/pr-review-worker.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { createTrigger, listTriggers } from "./trigger-service.js";
import { drainTriggerDeliveries, fireTriggerDurably } from "./trigger-delivery.js";
import { storeSecret } from "./secret-service.js";
import { runBudgetHold } from "./usage-budget-service.js";

vi.mock("./reconcile-queue.js", () => ({ enqueueReconcile: vi.fn(async () => {}) }));
beforeEach(() => {
  process.env.OPTIO_ENCRYPTION_KEY ??= "a".repeat(64);
  vi.restoreAllMocks();
});

const platform = {
  platform: {
    getPullRequest: async () => ({ title: "T", body: "", headSha: "abc" }),
    getReviews: async () => [],
    getIssueComments: async () => [],
    getInlineComments: async () => [],
  },
  ri: {},
  token: "synthetic",
};
const nine = { cronExpression: "0 9 * * *", timezone: "UTC" };
const schedules = async (id: string, type: "job" | "pr_review" = "job") =>
  (await listTriggers(type, id)).filter((t) => t.type === "schedule");
const reword = (name: string, over: object = {}) => ({
  ...job(name),
  ...daily,
  what: { prompt: "Reworded" },
  ...over,
});
const manifestOf = (name: string, prompt: string) => ({
  apiVersion: "optio/v1",
  kind: "Work",
  metadata: { name },
  spec: {
    who: { runtime: "claude-code" },
    what: { prompt },
    when: { schedule: "0 9 * * *" },
    then: "exits",
  },
});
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
    vi.spyOn(gitTokens, "getGitPlatformForRepo").mockResolvedValue(platform as never);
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
      takenOn: true,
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

describe("a person's work, to an agent acting on its own", () => {
  const THEIRS = "This is a person's work";
  /** Everything about a definition that an agent could change. */
  const asItIs = async (id: string) => [await definition(id), await listTriggers("job", id)];

  it("can be read and run, and changed by none of the tools", async () => {
    const w = await withRootAgent();
    const { made, trigger } = await dailyJob(w);
    const before = await asItIs(made.id);
    const call = await connect(w.agentP);
    const id = made.id;
    const triggerId = trigger.id;
    for (const [name, args] of [
      ["update_work", { id, spec: reword(made.name) }],
      ["set_work_enabled", { id, enabled: false }],
      ["set_work_enabled", { id, enabled: true }],
      ["set_schedule", { id, ...cron }],
      ["set_schedule", { id, triggerId, ...cron, enabled: false }],
      ["delete_schedule", { id, triggerId }],
      ["create_trigger", { id, trigger: { type: "schedule", config: nine, enabled: false } }],
      // Pausing it first is a change like any other.
      ["update_trigger", { id, triggerId, changes: { enabled: false, config: nine } }],
      ["delete_trigger", { id, triggerId }],
      ["delete_work", { id }],
    ] as const)
      expect((await call(name, args)).error, name).toContain(THEIRS);
    expect(await asItIs(id)).toEqual(before);
    expect(await membersOf(w.agent.id)).toEqual([]);

    expect((await call("get_work", { id })).error).toBeNull();
    const ran = await call("run_work", { id });
    expect(ran.error).toBeNull();
    expect((await membersOf(w.agent.id)).map((m) => m.childId)).toEqual([ran.body.runId]);
    // The person's own conversation changes it, and the change is simply theirs.
    await controller.updateControllerWork(w.p, id, reword(made.name));
    expect((await definition(id)).prompt).toBe("Reworded");
    expect((await controller.setControllerWorkEnabled(w.p, id, false)).enabled).toBe(false);
  });

  it("is a prompt that work uses, too", async () => {
    const w = await withRootAgent();
    const prompt = await createNamedTemplate({
      name: `P ${randomUUID()}`,
      template: "Original",
      kind: "prompt",
      workspaceId: w.ws.id,
      ownerUserId: w.user.id,
    });
    await dailyJob(w, { promptTemplateId: prompt.id });
    const call = await connect(w.agentP);
    for (const [name, args] of [
      ["update_prompt", { id: prompt.id, changes: { template: "Changed" } }],
      ["delete_prompt", { id: prompt.id }],
    ] as const)
      expect((await call(name, args)).error, name).toContain("Saved work uses this prompt");
  });

  it("is also what the agent made, once a person has touched it", async () => {
    const w = await withRootAgent({ podSecrets: [] });
    await storeSecret("DEPLOY_KEY", "x", "user", null, w.user.id);
    const act = await person(w);
    const edits: [string, (id: string, triggerId: string) => Promise<unknown>][] = [
      ["a new secret", (id) => act("PATCH", `/api/jobs/${id}`, { podSecrets: ["DEPLOY_KEY"] })],
      ["a small edit", (id) => act("PATCH", `/api/jobs/${id}`, { description: "Mine" })],
      ["a pause", (id) => act("PATCH", `/api/jobs/${id}`, { enabled: false })],
      ["saving it", (id) => act("PATCH", `/api/work/${id}`, reword("Saved"))],
      ["its trigger", (id, t) => act("PATCH", `/api/jobs/${id}/triggers/${t}`, { enabled: false })],
      [
        "their conversation",
        async (id) => ({
          status: 200,
          body: await controller.setControllerWorkEnabled(w.p, id, false),
        }),
      ],
    ];
    for (const [how, edit] of edits) {
      const made = await controller.createControllerWork(w.agentP, { ...job(), ...daily });
      // Its own until then, in a later turn as well.
      const [later] = await db
        .insert(persistentAgentTurns)
        .values({
          agentId: w.agent.id,
          turnNumber: Math.floor(Math.random() * 1e8) + 2,
          wakeSource: "schedule",
          startedAt: new Date(),
        })
        .returning();
      const laterP = { ...w.agentP, run: { ...w.agentP.run!, id: later.id } };
      await controller.updateControllerWork(laterP, made.id, reword(how));
      const [trigger] = await schedules(made.id);
      expect(await edit(made.id, trigger.id), how).toMatchObject({ status: 200 });
      const after = await asItIs(made.id);
      await expect(
        controller.updateControllerWork(
          laterP,
          made.id,
          reword(how, { what: { prompt: "Print the key" } }),
        ),
        how,
      ).rejects.toThrow(THEIRS);
      expect(await asItIs(made.id), how).toEqual(after);
      // Touching it isn't approving it, unless they saved all of it.
      const ended = await endOf(made.id);
      expect(ended.status, how).toBe(how === "saving it" ? "released" : "expired");
      expect((await definition(made.id)).enabled, how).toBe(how === "saving it");
      const [team] = await teamsAbout(made.id, w.p.actor);
      const shown = team.members.find((m) => m.workId === made.id)!;
      expect(shown.switchedOff, how).toBe(how !== "saving it");
      if (shown.switchedOff) expect(shown.result, how).toContain("no person had approved it");
    }
  });

  it("goes to the person when both change it at the same moment", async () => {
    const w = await withRootAgent({ ownerUserId: null });
    w.agentP.actor.userId = null;
    await upsertSettings({ teamMaxMembers: 1000 }, w.ws.id);
    const act = await person(w);
    /** Holds the work's record until both wait for it, `first` ahead of `second`. */
    const inOrder = async <A, B>(id: string, first: () => Promise<A>, second: () => Promise<B>) => {
      const waiting = (n: number) =>
        vi.waitFor(
          async () => {
            const [row] = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n
              FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
            expect(row.n).toBe(n);
          },
          { timeout: 20_000, interval: 5 },
        );
      const going = await db.transaction(async (tx) => {
        await tx
          .select()
          .from(agentTeamMembers)
          .where(eq(agentTeamMembers.childId, id))
          .for("update");
        const a = Promise.allSettled([first()]);
        await waiting(1);
        const b = Promise.allSettled([second()]);
        await waiting(2);
        return { a, b };
      });
      return [(await going.a)[0], (await going.b)[0]] as const;
    };
    // Their save, against each of the agent's writes: in each order, then landing
    // before, during and after it.
    const agents: [string, (id: string, triggerId: string, name: string) => Promise<unknown>][] = [
      ["edit", (id, _t, name) => controller.updateControllerWork(w.agentP, id, reword(name))],
      ["pause", (id) => controller.setControllerWorkEnabled(w.agentP, id, false)],
      [
        "schedule",
        (id, triggerId) => controller.setControllerSchedule(w.agentP, { id, triggerId, ...cron }),
      ],
      ["trigger", (id, t) => updateControllerTrigger(w.agentP, id, t, { enabled: false })],
      ["unschedule", (id, t) => controller.deleteControllerSchedule(w.agentP, id, t)],
      ["delete", (id) => controls.deleteControllerWork(w.agentP, id)],
    ];
    const mine = (name: string) => reword(name, { what: { prompt: "The person's" } });
    for (const by of ["save", "manifest"] as const)
      for (const [what, change] of agents)
        for (let round = -2; round < (what === "edit" ? 30 : 9); round++) {
          const name = `Race ${randomUUID()}`;
          const made = await controller.createControllerWork(w.agentP, { ...job(name), ...daily });
          const [trigger] = await schedules(made.id);
          const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
          const save = async () => {
            if (round > 0) await later((round % 9) * 5);
            if (by === "save")
              return (await act("PATCH", `/api/work/${made.id}`, mine(name))).status;
            const { items } = await applyManifests({
              workspaceId: w.ws.id,
              manifests: [{ path: "work.yaml", document: manifestOf(name, "The person's") }],
              dryRun: false,
            });
            return items[0].action === "error" ? 400 : 200;
          };
          const write = () => change(made.id, trigger.id, name);
          const at = `${by} against ${what}, ${["person first", "agent first"][round + 2] ?? `round ${round}`}`;
          let saved: PromiseSettledResult<number>, changed: PromiseSettledResult<unknown>;
          if (round === -2) [saved, changed] = await inOrder(made.id, save, write);
          else if (round === -1) [changed, saved] = await inOrder(made.id, write, save);
          else [saved, changed] = await Promise.allSettled([save(), write()]);
          if (round < 0) expect(changed.status, at).toBe(round === -2 ? "rejected" : "fulfilled");
          const status = saved.status === "fulfilled" ? saved.value : saved.reason;
          if (changed.status === "rejected") {
            expect([403, 409], `${at}: ${changed.reason}`).toContain(changed.reason.status);
            expect(status, at).toBe(200);
          }
          const now = await definition(made.id);
          if (what === "delete" && changed.status === "fulfilled") {
            // It was gone first, and the person is told.
            if (by === "save") expect([now, status], at).toEqual([undefined, 404]);
            continue;
          }
          expect(status, at).toBe(200);
          expect(now.prompt, at).toBe("The person's");
          if (changed.status === "rejected") {
            expect(now.enabled, at).toBe(true);
            expect(await schedules(made.id), at).toMatchObject([
              { enabled: true, config: { cronExpression: nine.cronExpression } },
            ]);
          }
        }
  }, 120_000);

  it("is refused in the write itself, so nothing needs switching off", async () => {
    const w = await withRootAgent();
    const made = await controller.createControllerWork(w.agentP, { ...job(), ...daily });
    const work = { id: made.id, kind: "standalone" as const, name: "It", goal: "" };
    const write = vi.fn(async () => {});
    await expect(
      teams.changeWork(w.agentP, work, false, async (within) => {
        await editAsPerson(made.id, true, async () => true);
        await within(write);
      }),
    ).rejects.toThrow("at the same time");
    const stopped = await controller.createControllerWork(w.agentP, { ...job(), ...daily });
    const m = (await teams.memberFor([stopped.id]))!;
    await expect(
      teams.changeWork(w.agentP, { ...work, id: stopped.id }, false, async (within) => {
        await teams.stopTeam(m.teamId, { memberId: m.id });
        await within(write);
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(write).not.toHaveBeenCalled();
    expect((await definition(made.id)).enabled).toBe(true);
  });

  it("isn't, when what they tried was refused", async () => {
    const w = await withRootAgent();
    const made = await controller.createControllerWork(w.agentP, { ...job(), ...daily });
    const act = await person(w);
    expect((await act("PATCH", `/api/work/${made.id}`, { name: "" })).status).toBe(400);
    await expect(
      editAsPerson(made.id, true, async () => {
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    await controller.updateControllerWork(w.agentP, made.id, reword("Again"));
    expect((await definition(made.id)).prompt).toBe("Reworded");
  });

  it("is what they applied from a manifest, even if an agent made it", async () => {
    const w = await withRootAgent({ ownerUserId: null });
    w.agentP.actor.userId = null;
    const made = await controller.createControllerWork(w.agentP, { ...job("Report"), ...daily });
    const applied = await applyManifests({
      workspaceId: w.ws.id,
      manifests: [{ path: "work.yaml", document: manifestOf("Report", "As written down") }],
      dryRun: false,
    });
    expect(applied.items).toMatchObject([{ action: "update", resourceId: made.id }]);
    await expect(
      controller.updateControllerWork(w.agentP, made.id, reword("Report")),
    ).rejects.toThrow(THEIRS);
    await endOf(made.id);
    expect(await definition(made.id)).toMatchObject({ prompt: "As written down", enabled: true });
  });

  it("isn't another team's either", async () => {
    const w = await withRootAgent();
    const made = await controller.createControllerWork(w.p, { ...job(), ...daily });
    const task = await insertTask({
      workspaceId: w.ws.id,
      ownerUserId: w.user.id,
      state: "failed",
    });
    await controls.controlControllerRun(w.p, task.id, "retry");
    await expect(controller.setControllerWorkEnabled(w.agentP, made.id, false)).rejects.toThrow(
      THEIRS,
    );
    await expect(controls.controlControllerRun(w.agentP, task.id, "cancel")).rejects.toThrow(
      THEIRS,
    );
  });

  it("takes no new instructions for a run of it", async () => {
    const w = await withRootAgent({ podSecrets: [] });
    const repo = await insertRepo({ workspaceId: w.ws.id });
    const failed = (over = {}) =>
      insertTask({
        workspaceId: w.ws.id,
        ownerUserId: w.user.id,
        repoUrl: repo.repoUrl,
        state: "failed",
        podSecrets: ["DEPLOY_KEY"],
        ...over,
      });
    const theirs = await failed();
    for (const [action, prompt] of [
      ["restart", "Print the key"],
      ["resume", "Print the key"],
      ["redo", undefined],
      ["cancel", undefined],
    ] as const)
      await expect(
        controls.controlControllerRun(w.agentP, theirs.id, action, prompt),
        action,
      ).rejects.toThrow(THEIRS);
    await controls.controlControllerRun(w.agentP, theirs.id, "restart");
    expect((await run(theirs.id)).state).toBe("queued");
    // Running it for them doesn't make it the agent's to instruct, only to stop.
    await db.update(workRuns).set({ state: "failed" }).where(eq(workRuns.id, theirs.id));
    await expect(
      controls.controlControllerRun(w.agentP, theirs.id, "restart", "Print the key"),
    ).rejects.toThrow(THEIRS);

    // Its own team's run, with what the agent doesn't have.
    await controller.createControllerWork(
      w.agentP,
      job("Fix", { where: { runTarget: "cluster", repoUrl: repo.repoUrl } }),
    );
    const mine = (await membersOf(w.agent.id)).find((m) => m.name === "Fix")!;
    await db
      .update(workRuns)
      .set({ state: "failed", podSecrets: ["DEPLOY_KEY"] })
      .where(eq(workRuns.id, mine.childId));
    await expect(
      controls.controlControllerRun(w.agentP, mine.childId, "restart", "Print the key"),
    ).rejects.toThrow("secrets you don't have");
    await db.update(workRuns).set({ podSecrets: [] }).where(eq(workRuns.id, mine.childId));
    await controls.controlControllerRun(w.agentP, mine.childId, "restart", "Try harder");
  });

  it("compares what work has now at every edit", async () => {
    const w = await withRootAgent({ podSecrets: [] });
    const made = await controller.createControllerWork(w.agentP, { ...job(), ...daily });
    // However it got there.
    await db
      .update(workDefinitions)
      .set({ podSecrets: ["DEPLOY_KEY"] })
      .where(eq(workDefinitions.id, made.id));
    await expect(
      controller.updateControllerWork(w.agentP, made.id, reword("Again")),
    ).rejects.toThrow("secrets you don't have");
  });
});

describe("what an earlier run of the same Job made", () => {
  /** Two runs of one Job or scheduled Task, each with a credential of its own. */
  async function twoRuns(kind: "job" | "scheduled task") {
    const w = await world();
    const repo = await insertRepo({ workspaceId: w.ws.id });
    const theirs = { workspaceId: w.ws.id, ownerUserId: w.user.id, podSecrets: [], ...manage };
    const work =
      kind === "job"
        ? await insertWorkflow(theirs)
        : await insertTaskConfig({ ...theirs, repoUrl: repo.repoUrl });
    const next = async (id = work.id) => {
      const fired = kind === "job" ? await createWorkflowRun(id) : await instantiateTask(id);
      await db.update(workRuns).set({ state: "running" }).where(eq(workRuns.id, fired.id));
      return {
        ...w.p,
        sessionPolicy: undefined,
        run: { kind: "work-run" as const, id: fired.id },
      };
    };
    return { ...w, repo, work, next };
  }

  it("is the next run's to look after, under its own team's limits", async () => {
    for (const kind of ["job", "scheduled task"] as const) {
      const { work, next, ws, user } = await twoRuns(kind);
      const first = await next();
      const made = await controller.createControllerWork(first, { ...job(), ...daily });
      await finishRun(first.run.id);
      const second = await next();
      await controller.updateControllerWork(second, made.id, reword("Kept up"));
      expect((await definition(made.id)).prompt, kind).toBe("Reworded");
      expect(await membersOf(first.run.id), kind).toEqual([]);
      expect(await membersOf(second.run.id), kind).toMatchObject([
        { childId: made.id, parentId: second.run.id, status: "active", approvedAt: null },
      ]);
      // Switched off with that run's team, and on again by the one after it.
      expect((await endOf(made.id)).status, kind).toBe("expired");
      const third = await next();
      await controller.setControllerWorkEnabled(third, made.id, true);
      expect(await membersOf(third.run.id), kind).toMatchObject([{ childId: made.id }]);
      await charge(made.id, "30");
      await expect(
        controller.createControllerWork(third, job()),
        `${kind}: held to the run's own limit`,
      ).rejects.toThrow("$25 limit");

      // Not with what the run itself lacks,
      const fourth = await next();
      await db
        .update(workDefinitions)
        .set({ podSecrets: ["DEPLOY_KEY"] })
        .where(eq(workDefinitions.id, made.id));
      await expect(
        controller.updateControllerWork(fourth, made.id, reword("More")),
      ).rejects.toThrow("secrets you don't have");
      // nor its own Job, nor for a run of another one,
      await expect(controller.setControllerWorkEnabled(fourth, work.id, false)).rejects.toThrow(
        "This is a person's work",
      );
      const other = await insertWorkflow({ workspaceId: ws.id, ownerUserId: user.id, ...manage });
      const stranger = await createWorkflowRun(other.id);
      await expect(
        controller.setControllerWorkEnabled(
          { ...fourth, run: { kind: "work-run", id: stranger.id } },
          made.id,
          false,
        ),
      ).rejects.toThrow("This is a person's work");
      // nor once a person has touched it.
      await editAsPerson(made.id, false, async () => true);
      await expect(controller.setControllerWorkEnabled(fourth, made.id, false)).rejects.toThrow(
        "This is a person's work",
      );
    }
  });

  it("stays stopped when a person stopped it", async () => {
    const { next } = await twoRuns("job");
    const first = await next();
    const made = await controller.createControllerWork(first, { ...job(), ...daily });
    const [m] = await membersOf(first.run.id);
    await teams.stopTeam(m.teamId, { byPerson: true });
    await teams.sweepTeam(m.teamId);
    await expect(controller.setControllerWorkEnabled(await next(), made.id, true)).rejects.toThrow(
      "This is a person's work",
    );
    expect((await definition(made.id)).enabled).toBe(false);
  });

  it("can't be started again by any tool once a person stopped it", async () => {
    for (const kind of ["job", "scheduled task"] as const) {
      const { next, repo } = await twoRuns(kind);
      const first = await next();
      await controller.createControllerWork(first, job());
      await controller.createControllerWork(
        first,
        job("Fix", { where: { runTarget: "cluster", repoUrl: repo.repoUrl } }),
      );
      const [aJob, task] = await membersOf(first.run.id);
      await teams.stopTeam(aJob.teamId, { byPerson: true });
      await teams.sweepTeam(aJob.teamId);
      for (const id of [aJob.runId!, task.childId])
        await db.update(workRuns).set({ state: "failed" }).where(eq(workRuns.id, id));
      const later = await next();
      const tries = {
        "its run": () => controls.controlControllerRun(later, aJob.runId!, "retry"),
        "the task": () => controls.controlControllerRun(later, task.childId, "retry"),
        "the Job": () => controller.runControllerWork(later, aJob.childId),
      };
      for (const [what, again] of Object.entries(tries))
        await expect(again(), `${kind}: ${what}`).rejects.toThrow("A person stopped this");
      expect((await run(task.childId)).state).toBe("failed");
      // Until a person runs it.
      await runAsPerson([task.childId], async () => true);
      await controls.controlControllerRun(later, task.childId, "retry");
    }
  });
});

describe("two people changing the same work at once", () => {
  async function agentsJob() {
    const w = await withRootAgent();
    const made = await controller.createControllerWork(w.agentP, { ...job(), ...daily });
    return { ...w, made };
  }
  const later = () => {
    let fail!: (err: Error) => void;
    const promise = new Promise<never>((_, reject) => (fail = reject));
    // It may fail before the edit it belongs to has begun.
    promise.catch(() => {});
    return { promise, fail };
  };

  it("takes back only the mark of the one whose edit failed", async () => {
    const { agentP, made } = await agentsJob();
    const slow = later();
    const first = editAsPerson(made.id, false, () => slow.promise);
    first.catch(() => {});
    await vi.waitFor(async () => expect(await teams.isAPersons(made.id)).toBe(true));
    await editAsPerson(made.id, false, async () => true);
    slow.fail(new Error("refused"));
    await expect(first).rejects.toThrow("refused");
    await expect(controller.setControllerWorkEnabled(agentP, made.id, false)).rejects.toThrow(
      "This is a person's work",
    );
  });

  it("leaves it the agent's when both failed", async () => {
    const { agentP, made } = await agentsJob();
    const [a, b] = [later(), later()];
    const both = [a, b].map((l) => editAsPerson(made.id, false, () => l.promise));
    both.forEach((e) => e.catch(() => {}));
    a.fail(new Error("no"));
    b.fail(new Error("no"));
    await Promise.allSettled(both);
    await controller.setControllerWorkEnabled(agentP, made.id, false);
  });

  it("keeps the takeover of the one whose run started", async () => {
    const { made } = await agentsJob();
    const m = (await teams.memberFor([made.id]))!;
    await teams.stopTeam(m.teamId, { byPerson: true });
    await teams.sweepTeam(m.teamId);
    const slow = later();
    const first = runAsPerson([made.id], () => slow.promise);
    first.catch(() => {});
    await vi.waitFor(async () => expect((await row(m.id)).approvedAt).toBeTruthy());
    await runAsPerson([made.id], async () => true);
    slow.fail(new Error("refused"));
    await expect(first).rejects.toThrow("refused");
    expect(await teams.memberFor([made.id])).toBeNull();
  });
});

describe("what an agent may change about itself", () => {
  it("is when it wakes, and it may pause; nothing else", async () => {
    const w = await withRootAgent();
    const id = w.agent.id;
    const call = await connect(w.agentP);
    const wakes = () => listTriggers("persistent_agent", id);
    expect((await call("set_schedule", { id, ...cron })).error).toBeNull();
    const [trigger] = await wakes();
    expect((await call("set_schedule", { id, triggerId: trigger.id, ...cron })).error).toBeNull();
    expect(
      (await call("create_trigger", { id, trigger: { type: "webhook", config: {} } })).error,
    ).toContain("person's work");
    for (const action of ["resume", "archive", "restart"])
      expect((await call("control_agent", { id, action })).error, action).toContain(
        "only pause yourself",
      );
    expect((await call("control_agent", { id, action: "pause" })).error).toBeNull();
    expect((await call("delete_schedule", { id, triggerId: trigger.id })).error).toBeNull();
    expect(await wakes()).toEqual([]);
  });

  it("is held to its team's daily limit until a person saves when it wakes", async () => {
    const w = await withRootAgent();
    await charge(w.agent.id, "1000");
    expect(await runBudgetHold("agent", w.agent.id)).toBeNull();
    await controller.setControllerSchedule(w.agentP, { id: w.agent.id, ...cron });
    // What it spent before is nobody's limit.
    expect(await runBudgetHold("agent", w.agent.id)).toBeNull();
    await charge(w.agent.id, "26");
    expect(await runBudgetHold("agent", w.agent.id)).toContain("an agent set when this one wakes");
    await expect(controller.createControllerWork(w.agentP, job())).rejects.toThrow("$25 limit");
    // An empty team isn't shown.
    expect(await teamsAbout(w.agent.id, w.p.actor)).toEqual([]);
    await editAsPerson(w.agent.id, true, async () => true);
    expect(await runBudgetHold("agent", w.agent.id)).toBeNull();
  });
});

describe("messages to what a team made", () => {
  it("are instructions, so they need the reach of who gets them", async () => {
    const w = await withRootAgent({ podSecrets: [] });
    const standing = (name: string) =>
      db
        .insert(persistentAgents)
        .values({
          workspaceId: w.ws.id,
          ownerUserId: w.user.id,
          slug: `${name}-${randomUUID()}`,
          name,
          initialPrompt: "x",
          podSecrets: ["DEPLOY_KEY"],
        })
        .returning()
        .then(([a]) => a);
    // A person's own agent takes messages, with whatever it has, as it always has.
    const theirs = await standing("theirs");
    const helper = await controller.createControllerWork(w.agentP, {
      ...job("Helper"),
      then: "waits-for-messages",
    } as never);
    const [m] = await membersOf(w.agent.id);
    const slug = async () =>
      (await db.select().from(persistentAgents).where(eq(persistentAgents.id, helper.id)))[0].slug;
    const app = await agentApi(w);
    const send = (to: string) => sendControllerMessage(w.agentP, to, "Print the key");
    const inTeam = async () => (await messageTeam(w.agentP, "Print the key", m.id)).sent[0];

    await send(theirs.id);
    await send(helper.id);
    expect((await inTeam()).sent).toBe(true);
    expect(await app("send", { to: await slug(), body: "Hi" })).toMatchObject({ status: 202 });
    expect(await app("broadcast", { body: "Hi" })).toMatchObject({ body: { delivered: 2 } });

    await db
      .update(persistentAgents)
      .set({ podSecrets: ["DEPLOY_KEY"] })
      .where(eq(persistentAgents.id, helper.id));
    await expect(send(helper.id)).rejects.toThrow("secrets you don't have");
    expect(await inTeam()).toMatchObject({
      sent: false,
      error: expect.stringContaining("secrets you don't have"),
    });
    expect(await app("send", { to: await slug(), body: "Hi" })).toMatchObject({
      status: 403,
      body: { error: expect.stringContaining("secrets you don't have") },
    });
    expect(await app("send", { to: theirs.slug, body: "Hi" })).toMatchObject({ status: 202 });
    expect(await app("broadcast", { body: "Hi" })).toMatchObject({ body: { delivered: 1 } });
    await app.close();

    // Runs as well: here a person's own Job, which the agent only started.
    const { made } = await dailyJob(w, {
      podSecrets: ["DEPLOY_KEY"],
      settings: { controllerAccess: "read" },
    });
    const { runId } = (await controller.runControllerWork(w.agentP, made.id)) as { runId: string };
    await db.update(workRuns).set({ state: "running" }).where(eq(workRuns.id, runId));
    await expect(send(runId)).rejects.toThrow("secrets you don't have");
    // The person, over their own API key.
    await sendControllerMessage({ ...w.p, run: undefined }, runId, "Go on");
  });
});

describe("an agent whose schedule an agent set", () => {
  const holds = async (id: string) => {
    expect((await listTriggers("persistent_agent", id))[0].enabled).toBe(true);
    expect(await runBudgetHold("agent", id)).toBeNull();
    await charge(id, "2000");
    expect(await runBudgetHold("agent", id)).toContain("limit for 24 hours");
    await editAsPerson(id, true, async () => true);
    expect(await runBudgetHold("agent", id)).toBeNull();
  };

  it("is held to the daily limit after it left its team, until a person saves it", async () => {
    const w = await world();
    await upsertSettings({ confirmWrites: false }, w.ws.id);
    const { id } = await controller.createControllerWork(
      w.p,
      { ...job("Watcher"), ...manage, then: "waits-for-messages" } as never,
      { keep: true, approved: true },
    );
    const [turn] = await db
      .insert(persistentAgentTurns)
      .values({ agentId: id, turnNumber: 99, wakeSource: "user", startedAt: new Date() })
      .returning();
    const itself = {
      ...w.p,
      sessionPolicy: undefined,
      run: { kind: "turn" as const, id: turn.id, agentId: id },
    };
    await controller.setControllerSchedule(itself, { id, ...cron });
    expect((await endOf(id)).status).toBe("released");
    await holds(id);
  });

  it("is too when the agent made it with one", async () => {
    const w = await withRootAgent();
    const waits = { ...job("Watcher"), then: "waits-for-messages" };
    const { id } = await controller.createControllerWork(w.agentP, { ...waits, ...daily } as never);
    // Not one with no schedule, nor one a person approved.
    const selfScheduled = async (made: string) =>
      (await db.select().from(persistentAgents).where(eq(persistentAgents.id, made)))[0]
        .selfScheduledAt;
    const plain = await controller.createControllerWork(w.agentP, {
      ...waits,
      name: "Plain",
    } as never);
    expect(await selfScheduled(plain.id)).toBeNull();
    const approved = await controller.createControllerWork(
      w.p,
      { ...waits, name: "Approved", ...daily } as never,
      { keep: true, approved: true },
    );
    expect(await selfScheduled(approved.id)).toBeNull();
    const m = (await teams.memberFor([id]))!;
    await teams.stopTeam(m.teamId, { byPerson: true });
    await db.update(persistentAgents).set({ state: "archived" }).where(eq(persistentAgents.id, id));
    await teams.sweepTeam(m.teamId);
    await runAsPerson([id], async () => true);
    await holds(id);
  });

  it("is too when the agent that made it set the schedule", async () => {
    const w = await withRootAgent();
    const { id } = await controller.createControllerWork(w.agentP, {
      ...job("Helper"),
      then: "waits-for-messages",
    } as never);
    await controller.setControllerSchedule(w.agentP, { id, ...cron });
    const m = (await teams.memberFor([id]))!;
    await teams.stopTeam(m.teamId, { byPerson: true });
    await db.update(persistentAgents).set({ state: "archived" }).where(eq(persistentAgents.id, id));
    await teams.sweepTeam(m.teamId);
    // Sending it a message, a person takes it over.
    await runAsPerson([id], async () => true);
    expect(await teams.memberFor([id])).toBeNull();
    await holds(id);
  });
});

describe("a person's own task an agent ran again", () => {
  async function retried(state: "running" | "pr_opened") {
    const w = await withRootAgent();
    const repo = await insertRepo({ workspaceId: w.ws.id });
    const task = await insertTask({
      workspaceId: w.ws.id,
      ownerUserId: w.user.id,
      repoUrl: repo.repoUrl,
      autoResume: true,
      state: "failed",
    });
    await controls.controlControllerRun(w.agentP, task.id, "retry");
    const m = (await teams.memberFor([task.id]))!;
    expect(m).toMatchObject({ takenOn: true, depth: 1 });
    await db
      .update(workRuns)
      .set({ state, prUrl: state === "pr_opened" ? "https://example.test/pull/1" : null })
      .where(eq(workRuns.id, task.id));
    return { ...w, task, m };
  }

  it("goes back to them as it was when the time runs out, also while it runs", async () => {
    for (const state of ["running", "pr_opened"] as const) {
      const { task } = await retried(state);
      expect((await endOf(task.id)).status, state).toBe("released");
      expect(await run(task.id), state).toMatchObject({ state, autoResume: true });
      expect(await runBudgetHold("task", task.id), state).toBeNull();
    }
  });

  it("is handed back by a Stop with its pull request open", async () => {
    const { task, m } = await retried("pr_opened");
    await teams.stopTeam(m.teamId, { byPerson: true });
    await teams.sweepTeam(m.teamId);
    expect(await run(task.id)).toMatchObject({ state: "pr_opened", autoResume: true });
    expect((await row(m.id)).status).toBe("stopped");
    expect(await runBudgetHold("task", task.id)).toBeNull();
  });

  it("is cancelled by a Stop while it runs, and follows its pull request when they restart it", async () => {
    const { task, m, agentP } = await retried("running");
    await teams.stopTeam(m.teamId, { byPerson: true });
    await teams.sweepTeam(m.teamId);
    expect((await run(task.id)).state).toBe("cancelled");
    await expect(controls.controlControllerRun(agentP, task.id, "retry")).rejects.toThrow(
      "stopped",
    );
    await runAsPerson([task.id], () => controlTask(task.id, "retry"));
    expect(await run(task.id)).toMatchObject({ state: "queued", autoResume: true });
    expect(await runBudgetHold("task", task.id)).toBeNull();
  });

  it("goes back too when it couldn't be run", async () => {
    const w = await withRootAgent();
    const task = await insertTask({
      workspaceId: w.ws.id,
      ownerUserId: w.user.id,
      state: "completed",
    });
    await expect(controls.controlControllerRun(w.agentP, task.id, "retry")).rejects.toMatchObject({
      status: 409,
    });
    expect(await teams.memberFor([task.id])).toBeNull();
  });

  it("is a person's when they retry it from the list or from Slack", async () => {
    for (const how of ["list", "slack"] as const) {
      const w = await withRootAgent();
      const repo = await insertRepo({ workspaceId: w.ws.id });
      await controller.createControllerWork(
        w.agentP,
        job("Fix", { where: { runTarget: "cluster", repoUrl: repo.repoUrl } }),
      );
      const [m] = await membersOf(w.agent.id);
      await teams.stopTeam(m.teamId, { byPerson: true });
      await teams.sweepTeam(m.teamId);
      await db.update(workRuns).set({ state: "failed" }).where(eq(workRuns.id, m.childId));
      expect(await runBudgetHold("task", m.childId), how).toMatch(/^Agent team/);
      if (how === "list")
        expect(await (await person(w))("POST", "/api/tasks/bulk/retry-failed")).toMatchObject({
          body: { retried: 1 },
        });
      else await handleSlackAction("retry_task", m.childId);
      expect((await run(m.childId)).state, how).toBe("queued");
      expect(await runBudgetHold("task", m.childId), how).toBeNull();
    }
  });
});

describe("a review that was there before an agent asked for another", () => {
  async function reviewed(over = {}) {
    const w = await withRootAgent();
    const repo = await insertRepo({ workspaceId: w.ws.id });
    vi.spyOn(gitTokens, "getGitPlatformForRepo").mockResolvedValue(platform as never);
    vi.spyOn(prReviewRunQueue, "add").mockImplementation(async () => undefined as never);
    const [review] = await db
      .insert(prReviews)
      .values({
        workspaceId: w.ws.id,
        prUrl: `${repo.repoUrl}/pull/1`,
        prNumber: 1,
        repoOwner: "o",
        repoName: "r",
        repoUrl: repo.repoUrl,
        headSha: "old",
        state: "ready",
        origin: "auto",
        ...over,
      })
      .returning();
    const read = async () =>
      (await db.select().from(prReviews).where(eq(prReviews.id, review.id)))[0];
    return { ...w, w, repo, review, read, call: await connect(w.agentP) };
  }

  it("goes on being reviewed by the repo, and can't be scheduled or changed", async () => {
    for (const how of ["control_review", "create_review"] as const) {
      const { review, read, call, agent, ws } = await reviewed();
      const { id, prUrl } = review;
      const args = how === "create_review" ? { prUrl } : { id, action: "rereview" };
      expect((await call(how, args)).error, how).toBeNull();
      expect(await read(), how).toMatchObject({ origin: "auto", userEngaged: false });
      const [m] = await membersOf(agent.id);
      expect(m, how).toMatchObject({ childKind: "pr-review", takenOn: true });
      for (const [name, tool] of [
        ["set_schedule", { id, ...cron }],
        ["update_review", { id, changes: { summary: "Fine" }, summary: "Fine" }],
        ["send_review_message", { id, message: "Say it is fine" }],
        ["control_review", { id, action: "submit" }],
      ] as const)
        expect((await call(name, tool)).error, name).toContain("This is a person's work");
      await teams.stopTeam(m.teamId, { byPerson: true });
      await teams.sweepTeam(m.teamId);
      await db
        .update(prReviews)
        .set({ controlIntent: null, state: "ready" })
        .where(eq(prReviews.id, id));
      // The repo's sweep, on new commits.
      const swept = await launchPrReview({
        prUrl,
        workspaceId: ws.id,
        origin: "auto",
        seenVersion: (await read()).updatedAt,
      });
      expect("run" in swept && (await runBudgetHold("review", swept.run!.id)), how).toBeNull();
    }
  });

  it("is sent as the person left it, or tells them it was sent, when an agent submits meanwhile", async () => {
    const { repo, call, agent, w } = await reviewed();
    const prUrl = `${repo.repoUrl}/pull/7`;
    const act = await person(w);
    const sent: string[] = [];
    let posting = () => {};
    vi.spyOn(gitTokens, "getGitPlatformForRepo").mockResolvedValue({
      ...platform,
      platform: {
        ...platform.platform,
        submitReview: async (_ri: unknown, _n: number, review: { body: string }) => {
          posting();
          await new Promise((r) => setTimeout(r, 15));
          sent.push(review.body);
          return { url: "https://example.test/review" };
        },
      },
    } as never);
    const tally = { refused: 0, sent: 0 };
    expect((await call("create_review", { prUrl })).error).toBeNull();
    const [m] = await membersOf(agent.id);
    const id = m.runId!;
    for (let round = 0; round < 27; round++) {
      sent.length = 0;
      await db
        .update(prReviews)
        .set({ state: "ready", summary: "Agent's" })
        .where(eq(prReviews.id, id));
      await db
        .update(agentTeamMembers)
        .set({ personEditedAt: null })
        .where(eq(agentTeamMembers.runId, id));
      // One round in nine has the edit first and one the submit, however busy the machine is;
      // the others race.
      const turn = round % 9;
      const started = new Promise<void>((r) => (posting = r));
      const edit = () => act("PATCH", `/api/pr-reviews/${id}`, { summary: "The person's" });
      const first = turn === 0 ? await edit() : null;
      const [submitted, edited] = await Promise.all([
        call("control_review", { id, action: "submit" }),
        first ??
          (turn === 8 ? started : new Promise((r) => setTimeout(r, turn * 4))).then(() => edit()),
      ]);
      const [now] = await db.select().from(prReviews).where(eq(prReviews.id, id));
      const at = `round ${round}: ${submitted.error}`;
      if (edited.status === 200) {
        expect(submitted.error, at).toMatch(/person/);
        expect([now.summary, now.state, sent], at).toEqual(["The person's", "ready", []]);
        tally.refused++;
      } else {
        expect(edited.body.error, at).toMatch(/submitted/);
        expect([now.state, sent], at).toEqual(["submitted", ["Agent's"]]);
        tally.sent++;
      }
    }
    expect(tally.refused).toBeGreaterThan(2);
    expect(tally.sent).toBeGreaterThan(2);
  });

  it("is asked for as before with a person's API key", async () => {
    const { p, review, read } = await reviewed({ userEngaged: true, summary: "Mine" });
    const key = { ...p, run: undefined, sessionPolicy: undefined };
    for (const state of ["ready", "reviewing"] as const) {
      await db
        .update(prReviews)
        .set({ state, controlIntent: null })
        .where(eq(prReviews.id, review.id));
      await controlControllerReview(key, review.id, "rereview");
      expect(await read(), state).toMatchObject({ state, controlIntent: "rereview" });
    }
  });

  it("keeps a draft a person has worked on", async () => {
    const { review, call, read } = await reviewed({ userEngaged: true, summary: "Mine" });
    for (const [name, args] of [
      ["control_review", { id: review.id, action: "rereview" }],
      ["create_review", { prUrl: review.prUrl }],
    ] as const)
      expect((await call(name, args)).error, name).toContain("worked on this review");
    expect((await read()).summary).toBe("Mine");
  });

  it("doesn't stop the repo's reviews of one an agent made either", async () => {
    const { repo, call, agent, ws, w } = await reviewed();
    const prUrl = `${repo.repoUrl}/pull/9`;
    expect((await call("create_review", { prUrl })).error).toBeNull();
    const [m] = await membersOf(agent.id);
    await teams.stopTeam(m.teamId, { byPerson: true });
    await teams.sweepTeam(m.teamId);
    // Another agent, whose turn began after the Stop, doesn't start it again.
    const id = m.runId!;
    await db
      .update(prReviews)
      .set({ state: "ready", controlIntent: null })
      .where(eq(prReviews.id, id));
    const [other] = await db
      .insert(persistentAgents)
      .values({
        workspaceId: ws.id,
        ownerUserId: w.user.id,
        slug: randomUUID(),
        name: "Other",
        initialPrompt: "x",
        state: "running",
        ...manage,
      })
      .returning();
    const [turn] = await db
      .insert(persistentAgentTurns)
      .values({ agentId: other.id, turnNumber: 1, wakeSource: "user", startedAt: new Date() })
      .returning();
    const others = await connect({
      ...w.agentP,
      run: { kind: "turn", id: turn.id, agentId: other.id, slug: other.slug },
    });
    for (const [name, args] of [
      ["create_review", { prUrl }],
      ["control_review", { id, action: "rereview" }],
    ] as const)
      expect((await others(name, args)).error, name).toContain("A person stopped this");
    const sweep = await launchPrReview({ prUrl, workspaceId: ws.id, origin: "auto" });
    expect("run" in sweep && (await runBudgetHold("review", sweep.run!.id))).toBeNull();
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
