/**
 * Integration tests for controlTask's resume / restart / retry paths against
 * this file's private Postgres database: each of them starts a fresh run of a
 * task whose previous run already opened a PR. The PR lifecycle fields must be
 * cleared with the queueing, so reconcile's RUNNING promotion (pr_url_set_
 * while_running) cannot misread the OLD PR as a just-detected one on the
 * resumed run — the stale prUrl re-entering RUNNING wrongly flipped tasks to
 * pr_opened while their agent was still working, and the scheduler counted
 * them as idle (parallel over-commit; ulbi fork incident 2026-12).
 *
 * The PR itself is not lost: task_prs keeps the history and detectTaskPrs
 * re-adopts (same head branch) or replaces the primary at run end.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TaskState } from "@optio/shared";
import { getTask } from "./task-service.js";
import { controlTask } from "./task-control-service.js";
import { insertTask } from "../test-utils/integration/fixtures.js";

beforeAll(async () => {
  // The queue workers must be loaded before their singletons spin up.
  await import("../workers/task-worker.js");
});

afterAll(async () => {
  const { taskQueue } = await import("../workers/task-worker.js");
  await taskQueue.close();
});

/** A task shaped like one that came out of a previous successful PR run. */
async function insertPriorPrTask(state: "failed" | "pr_opened") {
  return insertTask({
    state,
    sessionId: "prior-session",
    containerId: "pod-old",
    startedAt: new Date(),
    prUrl: "https://github.com/it-org/it-repo/pull/42",
    prNumber: 42,
    prState: "open",
    prChecksStatus: "failing",
    prReviewStatus: "changes_requested",
    prReviewComments: "please fix X",
  });
}

describe("controlTask clears PR lifecycle fields when queueing a fresh run", () => {
  it.each([
    ["resume", "failed"],
    ["restart", "pr_opened"],
    ["retry", "failed"],
  ] as const)("action=%s leaves no stale PR fields on the re-queued row", async (action, state) => {
    const task = await insertPriorPrTask(state);

    await controlTask(task.id, action, { prompt: `continue: ${action}` });

    const after = await getTask(task.id);
    expect(after.state).toBe(TaskState.QUEUED);
    expect(after.prUrl).toBeNull();
    expect(after.prNumber).toBeNull();
    expect(after.prState).toBeNull();
    expect(after.prChecksStatus).toBeNull();
    expect(after.prReviewStatus).toBeNull();
    expect(after.prReviewComments).toBeNull();
  });
});