import { expect, it, vi } from "vitest";
import { insertTask } from "../test-utils/integration/fixtures.js";
import { getTask, getTaskEvents } from "../services/task-service.js";
import { PROMPT_PRUNED_MESSAGE } from "../services/pruned-run.js";
import { startTaskWorker, taskQueue } from "./task-worker.js";

// Use this file's own Redis queue so the worker sees only this job.
it("fails a pruned task that reached the queue without dispatching it", async () => {
  const task = await insertTask({
    runTarget: "local",
    state: "queued",
    prompt: "",
    metadata: { retention: { prunedAt: new Date().toISOString() } },
  });
  const worker = startTaskWorker();
  try {
    const job = await taskQueue.add("process-task", { taskId: task.id });
    await vi.waitFor(async () => expect(await job.isCompleted()).toBe(true), { timeout: 5000 });
    expect(await getTask(task.id)).toMatchObject({
      state: "failed",
      errorMessage: PROMPT_PRUNED_MESSAGE,
      localTerminalId: null,
    });
    expect(await getTaskEvents(task.id)).toMatchObject([
      { fromState: "queued", toState: "failed", trigger: "prompt_pruned" },
    ]);
  } finally {
    await worker.close();
    await taskQueue.close();
  }
});
