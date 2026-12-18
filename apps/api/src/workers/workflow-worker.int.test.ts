import { afterAll, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { workflowRuns } from "../db/schema.js";
import { reconcileStandalone, WorkflowRunState } from "@optio/shared";
import {
  insertWorkflow,
  insertWorkflowRun,
  insertWorkspace,
} from "../test-utils/integration/fixtures.js";
import {
  createConnection,
  seedBuiltInProviders,
  updateConnection,
} from "../services/connection-service.js";
import { createMcpServer } from "../services/mcp-server-service.js";
import { registerHost } from "../services/local-host-service.js";
import { executeAction } from "../services/reconcile-executor.js";
import { buildWorldSnapshot } from "../services/reconcile-snapshot.js";
import { storeSecret } from "../services/secret-service.js";
import {
  claimWorkflowRunIn,
  getWorkflowRun,
  requeueWorkflowRunAfterProvisioningFailure,
  retryWorkflowRun,
  updateWorkflow,
} from "../services/workflow-service.js";
import { WORKFLOW_CLAIM_KEY, withClaimLock } from "../services/claim-lock.js";
import { getOrCreateWorkflowPod, startRunInPod } from "../services/workflow-pool-service.js";
import { startWorkflowWorker, workflowRunQueue } from "./workflow-worker.js";

const budget = vi.hoisted(() => ({
  runBudgetHold: vi.fn(),
}));

// Run the real queue and claims against this file's Redis and Postgres.
// Stop at the pod boundary even if a setup check regresses.
vi.mock("../services/workflow-pool-service.js", () => ({
  getOrCreateWorkflowPod: vi.fn().mockRejectedValue(new Error("Temporary pod timeout")),
  startRunInPod: vi.fn(),
  releaseRun: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../services/usage-budget-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/usage-budget-service.js")>();
  budget.runBudgetHold.mockImplementation(original.runBudgetHold);
  return { ...original, runBudgetHold: budget.runBudgetHold };
});

afterAll(async () => {
  await workflowRunQueue.close();
});

async function processOnce(workflowRunId: string) {
  const worker = startWorkflowWorker();
  try {
    const processed = new Promise<void>((resolve) => {
      worker.once("completed", () => resolve());
      worker.once("failed", () => resolve());
    });
    await workflowRunQueue.add("process-workflow-run", { workflowRunId });
    await processed;
  } finally {
    await worker.close();
  }
}

it.each(["app-server", "unknown-mode"])(
  "holds a failed Codex Job for manual recovery when its default is %s",
  async (mode) => {
    const ws = await insertWorkspace();
    await storeSecret("OPENAI_API_KEY", "synthetic-key");
    await storeSecret("CODEX_AUTH_MODE", mode);
    const job = await insertWorkflow({ workspaceId: ws.id, agentType: "codex", maxRetries: 5 });
    const run = await insertWorkflowRun(job.id);
    await processOnce(run.id);
    expect(getOrCreateWorkflowPod).not.toHaveBeenCalled();
    const failed = await getWorkflowRun(run.id);
    expect(failed).toMatchObject({
      state: "failed",
      retryCount: 0,
      finishedAt: expect.any(Date),
      errorMessage: expect.stringContaining("CODEX_AUTH_MODE"),
    });
    expect(failed?.errorMessage).not.toContain("unknown-mode");
    expect(await workflowRunQueue.getDelayed()).toEqual([]);
    const snapshot = await buildWorldSnapshot({ kind: "standalone", id: run.id });
    expect(reconcileStandalone(snapshot!)).toEqual({ kind: "noop", reason: "codex_sign_in" });
    await storeSecret("CODEX_AUTH_MODE", "api-key");
    expect(await retryWorkflowRun(run.id)).toMatchObject({ state: "queued", errorMessage: null });
  },
);

it("stops both automatic retries on duplicate MCP names and permits manual retry after a fix", async () => {
  const ws = await insertWorkspace();
  await storeSecret("ANTHROPIC_API_KEY", "fake-it-test");
  await seedBuiltInProviders();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id);
  await createMcpServer({ name: "demo", command: "first" }, ws.id);
  const conn = await createConnection(
    {
      name: "demo",
      providerSlug: "custom-mcp",
      config: { command: "second" },
      assignments: [{ repoId: null }],
    },
    ws.id,
  );

  await processOnce(run.id);

  expect(getOrCreateWorkflowPod).not.toHaveBeenCalled();
  const failed = await getWorkflowRun(run.id);
  expect(failed).toMatchObject({
    state: "failed",
    retryCount: 0,
    finishedAt: expect.any(Date),
    errorMessage: expect.stringContaining("Duplicate MCP name"),
  });
  expect(await workflowRunQueue.getDelayed()).toEqual([]);
  const snapshot = await buildWorldSnapshot({ kind: "standalone", id: run.id });
  expect(reconcileStandalone(snapshot!)).toMatchObject({ kind: "noop" });

  // Editing Where changes the next attempt's destination. It must never
  // requeue this failed pod attempt for automatic execution on the machine.
  const host = await registerHost({
    userId: null,
    workspaceId: ws.id,
    hostname: "isolated.invalid",
    platform: "linux",
    dirs: [{ path: "/isolated" }],
  });
  await updateWorkflow(job.id, { runTarget: "local", localHostId: host.id, localDir: "/isolated" });
  const moved = await buildWorldSnapshot({ kind: "standalone", id: run.id });
  expect(moved?.run.spec).toMatchObject({ runTarget: "local" });
  await executeAction(reconcileStandalone(moved!), moved!);
  expect(await getWorkflowRun(run.id)).toEqual(failed);

  await updateWorkflow(job.id, { runTarget: "cluster", localHostId: null, localDir: null });
  await updateConnection(conn.id, { name: "distinct" });
  expect(await retryWorkflowRun(run.id)).toMatchObject({ state: "queued", errorMessage: null });
  await processOnce(run.id);

  // A transient provisioning error records a durable retry deadline on the
  // run and waits for the reconciler; the worker enqueues no job itself.
  expect(getOrCreateWorkflowPod).toHaveBeenCalledOnce();
  const after = await getWorkflowRun(run.id);
  expect(after).toMatchObject({
    state: "queued",
    provisioningRetryCount: 1,
  });
  expect(after?.provisioningRetryAfter).toBeInstanceOf(Date);
  const retryDelayMs = after.provisioningRetryAfter!.getTime() - Date.now();
  expect(retryDelayMs).toBeGreaterThan(25_000);
  expect(retryDelayMs).toBeLessThanOrEqual(40_000);
  expect(await workflowRunQueue.getDelayed()).toEqual([]);
  const waiting = (await workflowRunQueue.getJobs(["waiting", "prioritized", "delayed"])).filter(
    (j) => (j.data as { workflowRunId?: string }).workflowRunId === run.id,
  );
  expect(waiting).toEqual([]);

  // The reconciler sees the deadline and schedules itself for when it passes.
  const waitingSnapshot = await buildWorldSnapshot({ kind: "standalone", id: run.id });
  const waitingAction = reconcileStandalone(waitingSnapshot!);
  expect(waitingAction).toMatchObject({
    kind: "requeueSoon",
    reason: "provisioning_retry_wait",
  });
  if (waitingAction.kind === "requeueSoon") {
    expect(waitingAction.delayMs).toBe(
      after.provisioningRetryAfter!.getTime() - waitingSnapshot!.now.getTime(),
    );
  }

  // Once the deadline has passed the reconciler enqueues the next attempt.
  await db
    .update(workflowRuns)
    .set({ provisioningRetryAfter: new Date(Date.now() - 1000) })
    .where(eq(workflowRuns.id, run.id));
  const dueSnapshot = await buildWorldSnapshot({ kind: "standalone", id: run.id });
  expect(reconcileStandalone(dueSnapshot!)).toMatchObject({ kind: "enqueueAgent" });
});

it("does not claim a queued run before its provisioning retry deadline", async () => {
  const ws = await insertWorkspace();
  await storeSecret("ANTHROPIC_API_KEY", "fake-it-test");
  await seedBuiltInProviders();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const retryAfter = new Date(Date.now() + 60_000);
  const run = await insertWorkflowRun(job.id, {
    provisioningRetryCount: 1,
    provisioningRetryAfter: retryAfter,
  });
  vi.mocked(getOrCreateWorkflowPod).mockClear();

  await processOnce(run.id);

  expect(getOrCreateWorkflowPod).not.toHaveBeenCalled();
  const row = await getWorkflowRun(run.id);
  expect(row).toMatchObject({
    state: "queued",
    provisioningRetryCount: 1,
    provisioningRetryAfter: retryAfter,
  });
  const jobs = await workflowRunQueue.getJobs(["waiting", "prioritized", "delayed"]);
  expect(
    jobs.filter((j) => (j.data as { workflowRunId?: string }).workflowRunId === run.id),
  ).toHaveLength(0);
});

it("the claim CAS refuses a queued run whose provisioning retry deadline is in the future", async () => {
  const ws = await insertWorkspace();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id, {
    provisioningRetryCount: 1,
    provisioningRetryAfter: new Date(Date.now() + 60_000),
  });
  const now = new Date();
  const claimed = await withClaimLock([WORKFLOW_CLAIM_KEY], (claim) =>
    claimWorkflowRunIn(
      claim,
      run.id,
      WorkflowRunState.QUEUED,
      WorkflowRunState.RUNNING,
      { startedAt: now, lastActivityAt: now },
      { requireProvisioningRetryDue: true },
    ),
  );
  expect(claimed).toBeNull();
  expect(await getWorkflowRun(run.id)).toMatchObject({
    state: "queued",
    provisioningRetryCount: 1,
  });
});

it("a lost claim re-queues no earlier than the durable retry deadline", async () => {
  const ws = await insertWorkspace();
  await storeSecret("ANTHROPIC_API_KEY", "fake-it-test");
  await seedBuiltInProviders();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id);
  let locked!: () => void;
  const lockHeld = new Promise<void>((resolve) => (locked = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const holder = db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${WORKFLOW_CLAIM_KEY}))`);
    locked();
    await released;
  });
  await lockHeld;
  const worker = startWorkflowWorker();
  try {
    const processed = new Promise<void>((resolve) => {
      worker.once("completed", () => resolve());
      worker.once("failed", () => resolve());
    });
    await workflowRunQueue.add("process-workflow-run", { workflowRunId: run.id });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const deadline = new Date(Date.now() + 120_000);
    await db
      .update(workflowRuns)
      .set({ provisioningRetryCount: 1, provisioningRetryAfter: deadline })
      .where(eq(workflowRuns.id, run.id));
    await processed;
    const jobs = await workflowRunQueue.getJobs(["waiting", "prioritized", "delayed"]);
    const mine = jobs.filter(
      (j) => (j.data as { workflowRunId?: string }).workflowRunId === run.id,
    );
    expect(mine).toHaveLength(1);
    expect(mine[0].opts.delay).toBeGreaterThanOrEqual(55_000);
    await mine[0].remove();
  } finally {
    await worker.close();
    release();
    await holder;
  }
}, 20_000);

it("a successful pod provision resets the provisioning retry budget before execution", async () => {
  const ws = await insertWorkspace();
  await storeSecret("ANTHROPIC_API_KEY", "fake-it-test");
  await seedBuiltInProviders();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id, {
    provisioningRetryCount: 3,
    provisioningRetryAfter: new Date(Date.now() - 1_000),
  });
  vi.mocked(getOrCreateWorkflowPod).mockResolvedValueOnce({
    id: "00000000-0000-4000-8000-000000000001",
    podName: "job-pod-0",
  } as never);
  vi.mocked(startRunInPod).mockRejectedValueOnce(new Error("normal agent error"));

  await processOnce(run.id);

  const row = await getWorkflowRun(run.id);
  expect(row).toMatchObject({
    state: "failed",
    provisioningRetryCount: 0,
    provisioningRetryAfter: null,
  });
  const snapshot = await buildWorldSnapshot({ kind: "standalone", id: run.id });
  expect(reconcileStandalone(snapshot!)).not.toEqual({
    kind: "noop",
    reason: "provisioning_retry_exhausted",
  });
});

it("resets the provisioning retry budget on a user retry and stops at the cap", async () => {
  const ws = await insertWorkspace();
  await storeSecret("ANTHROPIC_API_KEY", "fake-it-test");
  await seedBuiltInProviders();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id);

  await processOnce(run.id);
  let row = await getWorkflowRun(run.id);
  expect(row).toMatchObject({ state: "queued", provisioningRetryCount: 1 });

  // A user retry is a fresh attempt: the retry budget and deadline reset.
  await db.update(workflowRuns).set({ state: "failed" }).where(eq(workflowRuns.id, run.id));
  await retryWorkflowRun(run.id);
  row = await getWorkflowRun(run.id);
  expect(row).toMatchObject({
    state: "queued",
    provisioningRetryCount: 0,
    provisioningRetryAfter: null,
  });

  // Exhausted budget: the next provisioning failure is terminal.
  await db
    .update(workflowRuns)
    .set({ provisioningRetryCount: 3, provisioningRetryAfter: null })
    .where(eq(workflowRuns.id, run.id));
  await processOnce(run.id);
  row = await getWorkflowRun(run.id);
  expect(row).toMatchObject({
    state: "failed",
    provisioningRetryCount: 3,
  });
  expect(row?.finishedAt).toBeInstanceOf(Date);
  expect(await workflowRunQueue.getDelayed()).toEqual([]);
});

it("a terminal provisioning failure clears the deadline and is not auto-retried by the reconciler (#1)", async () => {
  const ws = await insertWorkspace();
  await storeSecret("ANTHROPIC_API_KEY", "fake-it-test");
  await seedBuiltInProviders();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id, {
    provisioningRetryCount: 3,
    provisioningRetryAfter: new Date(Date.now() - 1_000),
  });

  await processOnce(run.id);

  const row = await getWorkflowRun(run.id);
  expect(row).toMatchObject({
    state: "failed",
    provisioningRetryCount: 3,
    provisioningRetryAfter: null,
    finishedAt: expect.any(Date),
  });
  const snapshot = await buildWorldSnapshot({ kind: "standalone", id: run.id });
  expect(reconcileStandalone(snapshot!)).toEqual({
    kind: "noop",
    reason: "provisioning_retry_exhausted",
  });
});

it("requeues a provisioning retry atomically; a failed second transition rolls everything back (#6)", async () => {
  const ws = await insertWorkspace();
  await storeSecret("ANTHROPIC_API_KEY", "fake-it-test");
  await seedBuiltInProviders();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id);

  const fnName = `fail_requeue_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const trgName = `${fnName}_trg`;
  await db.execute(
    sql.raw(
      `CREATE FUNCTION ${fnName}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'requeue write failed'; END; $$ LANGUAGE plpgsql`,
    ),
  );
  await db.execute(
    sql.raw(
      `CREATE TRIGGER ${trgName} BEFORE UPDATE ON tasks FOR EACH ROW WHEN (NEW.id = '${run.id}'::uuid AND OLD.state = 'failed' AND NEW.state = 'queued' AND NEW.provisioning_retry_after IS NOT NULL) EXECUTE FUNCTION ${fnName}()`,
    ),
  );
  try {
    await processOnce(run.id);
  } finally {
    await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trgName} ON tasks`));
    await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fnName}()`));
  }

  // The first CAS (running -> failed with a spent budget) rolled back too.
  const row = await getWorkflowRun(run.id);
  expect(row).toMatchObject({
    state: "running",
    provisioningRetryCount: 0,
    provisioningRetryAfter: null,
  });
});

it("a concurrent state change wins over the provisioning requeue CAS (#6)", async () => {
  const ws = await insertWorkspace();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id, {
    state: "failed",
    errorMessage: "Cancelled by user",
  });

  const requeued = await requeueWorkflowRunAfterProvisioningFailure(
    run.id,
    WorkflowRunState.RUNNING,
    { errorMessage: "transient", provisioningRetryCount: 1, provisioningRetryAfter: new Date() },
    { startedAt: new Date() },
  );

  expect(requeued).toBeNull();
  expect(await getWorkflowRun(run.id)).toMatchObject({
    state: "failed",
    errorMessage: "Cancelled by user",
    provisioningRetryCount: 0,
  });
});

it("writeWorkflowRunCas keeps the provisioning budget only when the patch carries the deadline (#9)", async () => {
  const ws = await insertWorkspace();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id, {
    state: "failed",
    provisioningRetryCount: 2,
    provisioningRetryAfter: new Date(Date.now() + 60_000),
  });

  // `provisioningRetryAfter: null` in the patch is still a provisioning retry
  // (the key is present), so the count survives.
  const kept = await requeueWorkflowRunAfterProvisioningFailure(
    run.id,
    WorkflowRunState.FAILED,
    {
      errorMessage: "transient",
      provisioningRetryCount: 2,
      provisioningRetryAfter: null,
    },
    {},
  );
  expect(kept).toMatchObject({ state: "queued", provisioningRetryCount: 2 });

  await db.update(workflowRuns).set({ state: "failed" }).where(eq(workflowRuns.id, run.id));
  const reset = await retryWorkflowRun(run.id);
  expect(reset).toMatchObject({
    state: "queued",
    provisioningRetryCount: 0,
    provisioningRetryAfter: null,
  });
});

it("a pre-claim failure does not requeue a run that a newer attempt claimed meanwhile", async () => {
  const ws = await insertWorkspace();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id);
  const freshStartedAt = new Date(Date.now() + 1000);
  let claimedMeanwhile = false;
  budget.runBudgetHold.mockImplementationOnce(async () => {
    await withClaimLock([WORKFLOW_CLAIM_KEY], (claim) =>
      claimWorkflowRunIn(
        claim,
        run.id,
        WorkflowRunState.QUEUED,
        WorkflowRunState.RUNNING,
        { startedAt: freshStartedAt, lastActivityAt: freshStartedAt },
        {},
      ),
    );
    await db
      .update(workflowRuns)
      .set({ provisioningRetryCount: 1 })
      .where(eq(workflowRuns.id, run.id));
    claimedMeanwhile = true;
    throw new Error("transient budget lookup failure");
  });

  await processOnce(run.id);

  expect(claimedMeanwhile).toBe(true);
  expect(await getWorkflowRun(run.id)).toMatchObject({
    state: "running",
    startedAt: freshStartedAt,
    provisioningRetryCount: 1,
    errorMessage: null,
  });
});

it("a stale attempt cannot fail a run that was requeued for another attempt", async () => {
  const ws = await insertWorkspace();
  await storeSecret("ANTHROPIC_API_KEY", "fake-it-test");
  await seedBuiltInProviders();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id);
  let rejectPod!: (err: Error) => void;
  const podGate = new Promise<never>((_, reject) => (rejectPod = reject));
  vi.mocked(getOrCreateWorkflowPod).mockClear();
  vi.mocked(getOrCreateWorkflowPod).mockImplementationOnce(() => podGate);

  const processing = processOnce(run.id);
  await vi.waitFor(
    async () => {
      expect(getOrCreateWorkflowPod).toHaveBeenCalled();
      expect((await getWorkflowRun(run.id))?.state).toBe("running");
    },
    { timeout: 5000 },
  );
  const running = await getWorkflowRun(run.id);
  await requeueWorkflowRunAfterProvisioningFailure(
    run.id,
    WorkflowRunState.RUNNING,
    {
      errorMessage: "requeued by test",
      provisioningRetryCount: 1,
      provisioningRetryAfter: null,
    },
    { startedAt: running.startedAt! },
  );
  expect(await getWorkflowRun(run.id)).toMatchObject({
    state: "queued",
    provisioningRetryCount: 1,
    errorMessage: "requeued by test",
  });
  rejectPod(new Error("Temporary pod timeout"));
  await processing;

  expect(await getWorkflowRun(run.id)).toMatchObject({
    state: "queued",
    provisioningRetryCount: 1,
    errorMessage: "requeued by test",
  });
});

it("a stale attempt cannot requeue or fail a newer attempt that claimed the run meanwhile", async () => {
  const ws = await insertWorkspace();
  await storeSecret("ANTHROPIC_API_KEY", "fake-it-test");
  await seedBuiltInProviders();
  const job = await insertWorkflow({ workspaceId: ws.id, maxRetries: 5 });
  const run = await insertWorkflowRun(job.id);
  let rejectPod!: (err: Error) => void;
  const podGate = new Promise<never>((_, reject) => (rejectPod = reject));
  vi.mocked(getOrCreateWorkflowPod).mockClear();
  vi.mocked(getOrCreateWorkflowPod).mockImplementationOnce(() => podGate);

  const processing = processOnce(run.id);
  await vi.waitFor(
    async () => {
      expect(getOrCreateWorkflowPod).toHaveBeenCalled();
      expect((await getWorkflowRun(run.id))?.state).toBe("running");
    },
    { timeout: 5000 },
  );
  const running = await getWorkflowRun(run.id);
  await requeueWorkflowRunAfterProvisioningFailure(
    run.id,
    WorkflowRunState.RUNNING,
    { errorMessage: "requeued by test", provisioningRetryCount: 0, provisioningRetryAfter: null },
    { startedAt: running.startedAt! },
  );
  const newerStartedAt = new Date(Date.now() + 1000);
  await withClaimLock([WORKFLOW_CLAIM_KEY], (claim) =>
    claimWorkflowRunIn(
      claim,
      run.id,
      WorkflowRunState.QUEUED,
      WorkflowRunState.RUNNING,
      { startedAt: newerStartedAt, lastActivityAt: newerStartedAt },
      {},
    ),
  );
  await db
    .update(workflowRuns)
    .set({ provisioningRetryCount: 1, errorMessage: null })
    .where(eq(workflowRuns.id, run.id));
  rejectPod(new Error("Temporary pod timeout"));
  await processing;

  expect(await getWorkflowRun(run.id)).toMatchObject({
    state: "running",
    startedAt: newerStartedAt,
    provisioningRetryCount: 1,
    errorMessage: null,
  });
});
