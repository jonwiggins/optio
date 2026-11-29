/**
 * Issue #856: a StatefulSet repo pod that starts after its creator stopped
 * waiting for it. The creator marks the row `error` before it ever recorded a
 * pod name; the StatefulSet stays, and its controller starts the pod once
 * whatever held it back (a quota, an image pull, a full node) clears. The
 * health sweep must then put the row back in service: nothing else can, since
 * a dispatch refuses an `error` StatefulSet row ("Pod needs recovery") and
 * never reaches the create path again.
 *
 * The row is made the way production makes it — `getOrCreateRepoPod` through
 * `createRepoPodViaStatefulSet`, whose wait for the pod times out — against
 * real Postgres, and recovered by the real sweep; only the cluster is a
 * stand-in (which pods exist, and in which phase).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { podHealthEvents } from "../db/schema.js";

const cluster = vi.hoisted(() => ({
  /** Pod name → what the runtime reports for it. Absent: the pod does not exist (404). */
  pods: new Map<string, "pending" | "running">(),
  /** The Kubernetes API answers 503 to pod status reads. */
  apiDown: false,
  /** Every ensureStatefulSet call that reached the cluster. */
  ensured: [] as string[],
  /** Replaces the creator's wait for the pod. */
  podWait: null as null | ((podName: string) => Promise<void>),
}));

vi.mock("../services/k8s-workload-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/k8s-workload-service.js")>();
  const manager = {
    ensureStatefulSet: async ({ name }: { name: string }) => {
      cluster.ensured.push(name);
      return { name, replicas: 1 };
    },
    scale: async () => {},
    waitForPodRunning: async (podName: string) => {
      if (cluster.podWait) return cluster.podWait(podName);
      cluster.pods.set(podName, "running");
    },
    deleteStatefulSet: async () => {},
  };
  return { ...original, isStatefulSetEnabled: () => true, getWorkloadManager: () => manager };
});
vi.mock("../services/container-service.js", () => ({
  getRuntime: () => ({
    status: async (h: { name: string }) => {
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

import { getOrCreateRepoPod, listRepoPodsForRepo } from "../services/repo-pool-service.js";
import { repoCleanupQueue, sweepPods } from "./repo-cleanup-worker.js";

const NEEDS_RECOVERY = "Pod needs recovery; its persistent workspace is retained";

let n = 0;
const nextRepo = () => `https://github.com/acme/late-start-${++n}-${Date.now()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What a task dispatch asks the repo pool for. */
function pick(repoUrl: string) {
  return getOrCreateRepoPod(repoUrl, "main", {}, undefined, {
    maxAgentsPerPod: 2,
    maxPodInstances: 1,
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
  expect(row).toMatchObject({ state: "error", managedBy: "statefulset", podName: null });
  expect(row.statefulSetName).toBeTruthy();
  return { row, podName: `${row.statefulSetName}-${row.instanceIndex}` };
}

beforeEach(() => {
  cluster.pods.clear();
  cluster.apiDown = false;
  cluster.ensured.length = 0;
  cluster.podWait = null;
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
    // Still refused: a dispatch never looks at the pod of an `error` row.
    await expect(pick(repoUrl)).rejects.toThrow(NEEDS_RECOVERY);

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

  it("stays `error` while the pod does not exist or has not started", async () => {
    const repoUrl = nextRepo();
    const { row, podName } = await creatorTimesOut(repoUrl);

    // No pod yet (the quota still refuses it).
    await sweepPods();
    expect(await onlyRow(repoUrl)).toMatchObject({ id: row.id, state: "error", podName: null });

    // Created, not started (unschedulable, pulling its image).
    cluster.pods.set(podName, "pending");
    await sweepPods();
    expect(await onlyRow(repoUrl)).toMatchObject({ id: row.id, state: "error", podName: null });
    await expect(pick(repoUrl)).rejects.toThrow(NEEDS_RECOVERY);

    // And once it does start, the following sweep recovers it.
    cluster.pods.set(podName, "running");
    await sweepPods();
    expect(await onlyRow(repoUrl)).toMatchObject({ id: row.id, state: "ready", podName });
  });

  it("stays `error` when the cluster can't be asked", async () => {
    const repoUrl = nextRepo();
    const { row, podName } = await creatorTimesOut(repoUrl);
    cluster.pods.set(podName, "running");
    cluster.apiDown = true;

    await sweepPods();

    expect(await onlyRow(repoUrl)).toMatchObject({ id: row.id, state: "error", podName: null });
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
