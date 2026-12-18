/**
 * Provisioning retries: the task worker records the failure and moves the
 * task back to queued; the reconciler is the only scheduler and requeues the
 * task when its durable retry_after deadline passes. The retry count lives on
 * the task row, so a reconciler-enqueued job cannot reset it.
 */
import { afterAll, describe, expect, it } from "vitest";
import { Queue } from "bullmq";
import { eq, sql } from "drizzle-orm";
import { reconcileRepo, TaskState } from "@optio/shared";
import type { RunRef } from "@optio/shared";
import { db } from "../db/client.js";
import { tasks, taskEvents } from "../db/schema.js";
import { insertTask } from "../test-utils/integration/fixtures.js";
import * as taskService from "../services/task-service.js";
import { buildWorldSnapshot } from "../services/reconcile-snapshot.js";
import { executeAction } from "../services/reconcile-executor.js";
import { getBullMQConnectionOptions } from "../services/redis-config.js";
import {
  handleProvisioningFailure,
  MAX_PROVISIONING_RETRIES,
  nextProvisioningRetry,
} from "../services/provisioning-retry-service.js";

const tasksQueueInspect = new Queue("tasks", { connection: getBullMQConnectionOptions() });

afterAll(async () => {
  await tasksQueueInspect.close();
  const { taskQueue } = await import("./task-worker.js");
  await taskQueue.close();
  const { reconcileQueue } = await import("../services/reconcile-queue.js");
  await reconcileQueue.close();
  const { getRedisClient } = await import("../services/event-bus.js");
  await getRedisClient().quit();
});

async function getTask(id: string) {
  const [row] = await db.select().from(tasks).where(eq(tasks.id, id));
  return row;
}

async function processJobsFor(taskId: string) {
  const jobs = await tasksQueueInspect.getJobs(["waiting", "prioritized", "delayed"]);
  return jobs.filter((j) => (j.data as { taskId?: string }).taskId === taskId);
}

async function taskInProvisioning(overrides: Partial<typeof tasks.$inferInsert> = {}) {
  const task = await insertTask({ state: "queued", updatedAt: new Date(), ...overrides });
  await taskService.transitionTask(task.id, TaskState.PROVISIONING, "worker_pickup");
  return task;
}

describe("provisioning retry state", () => {
  it("nextProvisioningRetry increments and sets a 30-35s retry_after", () => {
    const now = 1_000_000;
    const next = nextProvisioningRetry(0, now, 1_234);
    expect(next).toMatchObject({ exhausted: false, retryCount: 1 });
    expect(next.delayMs).toBe(31_234);
    expect(next.retryAfter?.getTime()).toBe(now + 31_234);
    expect(nextProvisioningRetry(MAX_PROVISIONING_RETRIES, now, 0)).toMatchObject({
      exhausted: true,
      retryCount: MAX_PROVISIONING_RETRIES,
      retryAfter: null,
      delayMs: 0,
    });
  });

  it("clamps jitter into 0..4999 (#9)", () => {
    expect(nextProvisioningRetry(0, 1_000, -500).delayMs).toBe(30_000);
    expect(nextProvisioningRetry(0, 1_000, 5_000).delayMs).toBe(34_999);
    expect(nextProvisioningRetry(0, 1_000, 12_345).delayMs).toBe(34_999);
    expect(nextProvisioningRetry(0, 1_000, 0).delayMs).toBe(30_000);
    expect(nextProvisioningRetry(0, 1_000, 4_999).delayMs).toBe(34_999);
  });

  it("a recoverable provisioning failure queues the task with a durable retry deadline and no direct job", async () => {
    const task = await taskInProvisioning();
    const before = Date.now();

    const outcome = await handleProvisioningFailure(
      task.id,
      new Error("transient pod provisioning failure"),
    );

    expect(outcome).toBe("requeued");
    const row = await getTask(task.id);
    expect(row.state).toBe("queued");
    expect(row.provisioningRetryCount).toBe(1);
    expect(row.provisioningRetryAfter).not.toBeNull();
    const delay = row.provisioningRetryAfter!.getTime() - before;
    expect(delay).toBeGreaterThanOrEqual(29_000);
    expect(delay).toBeLessThanOrEqual(40_000);

    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    expect(events.filter((e) => e.trigger === "provisioning_retry")).toHaveLength(1);
    // The worker no longer races the reconciler with its own delayed job.
    expect(await processJobsFor(task.id)).toHaveLength(0);

    // While the deadline is in the future the reconciler waits instead of
    // enqueueing the agent immediately.
    const ref: RunRef = { kind: "repo", id: task.id };
    const waiting = (await buildWorldSnapshot(ref))!;
    const waitAction = reconcileRepo(waiting);
    expect(waitAction.kind).toBe("requeueSoon");
    await executeAction(waitAction, waiting);
    expect(await processJobsFor(task.id)).toHaveLength(0);

    // Once the deadline has passed the reconciler enqueues the task; the
    // worker reads the retry count from the row.
    await db
      .update(tasks)
      .set({ provisioningRetryAfter: new Date(Date.now() - 1_000) })
      .where(eq(tasks.id, task.id));
    const due = (await buildWorldSnapshot(ref))!;
    const dueAction = reconcileRepo(due);
    expect(dueAction.kind).toBe("requeueForAgent");
    const executed = await executeAction(dueAction, due);
    expect(executed).toMatchObject({ status: "applied" });
    const jobs = await processJobsFor(task.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].data).toEqual({ taskId: task.id });
  });

  it("uses the retry count stored on the task row, not the job payload", async () => {
    const task = await taskInProvisioning({ provisioningRetryCount: 1 });

    await handleProvisioningFailure(task.id, new Error("transient failure again"));

    const row = await getTask(task.id);
    expect(row.state).toBe("queued");
    expect(row.provisioningRetryCount).toBe(2);
  });

  it("fails permanently after the retry cap is exhausted", async () => {
    const task = await taskInProvisioning({
      provisioningRetryCount: MAX_PROVISIONING_RETRIES,
    });

    const outcome = await handleProvisioningFailure(task.id, new Error("still broken"));

    expect(outcome).toBe("failed");
    const row = await getTask(task.id);
    expect(row.state).toBe("failed");
    expect(row.errorMessage).toContain("still broken");
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    expect(events.filter((e) => e.trigger === "provisioning_permanent_failure")).toHaveLength(1);
    expect(await processJobsFor(task.id)).toHaveLength(0);
  });

  it("an unrecoverable error fails immediately without another retry", async () => {
    const task = await taskInProvisioning();

    const outcome = await handleProvisioningFailure(
      task.id,
      new Error("Secret not found: ANTHROPIC_API_KEY (scope: global)"),
    );

    expect(outcome).toBe("failed");
    const row = await getTask(task.id);
    expect(row.state).toBe("failed");
    expect(row.provisioningRetryCount).toBe(0);
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    expect(events.filter((e) => e.trigger === "provisioning_permanent_failure")).toHaveLength(1);
    expect(await processJobsFor(task.id)).toHaveLength(0);
  });
});

describe("provisioning retry reset", () => {
  it("a user requeue clears the provisioning retry state", async () => {
    const task = await taskInProvisioning({
      provisioningRetryCount: 2,
      provisioningRetryAfter: new Date(Date.now() + 30_000),
    });

    await taskService.transitionTask(task.id, TaskState.QUEUED, "user_retry");

    const row = await getTask(task.id);
    expect(row.provisioningRetryCount).toBe(0);
    expect(row.provisioningRetryAfter).toBeNull();
  });

  it("the reconciler's own provisioning_retry transition keeps the count", async () => {
    const task = await taskInProvisioning({
      provisioningRetryCount: 2,
      provisioningRetryAfter: new Date(Date.now() + 30_000),
    });

    await taskService.transitionTask(task.id, TaskState.QUEUED, "provisioning_retry");

    const row = await getTask(task.id);
    expect(row.provisioningRetryCount).toBe(2);
    expect(row.provisioningRetryAfter).not.toBeNull();
  });

  it("a run that reaches running clears the provisioning retry state", async () => {
    const task = await taskInProvisioning({
      provisioningRetryCount: 2,
      provisioningRetryAfter: new Date(Date.now() + 30_000),
    });

    await taskService.transitionTask(task.id, TaskState.RUNNING, "agent_started");

    const row = await getTask(task.id);
    expect(row.provisioningRetryCount).toBe(0);
    expect(row.provisioningRetryAfter).toBeNull();
  });
});

describe("provisioning failure atomicity and guards (#3)", () => {
  it("returns skipped when the task is no longer provisioning", async () => {
    const task = await taskInProvisioning();
    await taskService.transitionTask(task.id, TaskState.RUNNING, "agent_started");

    const outcome = await handleProvisioningFailure(task.id, new Error("transient failure"));

    expect(outcome).toBe("skipped");
    const row = await getTask(task.id);
    expect(row).toMatchObject({ state: "running", provisioningRetryCount: 0 });
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    expect(events.filter((e) => e.trigger === "provisioning_retry")).toHaveLength(0);
  });

  it("returns skipped when the task does not exist", async () => {
    await expect(
      handleProvisioningFailure("00000000-0000-4000-8000-000000000000", new Error("x")),
    ).resolves.toBe("skipped");
  });

  it("two concurrent provisioning failures apply exactly one retry", async () => {
    const task = await taskInProvisioning();

    const outcomes = await Promise.all([
      handleProvisioningFailure(task.id, new Error("transient failure")),
      handleProvisioningFailure(task.id, new Error("transient failure")),
    ]);

    expect(outcomes.sort()).toEqual(["requeued", "skipped"]);
    const row = await getTask(task.id);
    expect(row).toMatchObject({ state: "queued", provisioningRetryCount: 1 });
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    expect(events.filter((e) => e.trigger === "provisioning_retry")).toHaveLength(1);
  });

  it("rolls back the requeue when recording the transition event fails", async () => {
    const task = await taskInProvisioning({
      provisioningRetryCount: 1,
      errorMessage: "before",
    });
    const fnName = `fail_events_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const trgName = `${fnName}_trg`;
    await db.execute(
      sql.raw(
        `CREATE FUNCTION ${fnName}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'event insert failed'; END; $$ LANGUAGE plpgsql`,
      ),
    );
    await db.execute(
      sql.raw(
        `CREATE TRIGGER ${trgName} BEFORE INSERT ON task_events FOR EACH ROW WHEN (NEW.task_id = '${task.id}'::uuid AND NEW.trigger = 'provisioning_retry') EXECUTE FUNCTION ${fnName}()`,
      ),
    );
    try {
      const err = await handleProvisioningFailure(task.id, new Error("transient failure")).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(String((err as { cause?: Error }).cause?.message ?? (err as Error).message)).toContain(
        "event insert failed",
      );
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trgName} ON task_events`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fnName}()`));
    }
    const row = await getTask(task.id);
    expect(row).toMatchObject({
      state: "provisioning",
      provisioningRetryCount: 1,
      provisioningRetryAfter: null,
      errorMessage: "before",
    });
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    expect(events.filter((e) => e.trigger === "provisioning_retry")).toHaveLength(0);
  });

  it("rolls back the terminal failure when recording its event fails", async () => {
    const task = await taskInProvisioning({ provisioningRetryCount: 3 });
    const fnName = `fail_term_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const trgName = `${fnName}_trg`;
    await db.execute(
      sql.raw(
        `CREATE FUNCTION ${fnName}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'terminal event insert failed'; END; $$ LANGUAGE plpgsql`,
      ),
    );
    await db.execute(
      sql.raw(
        `CREATE TRIGGER ${trgName} BEFORE INSERT ON task_events FOR EACH ROW WHEN (NEW.task_id = '${task.id}'::uuid AND NEW.trigger = 'provisioning_permanent_failure') EXECUTE FUNCTION ${fnName}()`,
      ),
    );
    try {
      const err = await handleProvisioningFailure(task.id, new Error("still broken")).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(String((err as { cause?: Error }).cause?.message ?? (err as Error).message)).toContain(
        "terminal event insert failed",
      );
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trgName} ON task_events`));
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fnName}()`));
    }
    const row = await getTask(task.id);
    expect(row).toMatchObject({
      state: "provisioning",
      provisioningRetryCount: 3,
      errorMessage: null,
    });
  });

  it("clears the provisioning retry budget and deadline on permanent failure", async () => {
    const task = await taskInProvisioning({
      provisioningRetryCount: 2,
      provisioningRetryAfter: new Date(Date.now() + 30_000),
    });

    const outcome = await handleProvisioningFailure(
      task.id,
      new Error("Secret not found: ANTHROPIC_API_KEY (scope: global)"),
    );

    expect(outcome).toBe("failed");
    const row = await getTask(task.id);
    expect(row).toMatchObject({
      state: "failed",
      provisioningRetryCount: 0,
      provisioningRetryAfter: null,
    });
    expect(row.errorMessage).toContain("Secret not found");
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    expect(events.filter((e) => e.trigger === "provisioning_permanent_failure")).toHaveLength(1);
  });
});

describe("forceRedoTask resets the provisioning retry budget (#2)", () => {
  it("clears count and deadline when force-redoing a task", async () => {
    const task = await taskInProvisioning({
      provisioningRetryCount: 2,
      provisioningRetryAfter: new Date(Date.now() + 60_000),
    });

    const redone = await taskService.forceRedoTask(task.id);

    expect(redone).toMatchObject({
      state: "queued",
      provisioningRetryCount: 0,
      provisioningRetryAfter: null,
    });
    expect(await getTask(task.id)).toMatchObject({
      state: "queued",
      provisioningRetryCount: 0,
      provisioningRetryAfter: null,
    });
  });
});
