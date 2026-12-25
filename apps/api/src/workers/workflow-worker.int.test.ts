import { afterAll, expect, it, vi } from "vitest";
import { reconcileStandalone } from "@optio/shared";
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
import { getWorkflowRun, retryWorkflowRun, updateWorkflow } from "../services/workflow-service.js";
import { getOrCreateWorkflowPod } from "../services/workflow-pool-service.js";
import { startWorkflowWorker, workflowRunQueue } from "./workflow-worker.js";

// Run the real queue and claims against this file's Redis and Postgres.
// Stop at the pod boundary even if a setup check regresses.
vi.mock("../services/workflow-pool-service.js", () => ({
  getOrCreateWorkflowPod: vi.fn().mockRejectedValue(new Error("Temporary pod timeout")),
}));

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

  // A transient provisioning error still uses the normal delayed retry.
  expect(getOrCreateWorkflowPod).toHaveBeenCalledOnce();
  expect(await workflowRunQueue.getDelayed()).toMatchObject([
    { data: { workflowRunId: run.id }, opts: { delay: expect.any(Number) } },
  ]);
  expect(await getWorkflowRun(run.id)).toMatchObject({ state: "queued", provisioningRetries: 1 });
});
