/** Retry on a queued task: one that waits after a failed start begins now, any other is refused. */
import { afterAll, expect, it } from "vitest";
import { insertTask } from "../test-utils/integration/fixtures.js";
import { taskQueue } from "../workers/task-worker.js";
import { nextProvisioningRetry } from "./provisioning-retry.js";
import { readResumeData } from "./resume-data.js";
import { controlTask, TaskControlError } from "./task-control-service.js";

afterAll(() => taskQueue.close());

const waiting = () =>
  insertTask({
    state: "queued",
    ...nextProvisioningRetry({ provisioningRetries: 2 }, "no quota").fields,
  });
const fresh = { provisioningRetries: 0, provisioningRetryAt: null, reconcileBackoffUntil: null };
const jobsNow = async (taskId: string) =>
  (await taskQueue.getJobs(["prioritized", "waiting"])).filter((j) => j.data.taskId === taskId);

it("starts a waiting task with the job that waits, which may carry a resume's prompt", async () => {
  const task = await waiting();
  const data = { taskId: task.id, resumePrompt: "Fix CI" };
  await taskQueue.add("process-task", data, { delay: 600_000 });
  expect(await controlTask(task.id, "retry")).toMatchObject({ state: "queued", ...fresh });
  expect((await jobsNow(task.id)).map((j) => j.data)).toEqual([data]);
});

it("keeps a resume's message when Run now takes the place of its job, and drops it on Redo", async () => {
  const task = await insertTask({ state: "queued", metadata: { keep: 1 } });
  await taskQueue.add("process-task", { taskId: task.id, resumePrompt: "Fix CI" });
  await controlTask(task.id, "run-now");
  expect(await readResumeData(task.id)).toEqual({ resumePrompt: "Fix CI" });
  expect((await jobsNow(task.id)).map((j) => j.data)).toEqual([{ taskId: task.id }]);
  expect((await controlTask(task.id, "redo"))?.metadata).toEqual({ keep: 1 });
  expect(await readResumeData(task.id)).toEqual({});
});

it("starts a waiting task whose job the queue lost", async () => {
  const task = await waiting();
  await controlTask(task.id, "retry");
  expect(await jobsNow(task.id)).toHaveLength(1);
});

it("refuses one that is queued anyway", async () => {
  const task = await insertTask({ state: "queued" });
  await expect(controlTask(task.id, "retry")).rejects.toThrow(TaskControlError);
  expect(await jobsNow(task.id)).toEqual([]);
});
