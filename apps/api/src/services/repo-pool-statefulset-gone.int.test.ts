/**
 * Issue #835: a repo pod's row whose StatefulSet was deleted behind Optio's
 * back. Rows are made the way production makes them — `getOrCreateRepoPod`
 * through `createRepoPodViaStatefulSet`, the health sweep's own updates,
 * `markPodError` from a failed create — against real Postgres; only the
 * cluster is a stand-in (which StatefulSets exist, which pods run).
 *
 * The row must be provisioned again under its own id when, and only when,
 * the cluster says the StatefulSet does not exist. A pod that is merely not
 * running, or a cluster that can't be asked, leaves everything as it was:
 * the row is kept and its workspace retained for recovery.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods, tasks } from "../db/schema.js";

const cluster = vi.hoisted(() => ({
  /** StatefulSet name → replicas. */
  sets: new Map<string, number>(),
  /** Names of the pods that are running. */
  running: new Set<string>(),
  /** Run-only PVC retention policies reaching the API server. */
  policies: new Map<string, unknown>(),
  dropPolicy: false,
  holdDelete: false,
  beforeDelete: null as null | (() => Promise<void>),
  /** Every ensureStatefulSet call that reached the cluster. */
  ensured: [] as string[],
  /** How many times the StatefulSet's existence was asked about. */
  asked: 0,
  /** The Kubernetes API answers 503 to the existence check. */
  apiDown: false,
  /** Runs before ensureStatefulSet reaches the cluster (a creator that hangs or dies). */
  beforeEnsure: null as null | (() => Promise<void>),
  /** Replaces the wait for the pod (a creator still waiting, or timing out). */
  podWait: null as null | ((podName: string) => Promise<void>),
  /**
   * Use the real K8sWorkloadManager (its own ensureStatefulSet, scale,
   * statefulSetGone and pod wait) over a stand-in for the Kubernetes API.
   */
  realManager: false,
  /** StatefulSet creates the stand-in API answered 409. */
  conflicts: 0,
  /** StatefulSet creates the stand-in API accepted. */
  creates: 0,
  /**
   * Runs when a StatefulSet create reaches the stand-in API, before it is
   * answered (holds creators there: see `holdCreatesUntil`).
   */
  atCreate: null as null | (() => Promise<void>),
  /** The stand-in API has no pod for any StatefulSet yet (the controller is slow). */
  podsHeld: false,
}));

vi.mock("./k8s-workload-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./k8s-workload-service.js")>();
  const status = (code: number, message: string) => Object.assign(new Error(message), { code });
  // The Kubernetes API as the real manager calls it, over the same cluster.
  const real = Object.assign(Object.create(original.K8sWorkloadManager.prototype), {
    namespace: "optio",
    appsApi: {
      deleteNamespacedStatefulSet: async ({ name }: { name: string }) => {
        await cluster.beforeDelete?.();
        if (!cluster.holdDelete) cluster.sets.delete(name);
      },
      readNamespacedStatefulSet: async ({ name }: { name: string }) => {
        if (!cluster.sets.has(name)) throw status(404, "statefulsets not found");
        return {
          spec: {
            replicas: cluster.sets.get(name),
            template: undefined,
            persistentVolumeClaimRetentionPolicy: cluster.policies.get(name),
          },
        };
      },
      createNamespacedStatefulSet: async ({
        body,
      }: {
        body: {
          metadata: { name: string };
          spec: { replicas: number; persistentVolumeClaimRetentionPolicy?: unknown };
        };
      }) => {
        if (cluster.atCreate) await cluster.atCreate();
        if (cluster.sets.has(body.metadata.name)) {
          cluster.conflicts++;
          throw status(409, "statefulsets already exists");
        }
        cluster.creates++;
        cluster.ensured.push(body.metadata.name);
        cluster.sets.set(body.metadata.name, body.spec.replicas);
        if (cluster.dropPolicy) delete body.spec.persistentVolumeClaimRetentionPolicy;
        cluster.policies.set(body.metadata.name, body.spec.persistentVolumeClaimRetentionPolicy);
        return body;
      },
      replaceNamespacedStatefulSet: async () => {},
      readNamespacedStatefulSetScale: async ({ name }: { name: string }) => {
        if (!cluster.sets.has(name)) throw status(404, "statefulsets not found");
        return { spec: { replicas: cluster.sets.get(name) } };
      },
      replaceNamespacedStatefulSetScale: async ({
        name,
        body,
      }: {
        name: string;
        body: { spec: { replicas: number } };
      }) => {
        cluster.sets.set(name, body.spec.replicas);
      },
    },
    coreApi: {
      deleteNamespacedService: async () => ({}),
      readNamespacedService: async () => ({}),
      readNamespacedPersistentVolumeClaim: async () => {
        throw status(404, "persistentvolumeclaims not found");
      },
      // The controller starts every replica the StatefulSet asks for.
      readNamespacedPodStatus: async ({ name }: { name: string }) => {
        const set = name.replace(/-\d+$/, "");
        const ordinal = Number(name.slice(set.length + 1));
        if (cluster.podsHeld || ordinal >= (cluster.sets.get(set) ?? 0)) {
          throw status(404, "pods not found");
        }
        cluster.running.add(name);
        return { status: { phase: "Running" } };
      },
    },
  });
  const fake = {
    ensureStatefulSet: async ({ name }: { name: string }) => {
      if (cluster.beforeEnsure) await cluster.beforeEnsure();
      cluster.ensured.push(name);
      if (!cluster.sets.has(name)) cluster.sets.set(name, 1);
      return { name, replicas: cluster.sets.get(name)! };
    },
    scale: async (name: string, replicas: number) => {
      cluster.sets.set(name, replicas);
    },
    waitForPodRunning: async (podName: string) => {
      if (cluster.podWait) return cluster.podWait(podName);
      // The controller starts the replica.
      cluster.running.add(podName);
    },
    statefulSetGone: async (name: string) => {
      cluster.asked++;
      if (cluster.apiDown) throw Object.assign(new Error("Service Unavailable"), { code: 503 });
      return !cluster.sets.has(name);
    },
    deleteStatefulSet: async (name: string) => {
      cluster.sets.delete(name);
    },
    statefulSetKeepsClaims: async (name: string) =>
      (cluster.policies.get(name) as { whenDeleted?: string } | undefined)?.whenDeleted !==
      "Delete",
  };
  return {
    ...original,
    isStatefulSetEnabled: () => true,
    getWorkloadManager: () => (cluster.realManager ? real : fake),
  };
});
// The idle reaper also deletes network policies and config maps. Never let
// its kubectl calls reach the developer's cluster.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn((_bin: string, _args: string[], cb: () => void) => cb()),
}));
vi.mock("./container-service.js", () => ({
  getRuntime: () => ({
    status: async (h: { name: string }) => {
      if (!cluster.running.has(h.name)) {
        throw Object.assign(new Error("pods not found"), { code: 404 });
      }
      return { state: "running" };
    },
    exec: async () => ({ stdout: (async function* () {})(), close: () => {} }),
    destroy: async () => {},
  }),
}));
// The sweep's other chores, none of them about repo pods.
vi.mock("./reconcile-queue.js", () => ({ enqueueReconcile: vi.fn() }));
vi.mock("./workflow-pool-service.js", () => ({
  reconcileActiveRunCounts: async () => 0,
  cleanupIdleWorkflowPods: async () => 0,
}));
vi.mock("./persistent-agent-pool-service.js", () => ({
  cleanupIdlePersistentAgentPods: async () => 0,
}));
vi.mock("./run-home-sweep-service.js", () => ({ sweepFinishedRunHomes: async () => 0 }));
vi.mock("./zombie-cleanup-service.js", () => ({
  cleanupZombieWorkflowRuns: async () => 0,
  cleanupOrphanedRepoTasks: async () => 0,
}));
vi.mock("./session-service.js", () => ({ cleanupExpiredSessions: async () => 0 }));

import * as podPool from "./agent-pod-pool.js";
import {
  cleanupIdleRepoPods,
  getOrCreateRepoPod,
  listRepoPodsForRepo,
  releaseWaitingRepoPods,
} from "./repo-pool-service.js";
import { repoCleanupQueue, sweepPods } from "../workers/repo-cleanup-worker.js";

const RECOVERING = "Pod is recovering; its persistent workspace is retained";
const NEEDS_RECOVERY = "Pod needs recovery; its persistent workspace is retained";

let n = 0;
const nextRepo = () => `https://github.com/acme/sts-gone-${++n}-${Date.now()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What a task dispatch asks the repo pool for. */
function pick(repoUrl: string, opts: Parameters<typeof getOrCreateRepoPod>[4] = {}) {
  return getOrCreateRepoPod(repoUrl, "main", {}, undefined, {
    maxAgentsPerPod: 2,
    maxPodInstances: 1,
    ...opts,
  });
}

/** The StatefulSet controller starts every replica the object asks for. */
function controllerStartsReplicas(name: string) {
  for (let i = 0; i < (cluster.sets.get(name) ?? 0); i++) cluster.running.add(`${name}-${i}`);
}

/** `kubectl delete sts`: the object is gone, and its pods with it. Volume claims stay. */
function deleteStatefulSet(name: string) {
  cluster.sets.delete(name);
  for (const podName of [...cluster.running]) {
    if (podName.startsWith(`${name}-`)) cluster.running.delete(podName);
  }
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

/** The row has been there a while (its creator is long past creating the StatefulSet). */
async function age(podId: string, ms: number) {
  await db
    .update(agentPods)
    .set({ createdAt: new Date(Date.now() - ms) })
    .where(eq(agentPods.id, podId));
}

/** Whether a pick is still waiting after `ms` (it neither returned nor threw). */
async function stillWaiting(p: Promise<unknown>, ms = 2_500): Promise<boolean> {
  return Promise.race([
    p.then(
      () => false,
      () => false,
    ),
    sleep(ms).then(() => true),
  ]);
}

/**
 * Holds every StatefulSet create at the stand-in API until `count` of them
 * are there at once, then answers them all: each creator has by then read
 * "not found" and sent its create, whatever the machine's load did to their
 * timing. If they never meet (`timeoutMs`), the held ones are let go so the
 * test ends, and `together()` says how many met.
 */
function holdCreatesUntil(count: number, timeoutMs = 20_000) {
  let waiting = 0;
  let together = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const timer = setTimeout(open, timeoutMs);
  cluster.atCreate = async () => {
    together = Math.max(together, ++waiting);
    if (waiting >= count) open();
    await opened;
    waiting--;
  };
  return {
    together: () => together,
    release: () => {
      clearTimeout(timer);
      open();
    },
  };
}

/** Waits until `done()` holds; throws `what` when it never does. */
async function until(done: () => boolean, what: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(what);
    await sleep(10);
  }
}

/**
 * Runs `between` after pickPod has read the pool's rows for its loop and
 * before it reads them again for the instance limit — the moment the health
 * sweep has to land in for a pick to meet a provisioning row there.
 */
function betweenPoolReads(between: () => Promise<void>) {
  const select = db.select.bind(db);
  let reads = 0;
  const spy = vi.spyOn(db, "select").mockImplementation(((...args: []) => {
    const query = select(...args);
    if (++reads !== 2) return query;
    spy.mockRestore();
    return {
      from: (table: never) => ({
        where: (cond: never) => ({
          orderBy: (order: never) =>
            between().then(() =>
              select(...args)
                .from(table)
                .where(cond)
                .orderBy(order),
            ),
        }),
      }),
    };
  }) as never);
}

beforeEach(() => {
  cluster.ensured.length = 0;
  cluster.dropPolicy = false;
  cluster.beforeDelete = null;
  cluster.holdDelete = false;
  cluster.asked = 0;
  cluster.apiDown = false;
  cluster.beforeEnsure = null;
  cluster.podWait = null;
  cluster.realManager = false;
  cluster.conflicts = 0;
  cluster.creates = 0;
  cluster.atCreate = null;
  cluster.podsHeld = false;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await repoCleanupQueue.close();
});

describe("run-scoped StatefulSets", () => {
  it("isolates tasks and reviews, keeps a retry in its boundary, and releases only idle runs", async () => {
    cluster.realManager = true;
    const repo = nextRepo();
    const first = await pick(repo, { run: { id: "a", podScope: "run" } });
    const second = await pick(repo, {
      run: { id: "b", podScope: "run" },
      preferredPodId: first.id,
    });
    const review = await pick(repo, {
      run: { id: "a", podScope: "run" },
      isolationPurpose: "review",
    });
    const shared = await pick(repo, { run: { id: "c", podScope: "repo" } });
    expect(new Set([first, second, review, shared].map((p) => p.statefulSetName)).size).toBe(4);
    for (const pod of [first, second, review]) {
      expect(cluster.policies.get(pod.statefulSetName!)).toEqual({
        whenDeleted: "Delete",
        whenScaled: "Delete",
      });
    }
    expect(cluster.policies.get(shared.statefulSetName!)).toBeUndefined();

    // An admin changes the repo setting between attempts. The old worktree
    // still belongs to this run, only while its permission boundary matches.
    const retry = { run: { id: "a", podScope: "repo" as const }, preferredPodId: first.id };
    expect((await pick(repo, retry)).id).toBe(first.id);
    expect((await pick(repo, { ...retry, credentialProfile: ["changed"] })).id).not.toBe(first.id);
    expect(
      (await pick(repo, { run: { id: "c", podScope: "run" }, preferredPodId: shared.id })).id,
    ).toBe(shared.id);

    await db.insert(tasks).values({
      title: "unmerged",
      prompt: "work",
      repoUrl: repo,
      agentType: "claude-code",
      lastPodId: first.id,
      state: "pr_opened",
      worktreeState: "preserved",
    });
    const idle = async () =>
      (await podPool.idlePods("repo", new Date(Date.now() + 60000))).map((p) => p.id);
    expect(await idle()).toContain(second.id);
    expect(await idle()).not.toContain(first.id);
    await db.update(tasks).set({ state: "completed" }).where(eq(tasks.lastPodId, first.id));
    expect(await idle()).toContain(first.id);
  });

  it("keeps the pod and its claims if a retry reserves after the idle scan", async () => {
    cluster.realManager = true;
    const repo = nextRepo();
    const run = { id: randomUUID(), podScope: "run" as const };
    const first = await pick(repo, { run });
    const old = new Date(Date.now() - 86_400_000);
    await db.update(agentPods).set({ updatedAt: old }).where(eq(agentPods.id, first.id));
    await db.insert(tasks).values({
      id: run.id,
      title: "retry",
      prompt: "work",
      repoUrl: repo,
      agentType: "claude-code",
      lastPodId: first.id,
      state: "failed",
      worktreeState: "removed",
      updatedAt: old,
    });
    const original = podPool.idlePods;
    vi.spyOn(podPool, "idlePods").mockImplementationOnce(async (pool, cutoff) => {
      const rows = await original(pool, cutoff);
      expect(rows.map((p) => p.id)).toContain(first.id);
      await db.update(tasks).set({ state: "provisioning" }).where(eq(tasks.id, run.id));
      const retry = await pick(repo, { run, preferredPodId: first.id, reserveSlot: true });
      expect(retry).toMatchObject({ id: first.id, activeCount: 1 });
      return rows;
    });
    await cleanupIdleRepoPods();
    expect(await podPool.getPod(first.id)).toMatchObject({ state: "ready", activeCount: 1 });
    expect(cluster.sets.has(first.statefulSetName!)).toBe(true);
  });

  it("fences a claimed pod through a failed delete and retries cleanup before allowing a fresh pick", async () => {
    cluster.realManager = true;
    const repo = nextRepo();
    const run = { id: randomUUID(), podScope: "run" as const };
    const first = await pick(repo, { run });
    await db
      .update(agentPods)
      .set({ updatedAt: new Date(Date.now() - 86_400_000) })
      .where(eq(agentPods.id, first.id));
    const retry = () =>
      pick(repo, { run, preferredPodId: first.id, reserveSlot: true, maxPodInstances: 3 });
    let during: unknown;
    cluster.beforeDelete = async () => {
      during = await retry().catch((err: unknown) => err);
      throw new Error("temporary cluster failure");
    };
    await cleanupIdleRepoPods();
    expect(during).toBeInstanceOf(Error);
    expect(await podPool.getPod(first.id)).toMatchObject({ state: "terminating", activeCount: 0 });
    expect(await podPool.acquireSlot(first.id)).toBeNull();
    expect(await podPool.markPodProvisioning(first.id)).toBeNull();
    await expect(retry()).rejects.toThrow(/retired/);
    expect(cluster.creates).toBe(1);
    cluster.beforeDelete = null;
    cluster.holdDelete = true;
    await cleanupIdleRepoPods();
    await expect(retry()).rejects.toThrow(/retired/);
    cluster.holdDelete = false;
    await cleanupIdleRepoPods();
    expect(await podPool.getPod(first.id)).toBeNull();
    expect(cluster.sets.has(first.statefulSetName!)).toBe(false);
    const fresh = await retry();
    expect(fresh.id).not.toBe(first.id);
    expect(fresh.activeCount).toBe(1);
  });

  it("cannot scale across a new ordinal published after choosing the tail", async () => {
    cluster.realManager = true;
    const repo = nextRepo();
    const run = { id: "shared", podScope: "repo" as const };
    const first = await pick(repo, { run });
    await db
      .update(agentPods)
      .set({ updatedAt: new Date(Date.now() - 86_400_000) })
      .where(eq(agentPods.id, first.id));
    const original = podPool.retireIdleRepoPods;
    let published: string | undefined;
    vi.spyOn(podPool, "retireIdleRepoPods").mockImplementationOnce(async (...args) => {
      const next = await podPool.insertPod({
        pool: "repo",
        poolKey: first.poolKey,
        managedBy: "statefulset",
        instanceIndex: 1,
        statefulSetName: first.statefulSetName,
        isolationKey: first.isolationKey,
      });
      published = next.id;
      return original(...args);
    });
    await cleanupIdleRepoPods();
    expect(published).toBeDefined();
    expect(cluster.sets.has(first.statefulSetName!)).toBe(true);
    expect(await podPool.getPod(first.id)).toMatchObject({ state: "ready" });
  });

  it("starts no replicas if the cluster silently drops the retention policy", async () => {
    cluster.realManager = true;
    cluster.dropPolicy = true;
    await expect(pick(nextRepo(), { run: { id: "a", podScope: "run" } })).rejects.toThrow(
      "PVC retention policy",
    );
    expect(cluster.ensured).toHaveLength(1);
    expect(cluster.sets.has(cluster.ensured[0])).toBe(false);
    expect(cluster.running.has(`${cluster.ensured[0]}-0`)).toBe(false);
  });
});

describe("a repo pod whose StatefulSet no longer exists is provisioned again under its row", () => {
  it("a row left provisioning by a creator that died before creating the StatefulSet", async () => {
    const repo = nextRepo();
    // The creator inserts its row and dies before the StatefulSet exists.
    cluster.beforeEnsure = () => new Promise<void>(() => {});
    void pick(repo).catch(() => {});
    const left = await waitForRow(repo);
    expect(left).toMatchObject({ state: "provisioning", managedBy: "statefulset", podName: null });
    expect(cluster.sets.has(left.statefulSetName!)).toBe(false);
    await age(left.id, 5 * 60_000);
    cluster.beforeEnsure = null;

    const started = Date.now();
    const picked = await pick(repo);

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(picked.id).toBe(left.id);
    expect(picked.state).toBe("ready");
    expect(picked.podName).toBe(`${left.statefulSetName}-0`);
    expect(cluster.sets.get(left.statefulSetName!)).toBe(1);
    expect((await onlyRow(repo)).id).toBe(left.id);
  }, 20_000);

  it("a ready row the health sweep turned back to provisioning after the StatefulSet was deleted", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    expect(first.state).toBe("ready");
    deleteStatefulSet(first.statefulSetName!);
    cluster.ensured.length = 0;

    await sweepPods();
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "provisioning" });
    // Sweep after sweep finds the pod missing and says the same thing.
    await sweepPods();
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "provisioning" });

    const started = Date.now();
    const picked = await pick(repo);

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(picked).toMatchObject({ id: first.id, state: "ready", podName: first.podName });
    expect(cluster.ensured).toEqual([first.statefulSetName]);
    expect(cluster.sets.has(first.statefulSetName!)).toBe(true);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "ready", errorMessage: null });
  }, 20_000);

  it("a ready row whose StatefulSet was deleted, before any sweep has seen it", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    deleteStatefulSet(first.statefulSetName!);

    const picked = await pick(repo);

    expect(picked).toMatchObject({ id: first.id, state: "ready" });
    expect(cluster.sets.has(first.statefulSetName!)).toBe(true);
  }, 20_000);

  it("a row its creator marked failed: the StatefulSet was deleted while it waited for the pod", async () => {
    const repo = nextRepo();
    // The creator makes the StatefulSet, then waits for a pod that never
    // comes because the StatefulSet is deleted under it; its wait times out.
    cluster.podWait = async (podName) => {
      deleteStatefulSet(podName.replace(/-0$/, ""));
      throw new Error(`Timed out waiting for pod "${podName}" to reach Running state after 300s`);
    };
    await expect(pick(repo)).rejects.toThrow("Timed out waiting for pod");
    const failed = await onlyRow(repo);
    expect(failed).toMatchObject({ state: "error", managedBy: "statefulset" });
    cluster.podWait = null;
    cluster.ensured.length = 0;

    const picked = await pick(repo);

    expect(picked).toMatchObject({ id: failed.id, state: "ready", errorMessage: null });
    expect(cluster.ensured).toEqual([failed.statefulSetName]);
  }, 20_000);

  it("keeps what points at the row: a task's last pod and the slot a later run takes", async () => {
    const repo = nextRepo();
    const first = await pick(repo, { reserveSlot: true, maxAgentsPerPod: 1 });
    expect(first.activeCount).toBe(1);
    deleteStatefulSet(first.statefulSetName!);
    await sweepPods();

    // The retry of the run that was on it asks for the same pod again.
    const picked = await pick(repo, {
      reserveSlot: true,
      maxAgentsPerPod: 1,
      preferredPodId: first.id,
    });

    expect(picked).toMatchObject({ id: first.id, state: "ready", activeCount: 1 });
  }, 20_000);

  it("a repo with two pods: the StatefulSet comes back with a replica for every row it has", async () => {
    const repo = nextRepo();
    const two = { reserveSlot: true, maxAgentsPerPod: 1, maxPodInstances: 2 };
    const pod0 = await pick(repo, two);
    const pod1 = await pick(repo, two);
    expect([pod0.instanceIndex, pod1.instanceIndex]).toEqual([0, 1]);
    const set = pod0.statefulSetName!;
    expect(cluster.sets.get(set)).toBe(2);
    // The run on pod 0 ends; pod 1 still holds one.
    await podPool.releaseSlot(pod0.id);
    deleteStatefulSet(set);
    cluster.ensured.length = 0;

    // The next dispatch meets row 0 first and restores it.
    const restored = await pick(repo, two);
    expect(restored).toMatchObject({ id: pod0.id, state: "ready", activeCount: 1 });
    expect(cluster.sets.get(set)).toBe(2);
    expect(cluster.ensured).toEqual([set]);

    // Pod 1 is not up yet when the sweep looks, so its row goes provisioning;
    // the following dispatch sorts it first and waits for it.
    await sweepPods();
    // (The sweep repairs slot counts from task rows, and this test has none:
    // put back the slot the run on pod 0 holds.)
    await podPool.acquireSlot(pod0.id);
    const rows = await listRepoPodsForRepo(repo);
    expect(rows.find((r) => r.id === pod1.id)).toMatchObject({ state: "provisioning" });
    const waiting = pick(repo, two);
    expect(await stillWaiting(waiting, 1_000)).toBe(true);

    // The controller starts ordinal 1 because the StatefulSet asks for it.
    controllerStartsReplicas(set);
    expect(cluster.running.has(pod1.podName!)).toBe(true);
    await sweepPods();
    expect(await waiting).toMatchObject({ id: pod1.id, state: "ready" });
    expect(cluster.ensured).toEqual([set]);
    expect(await listRepoPodsForRepo(repo)).toHaveLength(2);
  }, 30_000);

  // Two dispatches that find the StatefulSet gone can meet in two ways, and
  // which one happens is a matter of timing. Each is forced here, so neither
  // case depends on how the machine schedules the two picks.
  for (const stagger of [0, 40]) {
    it(`two dispatches ${stagger}ms apart whose creates overlap: one creates, the other takes the 409, one row, one StatefulSet`, async () => {
      const repo = nextRepo();
      const first = await pick(repo);
      deleteStatefulSet(first.statefulSetName!);
      await sweepPods();
      cluster.ensured.length = 0;
      // From here the real ensureStatefulSet / statefulSetGone / pod wait run.
      cluster.realManager = true;
      // Neither create is answered until both have been sent: both
      // dispatches saw the StatefulSet gone and read "not found" for it.
      const creates = holdCreatesUntil(2);

      const a = pick(repo);
      if (stagger) await sleep(stagger);
      const b = pick(repo);
      const [pickedA, pickedB] = await Promise.all([a, b]).finally(creates.release);

      expect(creates.together()).toBe(2);
      expect(pickedA).toMatchObject({ id: first.id, state: "ready" });
      expect(pickedB).toMatchObject({ id: first.id, state: "ready" });
      expect(cluster.creates).toBe(1);
      expect(cluster.conflicts).toBe(1);
      expect(cluster.sets.get(first.statefulSetName!)).toBe(1);
      expect(cluster.running.has(first.podName!)).toBe(true);
      expect(await onlyRow(repo)).toMatchObject({
        id: first.id,
        state: "ready",
        podName: first.podName,
        errorMessage: null,
      });
    }, 60_000);
  }

  it("a dispatch that arrives once the StatefulSet is back waits for the first one's pod: one create, no 409", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    deleteStatefulSet(first.statefulSetName!);
    await sweepPods();
    cluster.ensured.length = 0;
    cluster.realManager = true;
    // The StatefulSet is made again, and its pod takes a while to start.
    cluster.podsHeld = true;

    const a = pick(repo);
    await until(() => cluster.creates === 1, "the first dispatch never created the StatefulSet");
    const b = pick(repo);

    // The second finds the StatefulSet there and the row provisioning.
    expect(await stillWaiting(b, 1_500)).toBe(true);
    expect(await stillWaiting(a, 0)).toBe(true);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "provisioning" });

    cluster.podsHeld = false;
    const [pickedA, pickedB] = await Promise.all([a, b]);

    expect(pickedA).toMatchObject({ id: first.id, state: "ready" });
    expect(pickedB).toMatchObject({ id: first.id, state: "ready" });
    expect(cluster.creates).toBe(1);
    expect(cluster.conflicts).toBe(0);
    expect(cluster.sets.get(first.statefulSetName!)).toBe(1);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "ready", errorMessage: null });
  }, 60_000);

  it("a recreate whose pod does not come up leaves the row failed, and the sweep brings it back when it runs", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    deleteStatefulSet(first.statefulSetName!);
    cluster.ensured.length = 0;
    // The StatefulSet is made again, but its pod is not running in time.
    cluster.podWait = async (podName) => {
      throw new Error(`Timed out waiting for pod "${podName}" to reach Running state after 300s`);
    };

    await expect(pick(repo)).rejects.toThrow("Timed out waiting for pod");
    expect(cluster.ensured).toEqual([first.statefulSetName]);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "error" });
    cluster.podWait = null;

    // The StatefulSet exists now, so this is an uncertain pod again: left alone.
    await expect(pick(repo)).rejects.toThrow(NEEDS_RECOVERY);
    expect(cluster.ensured).toEqual([first.statefulSetName]);

    controllerStartsReplicas(first.statefulSetName!);
    await sweepPods();
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "ready", errorMessage: null });
    expect((await pick(repo)).id).toBe(first.id);
    expect(cluster.ensured).toEqual([first.statefulSetName]);
  }, 20_000);

  it("the idle cleanup removing the row mid-recreate: the pick fails cleanly and no StatefulSet is left without a row", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    // The cleanup has deleted the StatefulSet and is about to delete its row.
    deleteStatefulSet(first.statefulSetName!);
    cluster.podWait = async (podName) => {
      await podPool.deletePod(first.id);
      cluster.running.add(podName);
    };

    await expect(pick(repo)).rejects.toThrow(`Pod record ${first.id} disappeared`);

    expect(await listRepoPodsForRepo(repo)).toEqual([]);
    expect(cluster.sets.has(first.statefulSetName!)).toBe(false);
    cluster.podWait = null;
    // The next run starts from nothing, at the same index and name.
    const next = await pick(repo);
    expect(next).toMatchObject({ instanceIndex: 0, statefulSetName: first.statefulSetName });
    expect(next.id).not.toBe(first.id);
  }, 20_000);

  it("a row removed mid-recreate while another row holds the StatefulSet: the StatefulSet stays", async () => {
    const repo = nextRepo();
    const two = { maxAgentsPerPod: 1, maxPodInstances: 2 };
    const pod0 = await pick(repo, two);
    await podPool.acquireSlot(pod0.id);
    const pod1 = await pick(repo, two);
    await podPool.acquireSlot(pod1.id);
    await podPool.releaseSlot(pod0.id);
    const set = pod0.statefulSetName!;
    deleteStatefulSet(set);
    cluster.podWait = async (podName) => {
      await podPool.deletePod(pod0.id);
      cluster.running.add(podName);
    };

    await expect(pick(repo, two)).rejects.toThrow(`Pod record ${pod0.id} disappeared`);

    expect(cluster.sets.get(set)).toBe(2);
    expect((await onlyRow(repo)).id).toBe(pod1.id);
  }, 20_000);

  describe("at the instance limit, when the sweep lands between the pick's two reads", () => {
    for (const reserveSlot of [true, false]) {
      it(`reserveSlot=${reserveSlot}: the pod is made again instead of waited on for two minutes`, async () => {
        const repo = nextRepo();
        // One pod, one slot, and a run holding it.
        const first = await pick(repo, { reserveSlot, maxAgentsPerPod: 1 });
        if (!reserveSlot) await podPool.acquireSlot(first.id);
        expect((await onlyRow(repo)).activeCount).toBe(1);
        cluster.ensured.length = 0;

        // The second run's pick reads a full, ready pod; then the
        // StatefulSet is deleted and the sweep marks the row provisioning.
        betweenPoolReads(async () => {
          deleteStatefulSet(first.statefulSetName!);
          await sweepPods();
        });
        const started = Date.now();
        const picked = await pick(repo, { reserveSlot, maxAgentsPerPod: 1 });

        expect(Date.now() - started).toBeLessThan(10_000);
        expect(picked).toMatchObject({ id: first.id, state: "ready" });
        expect(cluster.ensured).toEqual([first.statefulSetName]);
        // The sweep zeroed the count with the pod; the reserving run holds its slot.
        expect((await onlyRow(repo)).activeCount).toBe(reserveSlot ? 1 : 0);
      }, 20_000);
    }
  });
});

describe("a StatefulSet that still exists is left to recover, as before", () => {
  it("a pod that is not running: the pick waits on the row and takes it when the pod is back", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    // The pod crashed or was evicted; its StatefulSet will start it again.
    cluster.running.delete(first.podName!);
    await sweepPods();
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "provisioning" });
    cluster.ensured.length = 0;

    const waiting = pick(repo);
    expect(await stillWaiting(waiting)).toBe(true);
    expect(cluster.asked).toBeGreaterThan(0);
    expect(cluster.ensured).toEqual([]);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "provisioning" });

    cluster.running.add(first.podName!);
    await sweepPods();
    expect((await waiting).id).toBe(first.id);
    expect(cluster.ensured).toEqual([]);
  }, 30_000);

  it("a ready row whose pod is not running yet is still 'recovering'", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    cluster.running.delete(first.podName!);
    cluster.ensured.length = 0;

    await expect(pick(repo)).rejects.toThrow(RECOVERING);
    expect(cluster.ensured).toEqual([]);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "ready" });
  });

  it("a failed row (image pull, unschedulable, slow start) still needs recovery", async () => {
    const repo = nextRepo();
    cluster.podWait = async (podName) => {
      throw new Error(`Timed out waiting for pod "${podName}" to reach Running state after 300s`);
    };
    await expect(pick(repo)).rejects.toThrow("Timed out waiting for pod");
    const failed = await onlyRow(repo);
    expect(cluster.sets.has(failed.statefulSetName!)).toBe(true);
    cluster.podWait = null;
    cluster.ensured.length = 0;

    await expect(pick(repo)).rejects.toThrow(NEEDS_RECOVERY);
    await age(failed.id, 60 * 60_000);
    await expect(pick(repo)).rejects.toThrow(NEEDS_RECOVERY);

    expect(cluster.ensured).toEqual([]);
    expect(await onlyRow(repo)).toMatchObject({
      id: failed.id,
      state: "error",
      errorMessage: failed.errorMessage,
    });
  });

  it("a row whose creator is still creating the StatefulSet is not second-guessed", async () => {
    const repo = nextRepo();
    let finish!: () => void;
    cluster.beforeEnsure = () => new Promise<void>((resolve) => (finish = resolve));
    const creator = pick(repo);
    const row = await waitForRow(repo);
    expect(cluster.sets.has(row.statefulSetName!)).toBe(false);

    // A second run, a moment later: the StatefulSet isn't there *yet*.
    await sleep(150);
    const second = pick(repo);
    expect(await stillWaiting(second, 1_500)).toBe(true);
    expect(cluster.asked).toBe(0);

    cluster.beforeEnsure = null;
    finish();
    expect((await creator).id).toBe(row.id);
    expect((await second).id).toBe(row.id);
    expect(cluster.ensured).toEqual([row.statefulSetName]);
  }, 30_000);
});

describe("when the cluster can't say whether the StatefulSet exists, the row is left alone", () => {
  it("a failed row stays failed and keeps its workspace for recovery", async () => {
    const repo = nextRepo();
    cluster.podWait = async (podName) => {
      deleteStatefulSet(podName.replace(/-0$/, ""));
      throw new Error(`Timed out waiting for pod "${podName}" to reach Running state after 300s`);
    };
    await expect(pick(repo)).rejects.toThrow("Timed out waiting for pod");
    const failed = await onlyRow(repo);
    cluster.podWait = null;
    cluster.ensured.length = 0;
    cluster.apiDown = true;

    await expect(pick(repo)).rejects.toThrow(NEEDS_RECOVERY);

    expect(cluster.asked).toBe(1);
    expect(cluster.ensured).toEqual([]);
    expect(await onlyRow(repo)).toMatchObject({
      id: failed.id,
      state: "error",
      errorMessage: failed.errorMessage,
    });
  });

  it("a row from before today's StatefulSet naming is not asked about, nor remade under another name", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    deleteStatefulSet(first.statefulSetName!);
    await db
      .update(agentPods)
      .set({ statefulSetName: "optio-repo-legacy-name" })
      .where(eq(agentPods.id, first.id));
    cluster.ensured.length = 0;

    await expect(pick(repo)).rejects.toThrow(RECOVERING);

    expect(cluster.asked).toBe(0);
    expect(cluster.ensured).toEqual([]);
  });

  it("a ready row whose pod can't be found stays 'recovering'", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    deleteStatefulSet(first.statefulSetName!);
    cluster.ensured.length = 0;
    cluster.apiDown = true;

    await expect(pick(repo)).rejects.toThrow(RECOVERING);

    expect(cluster.ensured).toEqual([]);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "ready" });
  });

  it("a provisioning row is waited on, then recreated once the cluster answers 404", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    deleteStatefulSet(first.statefulSetName!);
    await sweepPods();
    cluster.ensured.length = 0;
    cluster.apiDown = true;

    const waiting = pick(repo);
    expect(await stillWaiting(waiting)).toBe(true);
    expect(cluster.ensured).toEqual([]);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "provisioning" });

    // The API is back and says the StatefulSet is gone: the next dispatch remakes it.
    cluster.apiDown = false;
    const picked = await pick(repo);
    expect(picked).toMatchObject({ id: first.id, state: "ready" });
    expect((await waiting).id).toBe(first.id);
    expect(cluster.ensured).toEqual([first.statefulSetName]);
  }, 30_000);
});

describe("a row whose creator went away before naming it", () => {
  /**
   * The creator inserts its row, creates the StatefulSet and dies while it
   * waits for the pod (an API rollout mid-create): the row stays
   * provisioning with no pod name, and the pod comes up without it.
   */
  async function creatorDiesWaitingForThePod(repo: string) {
    let release!: () => void;
    cluster.podWait = () => new Promise<void>((resolve) => (release = resolve));
    const creator = pick(repo);
    creator.catch(() => {});
    const row = await waitForRow(repo);
    await until(() => cluster.sets.has(row.statefulSetName!), "the StatefulSet was never created");
    await until(() => release !== undefined, "the creator never waited for its pod");
    cluster.podWait = null;
    controllerStartsReplicas(row.statefulSetName!);
    return { row, creator, release: () => release() };
  }

  /** Nobody has touched the row for `ms`. */
  async function untouched(podId: string, ms: number) {
    const then = new Date(Date.now() - ms);
    await db
      .update(agentPods)
      .set({ createdAt: then, updatedAt: then })
      .where(eq(agentPods.id, podId));
  }

  it("is provisioned again under the same row once it is stale, and takes the running pod", async () => {
    const repo = nextRepo();
    const { row } = await creatorDiesWaitingForThePod(repo);
    expect(await onlyRow(repo)).toMatchObject({
      id: row.id,
      state: "provisioning",
      podName: null,
    });
    await untouched(row.id, podPool.STALE_PROVISIONING_MS + 60_000);

    const started = Date.now();
    const picked = await pick(repo);

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(picked).toMatchObject({
      id: row.id,
      state: "ready",
      podName: `${row.statefulSetName}-0`,
    });
    expect(cluster.sets.get(row.statefulSetName!)).toBe(1);
    expect((await onlyRow(repo)).id).toBe(row.id);
  }, 20_000);

  it("a takeover the cluster refuses is tried again by the next pick, and takes the running pod", async () => {
    const repo = nextRepo();
    const { row } = await creatorDiesWaitingForThePod(repo);
    await untouched(row.id, podPool.STALE_PROVISIONING_MS + 60_000);
    cluster.ensured.length = 0;
    // The Kubernetes API is down for the first takeover.
    cluster.beforeEnsure = async () => {
      throw Object.assign(new Error("Service Unavailable"), { code: 503 });
    };

    await expect(pick(repo)).rejects.toThrow("Service Unavailable");
    // The row is as the takeover found it: abandoned, to be taken over again.
    const abandoned = { id: row.id, state: "provisioning", podName: null };
    expect(await onlyRow(repo)).toMatchObject(abandoned);
    expect(podPool.statefulSetCreationAbandoned(await onlyRow(repo))).toBe(true);
    // The StatefulSet and its pod are untouched by the failed takeover.
    expect(cluster.sets.get(row.statefulSetName!)).toBe(1);

    // Still down: the next pick tries, fails the same way and leaves it so.
    await expect(pick(repo)).rejects.toThrow("Service Unavailable");
    expect(await onlyRow(repo)).toMatchObject(abandoned);
    expect(cluster.ensured).toEqual([]);

    cluster.beforeEnsure = null;
    const picked = await pick(repo);

    expect(picked).toMatchObject({
      id: row.id,
      state: "ready",
      podName: `${row.statefulSetName}-0`,
      errorMessage: null,
    });
    expect(cluster.ensured).toEqual([row.statefulSetName]);
    expect(cluster.sets.get(row.statefulSetName!)).toBe(1);
    expect((await onlyRow(repo)).id).toBe(row.id);
  }, 20_000);

  it("is waited on while its creator may still be waiting for the pod", async () => {
    const repo = nextRepo();
    const { row, creator, release } = await creatorDiesWaitingForThePod(repo);
    // Younger than STALE_PROVISIONING_MS: a live creator's wait can still end.
    await untouched(row.id, 60_000);
    cluster.ensured.length = 0;

    const second = pick(repo);
    expect(await stillWaiting(second)).toBe(true);
    expect(cluster.ensured).toEqual([]);

    release();
    expect((await creator).id).toBe(row.id);
    expect((await second).id).toBe(row.id);
    expect(cluster.ensured).toEqual([]);
  }, 30_000);

  it("only a never-named StatefulSet row counts as abandoned", () => {
    const old = new Date(Date.now() - podPool.STALE_PROVISIONING_MS - 1_000);
    const row = {
      state: "provisioning",
      managedBy: "statefulset",
      podName: null,
      updatedAt: old,
    } as const;
    expect(podPool.statefulSetCreationAbandoned(row)).toBe(true);
    // A named row is the health sweep's to put back in service.
    expect(podPool.statefulSetCreationAbandoned({ ...row, podName: "optio-repo-x-0" })).toBe(false);
    // A recreate under way touched the row just now.
    expect(podPool.statefulSetCreationAbandoned({ ...row, updatedAt: new Date() })).toBe(false);
    expect(podPool.statefulSetCreationAbandoned({ ...row, state: "error" })).toBe(false);
    // A bare pod's row has its own rule (provisioningAbandoned): removed, not remade.
    expect(podPool.statefulSetCreationAbandoned({ ...row, managedBy: "bare-pod" })).toBe(false);
  });
});

// With OPTIO_WAITING_REPO_POD_RELEASE_MS set, the sweep deletes the
// StatefulSet of a repo pod whose tasks only wait on their PRs, keeps its row
// and claims, and the next run on it (a resume after review) makes it again
// under the same row.
describe("repo pods whose tasks wait on their PRs are released", () => {
  const RELEASE_ENV = "OPTIO_WAITING_REPO_POD_RELEASE_MS";
  afterEach(() => vi.unstubAllEnvs());

  async function waitingOn(podId: string, repoUrl: string, id: string = randomUUID()) {
    await db.insert(tasks).values({
      id,
      title: "waits on its PR",
      prompt: "work",
      repoUrl,
      agentType: "claude-code",
      lastPodId: podId,
      state: "pr_opened",
      worktreeState: "preserved",
    });
    await db
      .update(agentPods)
      .set({ updatedAt: new Date(Date.now() - 2 * 60 * 60_000) })
      .where(eq(agentPods.id, podId));
  }

  it("off by default: the pod keeps running", async () => {
    const repo = nextRepo();
    const first = await pick(repo);
    await waitingOn(first.id, repo);

    expect(await releaseWaitingRepoPods()).toBe(0);
    await sweepPods();

    expect(cluster.sets.has(first.statefulSetName!)).toBe(true);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "ready" });
  });

  it("the sweep releases it, later sweeps leave it, and a resume makes it again under its row", async () => {
    vi.stubEnv(RELEASE_ENV, String(60 * 60_000));
    const repo = nextRepo();
    const first = await pick(repo);
    await waitingOn(first.id, repo);

    await sweepPods();
    expect(cluster.sets.has(first.statefulSetName!)).toBe(false);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "released" });
    // Its pod went with it; nothing waits for a released pod to come back by itself.
    deleteStatefulSet(first.statefulSetName!);
    await sweepPods();
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "released" });

    cluster.ensured.length = 0;
    const resumed = await pick(repo, { preferredPodId: first.id, reserveSlot: true });

    expect(resumed).toMatchObject({ id: first.id, state: "ready", activeCount: 1 });
    expect(resumed.podName).toBe(first.podName);
    expect(cluster.ensured).toEqual([first.statefulSetName]);
    expect(cluster.sets.has(first.statefulSetName!)).toBe(true);
  }, 20_000);

  it("a released pod whose PR merged is reaped like any idle pod", async () => {
    vi.stubEnv(RELEASE_ENV, String(60 * 60_000));
    const repo = nextRepo();
    const first = await pick(repo);
    const taskId = randomUUID();
    await waitingOn(first.id, repo, taskId);
    expect(await releaseWaitingRepoPods()).toBe(1);

    await db.update(tasks).set({ state: "completed" }).where(eq(tasks.id, taskId));
    await cleanupIdleRepoPods();

    expect(await listRepoPodsForRepo(repo)).toEqual([]);
    expect(cluster.sets.has(first.statefulSetName!)).toBe(false);
  });

  it("never releases a run's own pod: its claims would be deleted with the StatefulSet", async () => {
    vi.stubEnv(RELEASE_ENV, String(60 * 60_000));
    cluster.realManager = true;
    const repo = nextRepo();
    const run = { id: randomUUID(), podScope: "run" as const };
    const first = await pick(repo, { run });
    await waitingOn(first.id, repo, run.id);

    expect(await releaseWaitingRepoPods()).toBe(0);
    expect(cluster.sets.has(first.statefulSetName!)).toBe(true);
    expect(await onlyRow(repo)).toMatchObject({ id: first.id, state: "ready" });
  });
});
