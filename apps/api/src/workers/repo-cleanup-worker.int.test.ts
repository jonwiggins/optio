import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { TaskState } from "@optio/shared";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { podHealthEvents, prReviewRuns, prReviews, taskEvents } from "../db/schema.js";
import { insertTask, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { getTask, transitionTask } from "../services/task-service.js";

// Exercise the sweep's real Postgres queries and task transitions, without
// touching pods. Local task activity lives on the terminal, so old task-row
// timestamps must never trigger the pod worker's stall/recovery policy.
// The worktree test adds one ready repo pod whose runtime lists worktrees and
// records the scripts the sweep runs in it.
const fakePods = vi.hoisted(() => ({
  repoPods: [] as Array<Record<string, unknown>>,
  worktreeIds: [] as string[],
  execScripts: [] as string[],
  // Runs between the sweep's read of a task and its claim of the removal.
  beforeClaim: null as null | ((taskId: string) => Promise<void>),
}));
vi.mock("../services/container-service.js", () => ({
  getRuntime: () => ({
    status: async () => ({ state: "running" }),
    exec: async (_target: unknown, command: string[]) => {
      const script = command[command.length - 1];
      fakePods.execScripts.push(script);
      const output = script.startsWith("ls /workspace/tasks/")
        ? fakePods.worktreeIds.join("\n")
        : "";
      return {
        stdout: (async function* () {
          if (output) yield Buffer.from(output);
        })(),
        close: () => {},
      };
    },
  }),
}));
vi.mock("../services/reconcile-queue.js", () => ({ enqueueReconcile: vi.fn() }));
vi.mock("../services/repo-pool-service.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../services/repo-pool-service.js")>();
  return {
    ...real,
    claimWorktreeRemoval: async (...args: Parameters<typeof real.claimWorktreeRemoval>) => {
      await fakePods.beforeClaim?.(args[0]);
      return real.claimWorktreeRemoval(...args);
    },
    listRepoPods: async () => fakePods.repoPods,
    reconcileActiveTaskCounts: async () => 0,
    cleanupIdleRepoPods: async () => 0,
    releaseWaitingRepoPods: async () => 0,
  };
});
vi.mock("../services/workflow-pool-service.js", () => ({
  reconcileActiveRunCounts: async () => 0,
  cleanupIdleWorkflowPods: async () => 0,
}));
vi.mock("../services/persistent-agent-pool-service.js", () => ({
  cleanupIdlePersistentAgentPods: async () => 0,
}));
vi.mock("../services/run-home-sweep-service.js", () => ({
  sweepFinishedRunHomes: async () => 0,
}));
vi.mock("../services/zombie-cleanup-service.js", () => ({
  cleanupZombieWorkflowRuns: async () => 0,
  cleanupOrphanedRepoTasks: async () => 0,
}));
vi.mock("../services/session-service.js", () => ({ cleanupExpiredSessions: async () => 0 }));

import { repoCleanupQueue, sweepPods } from "./repo-cleanup-worker.js";

afterAll(async () => {
  await repoCleanupQueue.close();
});

describe("pod cleanup leaves Local task liveness to its daemon", () => {
  it("ignores old Local rows while still detecting stale and stalled pod tasks", async () => {
    const old = new Date(Date.now() - 20 * 60_000);
    const local = await Promise.all(
      (["running", "provisioning"] as const).map((state) =>
        insertTask({
          state,
          runTarget: "local",
          updatedAt: old,
          lastActivityAt: old,
          activitySubstate: "active",
        }),
      ),
    );
    const podRunning = await insertTask({ state: "running", updatedAt: old });
    const podProvisioning = await insertTask({ state: "provisioning", updatedAt: old });
    const podSilent = await insertTask({
      state: "running",
      lastActivityAt: old,
      updatedAt: new Date(),
    });
    // A worker streams this one (a live attachment lease): its silence is the
    // reconciler's to judge, by its own stall threshold, not this sweep's.
    const podStreamed = await insertTask({
      state: "running",
      updatedAt: old,
      attachedBy: "api-1/hold",
      attachLeaseUntil: new Date(Date.now() + 60_000),
    });
    // Its API restarted: the lease is just over and the attach sweep has not
    // come round yet. One nobody came back for is this sweep's after all.
    const detached = { state: "running", updatedAt: old, attachedBy: "api-1/hold" } as const;
    const podRestarting = await insertTask({
      ...detached,
      execState: "started",
      attachLeaseUntil: new Date(Date.now() - 5_000),
    });
    const podAbandoned = await insertTask({
      ...detached,
      execState: "started",
      attachLeaseUntil: old,
    });
    const podNeverStarted = await insertTask({
      ...detached,
      attachLeaseUntil: new Date(Date.now() - 5_000),
    });
    // …and this one is silent but its processes are working.
    const podQuietWork = await insertTask({
      state: "running",
      lastActivityAt: old,
      lastProgressAt: new Date(Date.now() - 20_000),
      updatedAt: new Date(),
    });

    await sweepPods();

    for (const task of local) {
      expect(await getTask(task.id)).toMatchObject({
        state: task.state,
        activitySubstate: "active",
        errorMessage: null,
        worktreeState: null,
        updatedAt: old,
      });
    }
    expect(
      await db
        .select()
        .from(taskEvents)
        .where(
          inArray(
            taskEvents.taskId,
            local.map((t) => t.id),
          ),
        ),
    ).toEqual([]);
    expect(await getTask(podRunning.id)).toMatchObject({
      state: "needs_attention",
      worktreeState: "preserved",
    });
    expect(await getTask(podProvisioning.id)).toMatchObject({
      state: "failed",
      worktreeState: "preserved",
    });
    expect(await getTask(podSilent.id)).toMatchObject({
      state: "running",
      activitySubstate: "stalled",
    });
    expect(await getTask(podStreamed.id)).toMatchObject({
      state: "running",
      worktreeState: null,
      updatedAt: old,
    });
    expect(await getTask(podRestarting.id)).toMatchObject({ state: "running", updatedAt: old });
    for (const left of [podAbandoned, podNeverStarted]) {
      expect(await getTask(left.id)).toMatchObject({ state: "needs_attention" });
    }
    expect(await getTask(podQuietWork.id)).toMatchObject({
      state: "running",
      activitySubstate: "active",
    });
  });
});

describe("worktree sweep and PR review runs", () => {
  afterEach(() => {
    fakePods.repoPods.length = 0;
    fakePods.worktreeIds.length = 0;
    fakePods.execScripts.length = 0;
    fakePods.beforeClaim = null;
  });

  // The activity feed shows a pod event to its pod's workspace only.
  it("records a pod health event in the pod's workspace", async () => {
    const ws = await insertWorkspace();
    const podId = randomUUID();
    fakePods.repoPods.push({
      id: podId,
      pool: "repo",
      poolKey: "https://github.com/it-org/ws-pod",
      workspaceId: ws.id,
      podName: "optio-repo-ws-0",
      podId: "optio-repo-ws-0",
      state: "ready",
      managedBy: "bare-pod",
    });
    fakePods.worktreeIds.push(randomUUID());

    await sweepPods();

    const events = await db
      .select()
      .from(podHealthEvents)
      .where(eq(podHealthEvents.repoPodId, podId));
    expect(events.map((e) => [e.eventType, e.workspaceId])).toEqual([["orphan_cleaned", ws.id]]);
  });

  // Regression: a PR review run's worktree is keyed by the run id, which has
  // no tasks row, so the sweep deleted it as an orphan while the review agent
  // was still working in it.
  it("keeps an in-flight review's worktree and removes a finished review's", async () => {
    const [review] = await db
      .insert(prReviews)
      .values({
        prUrl: "https://github.com/it-org/it-repo/pull/7",
        prNumber: 7,
        repoOwner: "it-org",
        repoName: "it-repo",
        repoUrl: "https://github.com/it-org/it-repo",
        headSha: "3f9c2e1d8b7a6c5e4f3a2b1c0d9e8f7a6b5c4d3e",
      })
      .returning();
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
    const [inFlightRun, finishedRun] = await db
      .insert(prReviewRuns)
      .values([
        { prReviewId: review.id, state: "running", updatedAt: tenMinutesAgo },
        { prReviewId: review.id, state: "completed", updatedAt: tenMinutesAgo },
      ])
      .returning();
    fakePods.repoPods.push({
      id: randomUUID(),
      pool: "repo",
      poolKey: review.repoUrl,
      podName: "optio-repo-it-0",
      podId: "optio-repo-it-0",
      state: "ready",
      managedBy: "bare-pod",
    });
    fakePods.worktreeIds.push(inFlightRun.id, finishedRun.id);

    await sweepPods();

    const removals = fakePods.execScripts.filter((script) =>
      script.includes("git worktree remove"),
    );
    expect(removals).toHaveLength(1);
    expect(removals[0]).toContain(`/workspace/tasks/${finishedRun.id}`);
  });

  // Regression (#808): a worktree is preserved while its PR is open so the
  // agent can be resumed in it. Once the PR merged and the task completed,
  // nothing cleared `preserved`, so the sweep skipped the worktree forever.
  it("removes a completed task's preserved worktree and keeps one that can still be resumed", async () => {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
    const merged = await insertTask({
      state: "completed",
      worktreeState: "preserved",
      updatedAt: tenMinutesAgo,
    });
    const lost = await insertTask({
      state: "failed",
      worktreeState: "preserved",
      updatedAt: tenMinutesAgo,
    });
    fakePods.repoPods.push({
      id: randomUUID(),
      pool: "repo",
      poolKey: merged.repoUrl,
      podName: "optio-repo-it-1",
      podId: "optio-repo-it-1",
      state: "ready",
      managedBy: "bare-pod",
    });
    fakePods.worktreeIds.push(merged.id, lost.id);

    await sweepPods();

    const removals = fakePods.execScripts.filter((script) =>
      script.includes("git worktree remove"),
    );
    expect(removals).toHaveLength(1);
    expect(removals[0]).toContain(`/workspace/tasks/${merged.id}`);
    expect(await getTask(merged.id)).toMatchObject({ worktreeState: "removed" });
    expect(await getTask(lost.id)).toMatchObject({ state: "failed", worktreeState: "preserved" });
  });

  // #808, opt-in: OPTIO_PRESERVED_WORKTREE_RETENTION_MS releases a cancelled
  // or failed task's preserved worktree once the task has not been touched
  // for that long; one still within it, or that needs recovery, stays.
  it("removes a cancelled or failed task's preserved worktree past the opt-in retention", async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    const failed = await insertTask({
      state: "failed",
      worktreeState: "preserved",
      updatedAt: twoHoursAgo,
    });
    const cancelled = await insertTask({
      state: "cancelled",
      worktreeState: "preserved",
      updatedAt: twoHoursAgo,
    });
    const recent = await insertTask({
      state: "failed",
      worktreeState: "preserved",
      updatedAt: new Date(Date.now() - 10 * 60_000),
    });
    const recovery = await insertTask({
      state: "failed",
      worktreeState: "preserved",
      recoveryRequired: true,
      updatedAt: twoHoursAgo,
    });
    fakePods.repoPods.push({
      id: randomUUID(),
      pool: "repo",
      poolKey: failed.repoUrl,
      podName: "optio-repo-it-1",
      podId: "optio-repo-it-1",
      state: "ready",
      managedBy: "bare-pod",
    });
    fakePods.worktreeIds.push(failed.id, cancelled.id, recent.id, recovery.id);
    const removals = () =>
      fakePods.execScripts.filter((script) => script.includes("git worktree remove"));

    // Unset: nothing is released.
    await sweepPods();
    expect(removals()).toHaveLength(0);

    vi.stubEnv("OPTIO_PRESERVED_WORKTREE_RETENTION_MS", String(60 * 60_000));
    try {
      await sweepPods();
    } finally {
      vi.unstubAllEnvs();
    }

    expect(removals()).toHaveLength(2);
    expect(removals().join("\n")).toContain(`/workspace/tasks/${failed.id}`);
    expect(removals().join("\n")).toContain(`/workspace/tasks/${cancelled.id}`);
    expect(await getTask(failed.id)).toMatchObject({ state: "failed", worktreeState: "removed" });
    expect(await getTask(cancelled.id)).toMatchObject({
      state: "cancelled",
      worktreeState: "removed",
    });
    expect(await getTask(recent.id)).toMatchObject({ worktreeState: "preserved" });
    expect(await getTask(recovery.id)).toMatchObject({ worktreeState: "preserved" });
  });

  // The sweep decides from a row it read a moment earlier. A retry that
  // lands in between must keep its worktree, and its state must not be
  // overwritten with `removed`.
  it("leaves the worktree alone when the task was retried after the sweep read it", async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    const retried = await insertTask({
      state: "failed",
      worktreeState: "preserved",
      updatedAt: twoHoursAgo,
    });
    const untouched = await insertTask({
      state: "failed",
      worktreeState: "preserved",
      updatedAt: twoHoursAgo,
    });
    fakePods.repoPods.push({
      id: randomUUID(),
      pool: "repo",
      poolKey: retried.repoUrl,
      podName: "optio-repo-it-2",
      podId: "optio-repo-it-2",
      state: "ready",
      managedBy: "bare-pod",
    });
    fakePods.worktreeIds.push(retried.id, untouched.id);
    fakePods.beforeClaim = async (taskId) => {
      if (taskId === retried.id) await transitionTask(retried.id, TaskState.QUEUED, "user_retry");
    };

    vi.stubEnv("OPTIO_PRESERVED_WORKTREE_RETENTION_MS", String(60 * 60_000));
    try {
      await sweepPods();
    } finally {
      vi.unstubAllEnvs();
    }

    const removals = fakePods.execScripts.filter((s) => s.includes("git worktree remove"));
    expect(removals).toHaveLength(1);
    expect(removals[0]).toContain(`/workspace/tasks/${untouched.id}`);
    expect(await getTask(retried.id)).toMatchObject({
      state: "queued",
      worktreeState: "preserved",
    });
    expect(await getTask(untouched.id)).toMatchObject({
      state: "failed",
      worktreeState: "removed",
    });
  });
});
