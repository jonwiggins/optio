import { WorkListResponseSchema } from "../schemas/work.js";
import { UsageResponseSchema } from "../schemas/usage.js";
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  interactiveSessions,
  sessionChatTurns,
  users,
  tasks,
  usageBudgets,
  localHosts,
  localTerminals,
  persistentAgents,
  persistentAgentTurns,
  prReviews,
  prReviewRuns,
  workflowTriggers,
} from "../db/schema.js";
import {
  insertWorkspace,
  insertTask,
  insertWorkflow,
  insertWorkflowRun,
} from "../test-utils/integration/fixtures.js";
import { projectWork } from "./work-service.js";
import { getUsage } from "./usage-service.js";
import { runBudgetHold, usageBudgetHold } from "./usage-budget-service.js";
import { usageRoutes } from "../routes/usage.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
const actor = (workspaceId: string, userId: string | null = null, isAdmin = true) => ({
  workspaceId,
  userId,
  isAdmin,
});
async function person() {
  const [u] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: randomUUID(),
      email: `${randomUUID()}@test.invalid`,
      displayName: "Alex",
    })
    .returning();
  return u;
}

describe("usage ledger", () => {
  it("returns the same source identity in Usage and Work for Local sessions and recurring work", async () => {
    const ws = await insertWorkspace();
    const [host] = await db
      .insert(localHosts)
      .values({ workspaceId: ws.id, name: "identity", hostname: "test", platform: "darwin" })
      .returning();
    const job = await insertWorkflow({ workspaceId: ws.id, name: "Two sources" });
    const triggers = await db
      .insert(workflowTriggers)
      .values([
        { targetType: "job", targetId: job.id, type: "github", config: {} },
        { targetType: "job", targetId: job.id, type: "ticket", config: { source: "linear" } },
      ])
      .returning();
    await insertWorkflowRun(job.id, { workspaceId: ws.id, inputTokens: 10 });
    const terminals = await db
      .insert(localTerminals)
      .values(
        (["manual", "api", "resume", "blueprint", "trigger", "ticket"] as const).map(
          (spawnedBy) => ({
            workspaceId: ws.id,
            hostId: host.id,
            title: spawnedBy,
            dir: "/tmp",
            spawnedBy,
            triggerId: spawnedBy === "trigger" ? triggers[0].id : null,
            ticketSource: spawnedBy === "ticket" ? "linear" : null,
            spec: { kind: "agent", agent: "codex" },
            usage: {
              inputTokens: 20,
              outputTokens: 5,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              turns: 1,
              model: "gpt-6",
              costUsd: null,
              updatedAt: new Date().toISOString(),
            },
          }),
        ),
      )
      .returning();
    const ticketTask = await insertTask({
      workspaceId: ws.id,
      inputTokens: 10,
      metadata: { triggerId: triggers[1].id },
    });
    const localTask = await insertTask({ workspaceId: ws.id, runTarget: "local", inputTokens: 10 });
    const work = projectWork({
      tasks: [ticketTask, localTask],
      jobRuns: [],
      definitions: [],
      localTerminals: terminals,
      podSessions: [],
      agents: [],
      hosts: [host],
      triggers,
    });
    const serializedWork = WorkListResponseSchema.parse({ rows: work }).rows;
    const usage = await getUsage({}, actor(ws.id));
    for (const terminal of [...terminals, ticketTask, localTask]) {
      expect(usage.leaderboard.find((r) => r.id === terminal.id)?.origin).toEqual(
        serializedWork.find((r) => r.id === terminal.id)?.origin,
      );
    }
    expect(usage.leaderboard.find((r) => r.id === job.id)?.origin).toEqual({
      spawnedBy: "trigger",
    });
    expect(UsageResponseSchema.parse(usage).leaderboard).toEqual(usage.leaderboard);
  });

  it("records atomic deltas, costs without tokens, tokens without prices, and rolls back together", async () => {
    const ws = await insertWorkspace(),
      a = actor(ws.id);
    const task = await insertTask({
      workspaceId: ws.id,
      costUsd: "0.1",
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 60,
    });
    await db
      .update(tasks)
      .set({ costUsd: "0.3", inputTokens: 200, outputTokens: 30 })
      .where(eq(tasks.id, task.id));
    await db
      .update(tasks)
      .set({ costUsd: "0.3", inputTokens: 200, outputTokens: 30 })
      .where(eq(tasks.id, task.id));
    await expect(
      db.transaction(async (tx) => {
        await tx.update(tasks).set({ costUsd: "9", inputTokens: 900 }).where(eq(tasks.id, task.id));
        throw Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await insertTask({
      workspaceId: ws.id,
      inputTokens: 500,
      outputTokens: 70,
      state: "completed",
    });
    await insertTask({ workspaceId: ws.id, costUsd: "1.2", state: "completed" });
    const result = await getUsage({}, a);
    expect(result.summary).toMatchObject({
      tokens: 800,
      costUsd: "1.5",
      cachedTokens: 60,
      runs: 3,
      unpricedRuns: 1,
      unmeasuredRuns: 1,
    });
    expect(result.daily.reduce((n, d) => n + d.tokens, 0)).toBe(800);
  });
  it("ranks people and shared definitions separately, hides other private details, scopes every total", async () => {
    const ws = await insertWorkspace(),
      other = await insertWorkspace(),
      user = await person(),
      viewer = await person();
    await insertTask({
      workspaceId: ws.id,
      ownerUserId: user.id,
      title: "Private title",
      inputTokens: 600,
    });
    const wf = await insertWorkflow({
      workspaceId: ws.id,
      name: "Daily triage",
      createdBy: user.id,
    });
    await insertWorkflowRun(wf.id, { workspaceId: ws.id, inputTokens: 200, costUsd: "0.4" });
    await insertWorkflowRun(wf.id, { workspaceId: ws.id, inputTokens: 300, costUsd: "0.6" });
    await insertTask({ workspaceId: other.id, inputTokens: 9999 });
    const result = await getUsage({}, actor(ws.id, viewer.id, false));
    expect(result.summary.tokens).toBe(1100);
    const serialized = UsageResponseSchema.parse(result);
    expect(serialized.leaderboard).toEqual(result.leaderboard);
    expect(
      result.leaderboard.every(
        (row) => "runtime" in row && "triggerType" in row && "triggerSource" in row,
      ),
    ).toBe(true);
    expect(result.leaderboard.map((r) => [r.kind, r.name, r.tokens])).toEqual([
      ["person", "Alex", 600],
      ["work", "Daily triage", 500],
    ]);
    const privateResult = await getUsage(
      { subjectId: user.id, kind: "person" },
      actor(ws.id, viewer.id, false),
    );
    expect(privateResult.activity).toEqual([]);
    expect(privateResult.canInspect).toBe(false);
    expect(
      (await getUsage({ subjectId: wf.id, kind: "work" }, actor(ws.id, viewer.id, false))).activity,
    ).toHaveLength(2);
    const app = await buildRouteTestApp(usageRoutes, {
      user: { id: viewer.id, workspaceId: ws.id, workspaceRole: "member" },
    });
    const res = await app.inject({ url: "/api/analytics/usage?kind=work&sort=cost" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().summary.tokens).toBe(500);
    await app.close();
  });
  it("includes agent turns, reviews and Local cache tokens once; linked Local is charged only to its run", async () => {
    const ws = await insertWorkspace();
    const [agent] = await db
      .insert(persistentAgents)
      .values({
        workspaceId: ws.id,
        slug: "a",
        name: "Agent",
        initialPrompt: "Hi",
        totalCostUsd: "99",
      })
      .returning();
    await db.insert(persistentAgentTurns).values({
      agentId: agent.id,
      turnNumber: 1,
      wakeSource: "initial",
      inputTokens: 100,
      costUsd: "0.5",
      haltReason: "natural",
    });
    const [review] = await db
      .insert(prReviews)
      .values({
        workspaceId: ws.id,
        prUrl: "https://github.com/acme/app/pull/99",
        prNumber: 99,
        repoOwner: "acme",
        repoName: "app",
        repoUrl: "https://github.com/acme/app",
        headSha: "abc",
      })
      .returning();
    await db
      .insert(prReviewRuns)
      .values({ prReviewId: review.id, kind: "initial", inputTokens: 200, costUsd: "1" });
    const [host] = await db
      .insert(localHosts)
      .values({ workspaceId: ws.id, name: "laptop", hostname: "test", platform: "darwin" })
      .returning();
    const usage = {
      inputTokens: 30,
      outputTokens: 10,
      cacheReadTokens: 80,
      cacheWriteTokens: 20,
      turns: 1,
      model: "unknown",
      costUsd: null,
      updatedAt: new Date().toISOString(),
    };
    await db.insert(localTerminals).values({
      workspaceId: ws.id,
      hostId: host.id,
      title: "Local",
      dir: "/tmp",
      spec: { kind: "agent" },
      usage,
    });
    const task = await insertTask({
      workspaceId: ws.id,
      inputTokens: 130,
      outputTokens: 10,
      costUsd: "0.2",
    });
    await db.insert(localTerminals).values({
      workspaceId: ws.id,
      hostId: host.id,
      title: "Linked",
      dir: "/tmp",
      spec: { kind: "agent" },
      taskId: task.id,
      usage,
    });
    const result = await getUsage({}, actor(ws.id));
    expect(result.summary).toMatchObject({ tokens: 580, runs: 4, unpricedRuns: 1 });
    expect(Number(result.summary.costUsd)).toBe(1.7);
  });
  it("enforces monthly organization, person and work admission limits without crossing scopes", async () => {
    const ws = await insertWorkspace(),
      user = await person();
    const shared = await insertTask({ workspaceId: ws.id, inputTokens: 100 });
    const owned = await insertTask({ workspaceId: ws.id, ownerUserId: user.id, inputTokens: 50 });
    const [budget] = await db
      .insert(usageBudgets)
      .values({
        workspaceId: ws.id,
        subjectKind: "person",
        subjectId: user.id,
        name: "Alex",
        tokenLimit: 50,
        action: "pause_new",
      })
      .returning();
    expect(await runBudgetHold("task", owned.id)).toContain("Alex");
    expect(await runBudgetHold("task", shared.id)).toBeNull();
    await db
      .update(usageBudgets)
      .set({ subjectKind: "work", subjectId: shared.id, name: "Shared", tokenLimit: 100 })
      .where(eq(usageBudgets.id, budget.id));
    expect(await runBudgetHold("task", shared.id)).toContain("Shared");
    expect(await runBudgetHold("task", owned.id)).toBeNull();
    await db
      .update(usageBudgets)
      .set({ subjectKind: "organization", subjectId: null, name: "Organization", tokenLimit: 150 })
      .where(eq(usageBudgets.id, budget.id));
    expect(await runBudgetHold("task", owned.id)).toContain("Organization");
    expect(await usageBudgetHold({ workspaceId: (await insertWorkspace()).id })).toBeNull();
    await db.update(usageBudgets).set({ action: "notify" }).where(eq(usageBudgets.id, budget.id));
    expect(await runBudgetHold("task", owned.id)).toBeNull();
    await db
      .update(usageBudgets)
      .set({ action: "pause_new", tokenLimit: 200 })
      .where(eq(usageBudgets.id, budget.id));
    expect(await runBudgetHold("task", owned.id)).toBeNull();
    await db.update(usageBudgets).set({ tokenLimit: 100 }).where(eq(usageBudgets.id, budget.id));
    await db.execute(
      sql`UPDATE usage_ledger SET occurred_at=date_trunc('month',now())-interval '1 day' WHERE workspace_id=${ws.id}::uuid`,
    );
    expect(await runBudgetHold("task", shared.id)).toBeNull();
  });

  it("preserves Local usage across attempts and ignores replayed or regressing daemon reports", async () => {
    const ws = await insertWorkspace();
    const [host] = await db
      .insert(localHosts)
      .values({ workspaceId: ws.id, name: "laptop", hostname: "test", platform: "darwin" })
      .returning();
    const task = await insertTask({ workspaceId: ws.id, state: "running", runTarget: "local" });
    const base = {
      workspaceId: ws.id,
      hostId: host.id,
      title: "Attempt",
      dir: "/tmp",
      spec: { kind: "agent" },
      taskId: task.id,
      state: "running" as const,
    };
    const report = (inputTokens: number, stamp: number) => ({
      inputTokens,
      outputTokens: 10,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      turns: 1,
      model: "gpt-6.1-sol",
      costUsd: 0.2,
      updatedAt: new Date(stamp).toISOString(),
    });
    const [first] = await db
      .insert(localTerminals)
      .values({ ...base, usage: report(100, 1000) })
      .returning();
    const { syncLinkedRun } = await import("./local-run-service.js");
    await syncLinkedRun(first);
    const [second] = await db
      .insert(localTerminals)
      .values({ ...base, usage: report(50, 2000) })
      .returning();
    await db.update(tasks).set({ localTerminalId: second.id }).where(eq(tasks.id, task.id));
    await syncLinkedRun(second);
    const { handleUsage } = await import("./local-terminal-service.js");
    await handleUsage(host.id, second.id, report(100, 3000));
    await handleUsage(host.id, second.id, report(100, 3000));
    await handleUsage(host.id, second.id, report(50, 4000));
    const result = await getUsage({}, actor(ws.id));
    expect(result.summary.tokens).toBe(260);
    expect(Number(result.summary.costUsd)).toBe(0.4);
    expect(result.summary.runs).toBe(1);
    expect(result.leaderboard[0].origin).toEqual({ spawnedBy: "task" });
  });
  it("does not charge a Local estimate again after an unpriced report", async () => {
    const ws = await insertWorkspace();
    const [host] = await db
      .insert(localHosts)
      .values({ workspaceId: ws.id, name: "Local", hostname: "test", platform: "darwin" })
      .returning();
    const usage = {
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      turns: 1,
      model: "gpt-6.1-sol",
      costUsd: 0.2,
      updatedAt: new Date().toISOString(),
    };
    const [terminal] = await db
      .insert(localTerminals)
      .values({
        workspaceId: ws.id,
        hostId: host.id,
        dir: "/tmp",
        title: "Local",
        spec: { kind: "agent" },
        usage,
      })
      .returning();
    await db
      .update(localTerminals)
      .set({ usage: { ...usage, inputTokens: 200, costUsd: null } })
      .where(eq(localTerminals.id, terminal.id));
    await db
      .update(localTerminals)
      .set({ usage: { ...usage, inputTokens: 300, costUsd: 0.3 } })
      .where(eq(localTerminals.id, terminal.id));
    const result = await getUsage({}, actor(ws.id));
    expect(result.summary.tokens).toBe(310);
    expect(Number(result.summary.costUsd)).toBe(0.3);
  });
  it("records pod session turns once with exact decimal increments", async () => {
    const ws = await insertWorkspace();
    const [session] = await db
      .insert(interactiveSessions)
      .values({
        workspaceId: ws.id,
        repoUrl: "https://github.com/acme/app",
        branch: "chat",
        costUsd: "",
      })
      .returning();
    const [turn] = await db
      .insert(sessionChatTurns)
      .values({ sessionId: session.id, requestId: randomUUID(), promptHash: "x", state: "running" })
      .returning();
    const { recordSessionUsage } = await import("../ws/session-chat.js");
    for (const costUsd of [0.1, 0.3, 0.3, 0.1])
      await recordSessionUsage(turn.id, session.id, {
        success: true,
        costUsd,
        inputTokens: 100,
        outputTokens: 20,
      });
    const [stored] = await db
      .select()
      .from(interactiveSessions)
      .where(eq(interactiveSessions.id, session.id));
    expect(stored.costUsd).toBe("0.3");
    const usage = await getUsage({}, actor(ws.id));
    expect(usage.summary.tokens).toBe(120);
    expect(usage.summary.costUsd).toBe("0.3");
    expect(usage.summary.runs).toBe(1);
  });
  it("keeps Usage readable and rejects both budget writes when sign-in is disabled", async () => {
    const ws = await insertWorkspace();
    const body = {
      name: "Organization",
      subjectKind: "organization",
      tokenLimit: 1000,
      action: "pause_new",
    } as const;
    const [existing] = await db
      .insert(usageBudgets)
      .values({ workspaceId: ws.id, ...body })
      .returning();
    const app = await buildRouteTestApp(usageRoutes, { user: null });
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    try {
      const usage = await app.inject({ method: "GET", url: "/api/analytics/usage" });
      expect(usage.statusCode).toBe(200);
      expect(usage.json()).toMatchObject({ canManageBudgets: false, budgets: [] });
      const headers = { "x-workspace-id": ws.id };
      const save = await app.inject({
        method: "POST",
        url: "/api/usage/budgets",
        headers,
        payload: { ...body, tokenLimit: 123 },
      });
      const remove = await app.inject({
        method: "DELETE",
        url: `/api/usage/budgets/${existing.id}`,
        headers,
      });
      for (const response of [save, remove]) {
        expect(response.statusCode).toBe(403);
        expect(response.json().error).toMatch(/sign.in.*workspace admin/i);
      }
      expect(
        (await db.select().from(usageBudgets).where(eq(usageBudgets.id, existing.id)))[0]
          .tokenLimit,
      ).toBe(1000);
    } finally {
      vi.unstubAllEnvs();
      await app.close();
    }
  });

  it("supports budget upserts and rejects non-admin mutations", async () => {
    const ws = await insertWorkspace(),
      u = await person();
    const app = await buildRouteTestApp(usageRoutes, {
      user: { id: u.id, workspaceId: ws.id, workspaceRole: "admin" },
    });
    const body = {
      name: "Organization",
      subjectKind: "organization",
      tokenLimit: 1000,
      action: "pause_new",
    };
    let res = await app.inject({ method: "POST", url: "/api/usage/budgets", payload: body });
    expect(res.statusCode, res.body).toBe(200);
    res = await app.inject({
      method: "POST",
      url: "/api/usage/budgets",
      payload: { ...body, tokenLimit: 2000 },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().budgets).toHaveLength(1);
    const url = `/api/usage/budgets/${res.json().budgets[0].id}`;
    const member = await buildRouteTestApp(usageRoutes, {
      user: { id: u.id, workspaceId: ws.id, workspaceRole: "member" },
    });
    expect(
      (await member.inject({ method: "POST", url: "/api/usage/budgets", payload: body }))
        .statusCode,
    ).toBe(403);
    expect((await member.inject({ method: "DELETE", url })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(204);
    await app.close();
    await member.close();
  });
});
