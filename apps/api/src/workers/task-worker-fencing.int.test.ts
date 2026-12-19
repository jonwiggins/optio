import { afterAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { TaskState } from "@optio/shared";
import { db } from "../db/client.js";
import { tasks } from "../db/schema.js";
import { insertTask } from "../test-utils/integration/fixtures.js";
import { storeSecret } from "../services/secret-service.js";
import * as taskService from "../services/task-service.js";
import { TASK_CLAIM_KEY, withClaimLock } from "../services/claim-lock.js";
import { taskQueue, startTaskWorker } from "./task-worker.js";

const mocks = vi.hoisted(() => ({
  repoPodEnv: vi.fn(),
  runBudgetHold: vi.fn(),
}));

vi.mock("../services/repo-pool-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/repo-pool-service.js")>();
  return { ...original, repoPodEnv: mocks.repoPodEnv };
});
vi.mock("../services/usage-budget-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/usage-budget-service.js")>();
  mocks.runBudgetHold.mockImplementation(original.runBudgetHold);
  return { ...original, runBudgetHold: mocks.runBudgetHold };
});
vi.mock("../services/agent-environment-service.js", () => ({
  buildAgentEnvironment: vi.fn().mockResolvedValue({}),
  connectionShellEnv: vi.fn().mockResolvedValue({}),
}));
vi.mock("../services/git-access-env.js", () => ({
  requiredGitTokenSecret: () => null,
  applyGitAccess: vi.fn(),
}));
vi.mock("../services/auth-service.js", () => ({
  getClaudeAuthToken: vi.fn().mockReturnValue({ available: true, token: "synthetic-max" }),
}));
vi.mock("./token-validation-worker.js", () => ({
  getCachedTokenValidation: vi.fn().mockResolvedValue({ tokenExists: true, valid: true }),
}));

afterAll(async () => {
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

async function processTaskOnce(taskId: string) {
  const worker = startTaskWorker();
  try {
    const processed = new Promise<void>((resolve) => {
      worker.once("completed", () => resolve());
      worker.once("failed", () => resolve());
    });
    await taskQueue.add("process-task", { taskId });
    await processed;
  } finally {
    await worker.close();
  }
}

it("a pre-claim failure does not overwrite a newer attempt that claimed the task meanwhile", async () => {
  await storeSecret("ANTHROPIC_API_KEY", "synthetic-key");
  const task = await insertTask({ state: "queued", worktreeState: "active" });
  const freshToken = randomUUID();
  let claimedMeanwhile = false;
  mocks.runBudgetHold.mockImplementationOnce(async () => {
    await withClaimLock([TASK_CLAIM_KEY], (claim) =>
      taskService.claimTransitionIn(claim, task.id, TaskState.PROVISIONING, "worker_pickup", {
        attemptToken: freshToken,
      }),
    );
    claimedMeanwhile = true;
    throw new Error("transient budget lookup failure");
  });

  await processTaskOnce(task.id);

  expect(claimedMeanwhile).toBe(true);
  expect(await getTask(task.id)).toMatchObject({
    state: "provisioning",
    attemptToken: freshToken,
    provisioningRetryCount: 0,
    worktreeState: "active",
  });
});

it("a stale attempt's failure does not overwrite a newer attempt's state, budget or worktree", async () => {
  await storeSecret("ANTHROPIC_API_KEY", "synthetic-key");
  const task = await insertTask({ state: "queued", worktreeState: "active" });
  const freshToken = randomUUID();
  mocks.repoPodEnv.mockImplementationOnce(async () => {
    await taskService.transitionTask(task.id, TaskState.QUEUED, "user_retry");
    await withClaimLock([TASK_CLAIM_KEY], (claim) =>
      taskService.claimTransitionIn(claim, task.id, TaskState.PROVISIONING, "worker_pickup", {
        attemptToken: freshToken,
      }),
    );
    throw new Error("transient old pod failure");
  });

  await processTaskOnce(task.id);

  expect(await getTask(task.id)).toMatchObject({
    state: "provisioning",
    attemptToken: freshToken,
    provisioningRetryCount: 0,
    worktreeState: "active",
  });
});
