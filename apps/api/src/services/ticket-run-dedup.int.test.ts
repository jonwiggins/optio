import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { TaskState } from "@optio/shared";
import { db } from "../db/client.js";
import { tasks, triggerOccurrences } from "../db/schema.js";
import { insertTaskConfig, insertWorkflowTrigger } from "../test-utils/integration/fixtures.js";
import { fireTrigger, type TriggerFiring } from "./trigger-dispatch.js";
import { deliverOccurrence, enqueueOccurrence, fireTriggerDurably } from "./trigger-delivery.js";
import { UnfinishedTicketRunError } from "./ticket-run-dedup.js";

vi.mock("../workers/task-worker.js", () => ({ taskQueue: { add: vi.fn() } }));

async function scheduledTask(config: Record<string, unknown> = {}) {
  const work = await insertTaskConfig();
  const trigger = await insertWorkflowTrigger(work.id, {
    targetType: "task_config",
    type: "linear",
    config: { events: ["assigned"], ...config },
  });
  return { work, trigger };
}

const assigned = (externalId: string): TriggerFiring => ({
  source: "linear",
  params: { identifier: externalId },
  ticket: { source: "linear", externalId, url: `https://linear.app/acme/issue/${externalId}` },
});

const runsOf = (workId: string) => db.select().from(tasks).where(eq(tasks.workId, workId));

describe("a scheduled Task fired again for a ticket it is already working on", () => {
  it("is skipped while the first run is unfinished, naming that run", async () => {
    const { work, trigger } = await scheduledTask();
    const first = await fireTrigger(trigger, assigned("ENG-1"), randomUUID());

    const second = fireTrigger(trigger, assigned("ENG-1"), randomUUID());

    await expect(second).rejects.toBeInstanceOf(UnfinishedTicketRunError);
    await expect(second).rejects.toMatchObject({
      triggerTicket: "linear:ENG-1",
      taskId: first!.id,
    });
    const runs = await runsOf(work.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ triggerTicket: "linear:ENG-1", ticketSource: null });
  });

  it.each([TaskState.COMPLETED, TaskState.FAILED, TaskState.CANCELLED])(
    "starts a new run once the first one is %s",
    async (finished) => {
      const { work, trigger } = await scheduledTask();
      const first = await fireTrigger(trigger, assigned("ENG-2"), randomUUID());
      await db.update(tasks).set({ state: finished }).where(eq(tasks.id, first!.id));

      const second = await fireTrigger(trigger, assigned("ENG-2"), randomUUID());

      expect(second?.id).not.toBe(first!.id);
      expect(await runsOf(work.id)).toHaveLength(2);
    },
  );

  it("is not blocked by a run for another ticket, or another Work's run for the same ticket", async () => {
    const a = await scheduledTask();
    const b = await scheduledTask();
    await fireTrigger(a.trigger, assigned("ENG-3"), randomUUID());

    await fireTrigger(a.trigger, assigned("ENG-4"), randomUUID());
    await fireTrigger(b.trigger, assigned("ENG-3"), randomUUID());

    expect(await runsOf(a.work.id)).toHaveLength(2);
    expect(await runsOf(b.work.id)).toHaveLength(1);
  });

  it("starts every time with oncePerTicket: false, as before", async () => {
    const { work, trigger } = await scheduledTask({ oncePerTicket: false });
    await fireTrigger(trigger, assigned("ENG-5"), randomUUID());
    await fireTrigger(trigger, assigned("ENG-5"), randomUUID());

    const runs = await runsOf(work.id);
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.triggerTicket === null)).toBe(true);
  });

  it("leaves firings without a ticket alone", async () => {
    const { work, trigger } = await scheduledTask();
    await fireTrigger(trigger, { source: "linear" }, randomUUID());
    await fireTrigger(trigger, { source: "linear" }, randomUUID());

    expect(await runsOf(work.id)).toHaveLength(2);
  });

  it("starts one run when the same ticket fires several times at once", async () => {
    const { work, trigger } = await scheduledTask();

    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => fireTrigger(trigger, assigned("ENG-6"), randomUUID())),
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.filter((r) => r.status === "rejected");
    expect(refused.every((r) => r.reason instanceof UnfinishedTicketRunError)).toBe(true);
    expect(await runsOf(work.id)).toHaveLength(1);
  });
});

describe("retrying a finished run of a ticket", () => {
  it("keeps the ticket when no other run holds it", async () => {
    const { trigger } = await scheduledTask();
    const first = await fireTrigger(trigger, assigned("ENG-9"), randomUUID());
    await db.update(tasks).set({ state: TaskState.FAILED }).where(eq(tasks.id, first!.id));

    await db.update(tasks).set({ state: TaskState.QUEUED }).where(eq(tasks.id, first!.id));

    const [retried] = await db.select().from(tasks).where(eq(tasks.id, first!.id));
    expect(retried.triggerTicket).toBe("linear:ENG-9");
    await expect(fireTrigger(trigger, assigned("ENG-9"), randomUUID())).rejects.toBeInstanceOf(
      UnfinishedTicketRunError,
    );
  });

  it("runs, giving up the ticket, when a newer run holds it", async () => {
    const { work, trigger } = await scheduledTask();
    const first = await fireTrigger(trigger, assigned("ENG-10"), randomUUID());
    await db.update(tasks).set({ state: TaskState.FAILED }).where(eq(tasks.id, first!.id));
    const second = await fireTrigger(trigger, assigned("ENG-10"), randomUUID());

    await db.update(tasks).set({ state: TaskState.QUEUED }).where(eq(tasks.id, first!.id));

    const runs = await runsOf(work.id);
    expect(runs.find((r) => r.id === first!.id)).toMatchObject({
      state: TaskState.QUEUED,
      triggerTicket: null,
    });
    expect(runs.find((r) => r.id === second!.id)?.triggerTicket).toBe("linear:ENG-10");
  });
});

describe("a durable delivery skipped for an unfinished ticket run", () => {
  it("records the skip and the run that holds the ticket on the occurrence", async () => {
    const { work, trigger } = await scheduledTask();
    const first = await fireTrigger(trigger, assigned("ENG-7"), randomUUID());
    const occurrence = await enqueueOccurrence(trigger, assigned("ENG-7"), randomUUID());

    expect(await deliverOccurrence(occurrence.id)).toBeNull();

    const [row] = await db
      .select()
      .from(triggerOccurrences)
      .where(eq(triggerOccurrences.id, occurrence.id));
    expect(row).toMatchObject({
      state: "skipped",
      result: { skipped: "unfinished_ticket_run", ticket: "linear:ENG-7", taskId: first!.id },
      error: "An unfinished run of this Work already handles linear:ENG-7",
    });
    expect(await runsOf(work.id)).toHaveLength(1);
  });

  it("tells a receiver that answers the request why nothing started", async () => {
    const { trigger } = await scheduledTask();
    await fireTrigger(trigger, assigned("ENG-8"), randomUUID());

    await expect(fireTriggerDurably(trigger, assigned("ENG-8"))).rejects.toBeInstanceOf(
      UnfinishedTicketRunError,
    );
  });
});
