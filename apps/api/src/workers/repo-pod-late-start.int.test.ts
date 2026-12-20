/**
 * Issue #856: a StatefulSet repo pod that starts after its creator stopped
 * waiting for it. The creator marks the row `error`; the StatefulSet stays,
 * and its controller starts the pod once whatever held it back (a quota, an
 * image pull, a full node) clears. The health sweep must then put the row
 * back in service: nothing else can, since a dispatch refuses an `error`
 * StatefulSet row ("Pod needs recovery") and never reaches the create path
 * again. The sweep only looks at rows that name their pod, so the creator
 * whose wait failed has to leave the name behind.
 *
 * Only that creator: one that failed before the StatefulSet held its spec
 * (the egress policy could not be applied, the StatefulSet could not be
 * written) leaves a row with no name, which must never be put in service,
 * even when a pod from an earlier create is running at that ordinal.
 *
 * Rows are made the way production makes them — `getOrCreateRepoPod` through
 * `createRepoPodViaStatefulSet` — against real Postgres, and recovered by the
 * real sweep; only the cluster is a stand-in (which pods exist, in which
 * phase).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods, podHealthEvents } from "../db/schema.js";

const cluster = vi.hoisted(() => ({
  /** Pod name → what the runtime reports for it. Absent: the pod does not exist (404). */
  pods: new Map<string, "pending" | "running">(),
  /** The Kubernetes API answers 503 to pod status reads. */
  apiDown: false,
  /** Every ensureStatefulSet call that reached the cluster. */
  ensured: [] as string[],
  /** StatefulSet names that exist in the cluster. */
  sets: new Set<string>(),
  /** ensureStatefulSet fails: the Kubernetes API refuses the write. */
  ensureFails: false,
  /** scale fails after ensureStatefulSet succeeded. */
  scaleFails: false,
  /** Runs just before a pod status read is answered. */
  beforeStatus: null as null | ((name: string) => Promise<void>),
  /** Replaces the creator's wait for the pod. */
  podWait: null as null | ((podName: string) => Promise<void>),
}));

vi.mock("../services/k8s-workload-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/k8s-workload-service.js")>();
  const manager = {
    ensureStatefulSet: async ({
      name,
    }: {
      name: string;
      spec?: { annotations?: Record<string, string> };
    }) => {
      if (cluster.ensureFails) throw Object.assign(new Error("Forbidden"), { code: 403 });
      cluster.ensured.push(name);
      cluster.sets.add(name);
      return { name, replicas: 1 };
    },
    scale: async () => {
      if (cluster.scaleFails) throw new Error("scale failed");
    },
    waitForPodRunning: async (podName: string) => {
      if (cluster.podWait) return cluster.podWait(podName);
      cluster.pods.set(podName, "running");
    },
    statefulSetGone: async (name: string) => !cluster.sets.has(name),
    deleteStatefulSet: async (name: string) => {
      cluster.sets.delete(name);
    },
  };
  return { ...original, isStatefulSetEnabled: () => true, getWorkloadManager: () => manager };
});
vi.mock("../services/container-service.js", () => ({
  getRuntime: () => ({
    status: async (h: { name: string }) => {
      if (cluster.beforeStatus) {
        const hook = cluster.beforeStatus;
        cluster.beforeStatus = null;
        await hook(h.name);
      }
      if (cluster.apiDown) throw Object.assign(new Error("Service Unavailable"), { code: 503 });
      const state = cluster.pods.get(h.name);
      if (!state) throw Object.assign(new Error("pods not found"), { code: 404 });
      return { state };
    },
    exec: async () => ({ stdout: (async function* () {})(), close: () => {} }),
    destroy: async () => {},
  }),
}));
// The sweep's other chores, none of them about repo pods.
vi.mock("../services/reconcile-queue.js", () => ({ enqueueReconcile: vi.fn() }));
vi.mock("../services/workflow-pool-service.js", () => ({
  reconcileActiveRunCounts: async () => 0,
  cleanupIdleWorkflowPods: async () => 0,
}));
vi.mock("../services/persistent-agent-pool-service.js", () => ({
  cleanupIdlePersistentAgentPods: async () => 0,
}));
vi.mock("../services/run-home-sweep-service.js", () => ({ sweepFinishedRunHomes: async () => 0 }));
vi.mock("../services/zombie-cleanup-service.js", () => ({
  cleanupZombieWorkflowRuns: async () => 0,
  cleanupOrphanedRepoTasks: async () => 0,
}));
vi.mock("../services/session-service.js", () => ({ cleanupExpiredSessions: async () => 0 }));

import { deletePod } from "../services/agent-pod-pool.js";
import { getOrCreateRepoPod, listRepoPodsForRepo } from "../services/repo-pool-service.js";
import { repoCleanupQueue, sweepPods } from "./repo-cleanup-worker.js";

const NEEDS_RECOVERY = "Pod needs recovery; its persistent workspace is retained";

let n = 0;
const nextRepo = () => `https://github.com/acme/late-start-${++n}-${Date.now()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What a task dispatch asks the repo pool for. */
function pick(repoUrl: string, opts: Parameters<typeof getOrCreateRepoPod>[4] = {}) {
  return getOrCreateRepoPod(repoUrl, "main", {}, undefined, {
    maxAgentsPerPod: 2,
    maxPodInstances: 1,
    ...opts,
  });
}

async function onlyRow(repoUrl: string) {
  const rows = await listRepoPodsForRepo(repoUrl);
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function waitForRow(repoUrl: string) {
  for (let i = 0; i < 100; i++) {
    const rows = await listRepoPodsForRepo(repoUrl);
    if (rows.length) return rows[0];
    await sleep(20);
  }
  throw new Error("the creator never inserted its row");
}

/**
 * The reported start: the StatefulSet is created, its pod is refused (a
 * namespace quota), and the creator's wait for it times out. Returns the row
 * the creator left and the name the StatefulSet gives the pod.
 */
async function creatorTimesOut(repoUrl: string) {
  cluster.podWait = async (podName) => {
    throw new Error(`Timed out waiting for pod ${podName} to reach Running state`);
  };
  await expect(pick(repoUrl)).rejects.toThrow(/Timed out waiting for pod/);
  cluster.podWait = null;
  const row = await onlyRow(repoUrl);
  const podName = `${row.statefulSetName}-${row.instanceIndex}`;
  expect(row).toMatchObject({ state: "error", managedBy: "statefulset", podName });
  return { row, podName };
}

beforeEach(() => {
  cluster.pods.clear();
  cluster.apiDown = false;
  cluster.ensured.length = 0;
  cluster.sets.clear();
  cluster.ensureFails = false;
  cluster.scaleFails = false;
  cluster.beforeStatus = null;
  cluster.podWait = null;
  delete process.env.OPTIO_AGENT_DENIED_EGRESS_CIDRS;
});

afterAll(async () => {
  await repoCleanupQueue.close();
});

describe("a StatefulSet repo pod that starts after its creator gave up (issue #856)", () => {
  it("is put back in service by the next sweep, under the same row", async () => {
    const repoUrl = nextRepo();
    const { row, podName } = await creatorTimesOut(repoUrl);

    // Every dispatch is refused while the row says `error`.
    await expect(pick(repoUrl)).rejects.toThrow(NEEDS_RECOVERY);

    // The quota is raised; the StatefulSet's controller starts the pod.
    cluster.pods.set(podName, "running");

    await sweepPods();

    expect(await onlyRow(repoUrl)).toMatchObject({
      id: row.id,
      state: "ready",
      podName,
      podId: podName,
      errorMessage: null,
    });
    // The next dispatch gets that pod, and nothing was created for it.
    const ensuredBefore = cluster.ensured.length;
    const picked = await pick(repoUrl);
    expect(picked).toMatchObject({ id: row.id, podName, state: "ready" });
    expect(cluster.ensured).toHaveLength(ensuredBefore);

    const events = await db
      .select()
      .from(podHealthEvents)
      .where(eq(podHealthEvents.repoPodId, row.id));
    expect(events.map((e) => e.eventType)).toEqual(["healthy"]);
    expect(events[0].podName).toBe(podName);
  });

  it("is not in service while the pod does not exist or has not started", async () => {
    const repoUrl = nextRepo();
    const { row, podName } = await creatorTimesOut(repoUrl);

    // Created, not started (unschedulable, pulling its image).
    cluster.pods.set(podName, "pending");
    await sweepPods();
    expect(await onlyRow(repoUrl)).toMatchObject({ id: row.id, state: "error" });
    await expect(pick(repoUrl)).rejects.toThrow(NEEDS_RECOVERY);

    // No pod at all (the quota still refuses it): the sweep waits for the
    // StatefulSet to bring it, as for any of its pods that is missing.
    cluster.pods.delete(podName);
    await sweepPods();
    expect((await onlyRow(repoUrl)).state).toBe("provisioning");

    // And once it does start, the following sweep recovers it.
    cluster.pods.set(podName, "running");
    await sweepPods();
    expect(await onlyRow(repoUrl)).toMatchObject({ id: row.id, state: "ready", podName });
    expect(await pick(repoUrl)).toMatchObject({ id: row.id, podName });
  });

  it("stays `error` when the cluster can't be asked", async () => {
    const repoUrl = nextRepo();
    const { row, podName } = await creatorTimesOut(repoUrl);
    cluster.pods.set(podName, "running");
    cluster.apiDown = true;

    await sweepPods();

    expect(await onlyRow(repoUrl)).toMatchObject({ id: row.id, state: "error" });
  });

  /**
   * A pod is running at the ordinal with no row: what a pod restart or a
   * recycle leaves (the row deleted, the StatefulSet kept, its pod started
   * again).
   */
  async function podRunningWithoutRow(repoUrl: string) {
    const first = await pick(repoUrl);
    expect(first).toMatchObject({ state: "ready" });
    await deletePod(first.id);
    if (!first.podName) throw new Error("a ready pod has a name");
    expect(cluster.pods.get(first.podName)).toBe("running");
    return first.podName;
  }

  it("never puts a create that failed to apply its egress policy in service", async () => {
    const repoUrl = nextRepo();
    await podRunningWithoutRow(repoUrl);
    const ensuredBefore = cluster.ensured.length;

    // The restricted policy can't be built, so nothing reaches the cluster.
    process.env.OPTIO_AGENT_DENIED_EGRESS_CIDRS = "not json";
    await expect(pick(repoUrl, { networkPolicy: "restricted" })).rejects.toThrow();
    expect(cluster.ensured).toHaveLength(ensuredBefore);
    expect(await onlyRow(repoUrl)).toMatchObject({ state: "error", podName: null });

    // The older pod is running, without the policy this create asked for.
    await sweepPods();
    await sweepPods();

    expect(await onlyRow(repoUrl)).toMatchObject({ state: "error", podName: null });
    await expect(pick(repoUrl, { networkPolicy: "restricted" })).rejects.toThrow(NEEDS_RECOVERY);
  });

  it("never puts a create that failed to write its StatefulSet in service", async () => {
    const repoUrl = nextRepo();
    await podRunningWithoutRow(repoUrl);

    cluster.ensureFails = true;
    await expect(pick(repoUrl)).rejects.toThrow("Forbidden");
    cluster.ensureFails = false;
    expect(await onlyRow(repoUrl)).toMatchObject({ state: "error", podName: null });

    await sweepPods();
    await sweepPods();

    expect(await onlyRow(repoUrl)).toMatchObject({ state: "error", podName: null });
    await expect(pick(repoUrl)).rejects.toThrow(NEEDS_RECOVERY);
  });

  it("recovers a late-start row even after another row ensured the same StatefulSet", async () => {
    const repoUrl = nextRepo();
    const first = await pick(repoUrl, {
      maxAgentsPerPod: 1,
      maxPodInstances: 2,
      reserveSlot: true,
    });
    expect(first).toMatchObject({ state: "ready", instanceIndex: 0 });

    // The second row's StatefulSet write succeeds, then the scale call fails
    // before its pod name is recorded: a row with no podName that owns the
    // StatefulSet it asked for.
    cluster.scaleFails = true;
    await expect(
      pick(repoUrl, { maxAgentsPerPod: 1, maxPodInstances: 2, reserveSlot: true }),
    ).rejects.toThrow("scale failed");
    cluster.scaleFails = false;
    const rows = await listRepoPodsForRepo(repoUrl);
    const second = rows.find((r) => r.instanceIndex === 1)!;
    expect(second).toMatchObject({
      state: "error",
      podName: null,
      managedBy: "statefulset",
    });
    const secondPodName = `${second.statefulSetName}-1`;
    cluster.pods.set(secondPodName, "running");

    await sweepPods();

    expect((await listRepoPodsForRepo(repoUrl)).find((r) => r.id === second.id)).toMatchObject({
      state: "ready",
      podName: secondPodName,
      errorMessage: null,
    });
  });

  it("does not stomp a row another writer moved to provisioning during the sweep", async () => {
    const repoUrl = nextRepo();
    const { row, podName } = await creatorTimesOut(repoUrl);
    cluster.pods.set(podName, "running");
    cluster.beforeStatus = async () => {
      await db
        .update(agentPods)
        .set({ state: "provisioning", errorMessage: "another writer is provisioning" })
        .where(eq(agentPods.id, row.id));
    };

    await sweepPods();

    expect(await onlyRow(repoUrl)).toMatchObject({
      id: row.id,
      state: "provisioning",
      errorMessage: "another writer is provisioning",
    });
  });

  it("leaves a row whose creator is still waiting for the pod alone", async () => {
    const repoUrl = nextRepo();
    let podStarted!: () => void;
    cluster.podWait = (podName) =>
      new Promise<void>((resolve) => {
        podStarted = () => {
          cluster.pods.set(podName, "running");
          resolve();
        };
      });
    const creating = pick(repoUrl);
    const row = await waitForRow(repoUrl);
    expect(row).toMatchObject({ state: "provisioning", podName: null });
    // The pod is up before the creator has noticed.
    cluster.pods.set(`${row.statefulSetName}-${row.instanceIndex}`, "running");

    await sweepPods();

    // The creator's row to finish: the sweep did not mark it for it.
    expect(await onlyRow(repoUrl)).toMatchObject({ state: "provisioning", podName: null });
    for (let i = 0; i < 100 && !podStarted; i++) await sleep(20);
    podStarted();
    expect(await creating).toMatchObject({ id: row.id, state: "ready" });
  });
});
