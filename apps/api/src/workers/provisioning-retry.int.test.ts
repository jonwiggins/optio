/**
 * Provisioning retries: the task worker records the failure and moves the
 * task back to queued; the reconciler is the only scheduler and requeues the
 * task when its durable retry_after deadline passes. The retry count lives on
 * the task row, so a reconciler-enqueued job cannot reset it.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { Queue } from "bullmq";
import { eq, sql } from "drizzle-orm";
import { reconcileRepo, TaskState } from "@optio/shared";
import { TASK_CLAIM_KEY, withClaimLock } from "../services/claim-lock.js";
import { startTaskWorker } from "./task-worker.js";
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

async function processTaskOnce(taskId: string) {
  const worker = startTaskWorker();
  try {
    const processed = new Promise<void>((resolve) => {
      worker.once("completed", () => resolve());
      worker.once("failed", () => resolve());
    });
    await tasksQueueInspect.add("process-task", { taskId });
    await processed;
  } finally {
    await worker.close();
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

describe("provisioning retry deadline guards", () => {
  it("does not claim a task while provisioning_retry_after is in the future", async () => {
    const task = await insertTask({
      state: "queued",
      provisioningRetryCount: 1,
      provisioningRetryAfter: new Date(Date.now() + 60_000),
    });

    const claimed = await withClaimLock([TASK_CLAIM_KEY], (claim) =>
      taskService.claimTransitionIn(claim, task.id, TaskState.PROVISIONING, "worker_pickup", {
        requireProvisioningRetryDue: true,
      }),
    );

    expect(claimed).toBeNull();
    const row = await getTask(task.id);
    expect(row).toMatchObject({ state: "queued", provisioningRetryCount: 1 });
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    expect(events.filter((e) => e.trigger === "worker_pickup")).toHaveLength(0);
  });

  it("allows the claim once provisioning_retry_after has passed", async () => {
    const task = await insertTask({
      state: "queued",
      provisioningRetryCount: 1,
      provisioningRetryAfter: new Date(Date.now() - 1_000),
    });

    const claimed = await withClaimLock([TASK_CLAIM_KEY], (claim) =>
      taskService.claimTransitionIn(claim, task.id, TaskState.PROVISIONING, "worker_pickup", {
        requireProvisioningRetryDue: true,
      }),
    );

    expect(claimed?.state).toBe("provisioning");
  });

  it("the worker skips a queued task whose retry deadline is still in the future", async () => {
    const retryAfter = new Date(Date.now() + 60_000);
    const task = await insertTask({
      state: "queued",
      provisioningRetryCount: 1,
      provisioningRetryAfter: retryAfter,
    });
    const blocker = await insertTask({ state: "provisioning" });
    const previous = process.env.OPTIO_MAX_CONCURRENT;
    process.env.OPTIO_MAX_CONCURRENT = "1";
    try {
      await processTaskOnce(task.id);
    } finally {
      if (previous === undefined) delete process.env.OPTIO_MAX_CONCURRENT;
      else process.env.OPTIO_MAX_CONCURRENT = previous;
      await db.delete(tasks).where(eq(tasks.id, blocker.id));
    }

    const row = await getTask(task.id);
    expect(row).toMatchObject({ state: "queued", provisioningRetryCount: 1 });
    expect(row.provisioningRetryAfter?.getTime()).toBe(retryAfter.getTime());
    expect(await processJobsFor(task.id)).toHaveLength(0);
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    expect(events.filter((e) => e.trigger === "worker_pickup")).toHaveLength(0);
  });

  it("a lost claim re-queues no earlier than the durable retry deadline", async () => {
    const task = await insertTask({ state: "queued" });
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${TASK_CLAIM_KEY}))`);
      locked();
      await released;
    });
    await lockHeld;
    const worker = startTaskWorker();
    try {
      const processed = new Promise<void>((resolve) => {
        worker.once("completed", () => resolve());
        worker.once("failed", () => resolve());
      });
      await tasksQueueInspect.add("process-task", { taskId: task.id });
      await sleep(1_000);
      const deadline = new Date(Date.now() + 120_000);
      await db
        .update(tasks)
        .set({ provisioningRetryCount: 1, provisioningRetryAfter: deadline })
        .where(eq(tasks.id, task.id));
      await processed;
      const jobs = await processJobsFor(task.id);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].opts.delay).toBeGreaterThanOrEqual(55_000);
      await jobs[0].remove();
    } finally {
      await worker.close();
      release();
      await holder;
    }
  }, 20_000);
});

describe("task attempt fencing", () => {
  async function claimAs(taskId: string, attemptToken: string) {
    return withClaimLock([TASK_CLAIM_KEY], (claim) =>
      taskService.claimTransitionIn(claim, taskId, TaskState.PROVISIONING, "worker_pickup", {
        attemptToken,
      }),
    );
  }

  it("a claim stores a fresh attempt token that the next attempt replaces", async () => {
    const task = await insertTask({ state: "queued" });

    const first = await claimAs(task.id, randomUUID());
    expect(first?.attemptToken).toBeTruthy();
    expect(await getTask(task.id)).toMatchObject({ attemptToken: first!.attemptToken });

    await taskService.transitionTask(task.id, TaskState.QUEUED, "user_retry");
    expect((await getTask(task.id)).attemptToken).toBeNull();

    const secondToken = randomUUID();
    const second = await claimAs(task.id, secondToken);
    expect(second?.attemptToken).toBe(secondToken);
    expect(secondToken).not.toBe(first!.attemptToken);
  });

  it("a stale provisioning failure leaves a fresh provisioning attempt untouched", async () => {
    const task = await insertTask({ state: "queued" });
    const staleToken = randomUUID();
    await claimAs(task.id, staleToken);
    await taskService.transitionTask(task.id, TaskState.QUEUED, "user_retry");
    const freshToken = randomUUID();
    await claimAs(task.id, freshToken);

    const outcome = await handleProvisioningFailure(
      task.id,
      new Error("transient old pod failure"),
      { attemptToken: staleToken },
    );

    expect(outcome).toBe("skipped");
    const row = await getTask(task.id);
    expect(row).toMatchObject({
      state: "provisioning",
      provisioningRetryCount: 0,
      provisioningRetryAfter: null,
      attemptToken: freshToken,
    });
    const events = await db.select().from(taskEvents).where(eq(taskEvents.taskId, task.id));
    expect(events.filter((e) => e.trigger === "provisioning_retry")).toHaveLength(0);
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
