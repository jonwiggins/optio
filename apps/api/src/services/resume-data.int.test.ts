/** What a resume brings waits on the task's row, is shown to nobody, and ends with a cancel or a Redo. */
import { TaskState } from "@optio/shared";
import { eq } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import { db } from "../db/client.js";
import { tasks } from "../db/schema.js";
import { insertTask } from "../test-utils/integration/fixtures.js";
import { taskQueue } from "../workers/task-worker.js";
import { queuedStart, readResumeData, storeResumeData } from "./resume-data.js";
import { controlTask } from "./task-control-service.js";
import * as taskService from "./task-service.js";

afterAll(() => taskQueue.close());

const stored = async (resumePrompt: string) => {
  const { id } = await insertTask({ state: "queued", metadata: { keep: 1 } });
  await storeResumeData({ taskId: id, resumePrompt }, await queuedStart(id));
  return id;
};

it.each([
  ["half an emoji", "log cut \ud83d", "log cut \ufffd"],
  ["a NUL", "a\0b", "a\ufffdb"],
])("keeps a message with %s", async (_what, message, kept) => {
  expect(await readResumeData(await stored(message))).toEqual({ resumePrompt: kept });
});

it("is not part of the task as it is read", async () => {
  const id = await stored("PRIVATE");
  const read = [
    await taskService.getTask(id),
    ...(await taskService.listTasks()),
    ...(await db.update(tasks).set({ priority: 1 }).where(eq(tasks.id, id)).returning()),
  ];
  expect(read.filter((t) => t?.id === id)).toHaveLength(3);
  expect(JSON.stringify(read)).not.toContain("PRIVATE");
  expect(read[0]?.metadata).toEqual({ keep: 1 });
  expect((await readResumeData(id)).resumePrompt).toBe("PRIVATE");
});

it("ends with a cancel, on the row and in the queue, but not when the retries run out", async () => {
  const cancelled = await stored("Fix CI");
  await taskQueue.add("process-task", { taskId: cancelled, resumePrompt: "Fix CI" });
  await controlTask(cancelled, "cancel");
  await controlTask(cancelled, "retry");
  expect(await readResumeData(cancelled)).toEqual({});
  const jobs = await taskQueue.getJobs(["waiting", "prioritized", "delayed"]);
  expect(jobs.filter((j) => j.data.taskId === cancelled).map((j) => j.data)).toEqual([
    { taskId: cancelled },
  ]);

  const failed = await stored("Fix CI");
  await taskService.transitionTask(failed, TaskState.PROVISIONING, "worker_pickup");
  await taskService.transitionTask(failed, TaskState.FAILED, "provisioning_permanent_failure");
  await controlTask(failed, "retry");
  expect(await readResumeData(failed)).toEqual({ resumePrompt: "Fix CI" });
});

it("is not written back by a job that saw the task before a Redo or a cancel", async () => {
  const touched = await insertTask({ state: "queued" });
  const redone = await insertTask({ state: "queued" });
  const retried = await insertTask({ state: "queued" });
  const all = [touched, redone, retried];
  const starts = await Promise.all(all.map((t) => queuedStart(t.id)));
  await db.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, touched.id));
  await taskService.forceRedoTask(redone.id);
  await controlTask(retried.id, "cancel");
  await controlTask(retried.id, "retry");
  for (const [i, t] of all.entries())
    await storeResumeData({ taskId: t.id, resumePrompt: "Fix CI" }, starts[i]);
  expect(await Promise.all(all.map((t) => readResumeData(t.id)))).toEqual([
    { resumePrompt: "Fix CI" },
    {},
    {},
  ]);
});

it("cancels a task whose agent starts at that moment", async () => {
  const { id } = await insertTask({ state: "provisioning" });
  const cancel = await db.transaction(async (tx) => {
    await tx.update(tasks).set({ state: "running" }).where(eq(tasks.id, id));
    const asked = { done: controlTask(id, "cancel") };
    asked.done.catch(() => {});
    // It has read `provisioning` and waits for this write by now.
    await new Promise((r) => setTimeout(r, 500));
    return asked;
  });
  expect(await cancel.done).toMatchObject({ state: "cancelled" });
});
