/**
 * Picking a pod in a pool, against real rows: retry affinity, least-loaded
 * first, dead / errored / abandoned rows removed on the way, the instance
 * limit, and scale-up at the lowest free index. The container runtime is a
 * stub that knows which pods are "running".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import { eq } from "drizzle-orm";
import { agentPods, tasks } from "../db/schema.js";
import { insertTask } from "../test-utils/integration/fixtures.js";

const running = new Set<string>();
vi.mock("./container-service.js", () => ({
  getRuntime: () => ({
    status: async (h: { name: string }) => {
      if (!running.has(h.name)) throw Object.assign(new Error("not found"), { statusCode: 404 });
      return { state: "running" };
    },
  }),
}));

import * as podPool from "./agent-pod-pool.js";

let key = 0;
const nextKey = () => `pool-key-${++key}-${Date.now()}`;

async function pod(
  poolKey: string,
  over: Partial<typeof agentPods.$inferInsert> & { up?: boolean } = {},
) {
  const { up = true, ...values } = over;
  const name = `pod-${poolKey}-${values.instanceIndex ?? 0}-${Math.random().toString(36).slice(2, 6)}`;
  const [row] = await db
    .insert(agentPods)
    .values({
      isolationKey: "test-boundary",
      pool: "standalone",
      poolKey,
      state: "ready",
      podName: name,
      ...values,
    })
    .returning();
  if (up && row.podName) running.add(row.podName);
  return row;
}

function creator(poolKey: string, pool: podPool.PodPool = "standalone") {
  const created: number[] = [];
  return {
    created,
    create: async (instanceIndex: number) => {
      created.push(instanceIndex);
      const row = await podPool.insertPod({
        isolationKey: "test-boundary",
        pool,
        poolKey,
        instanceIndex,
      });
      const ready = await podPool.markPodReady(row.id, {
        podName: `new-${poolKey}-${instanceIndex}`,
        podId: null,
      });
      running.add(ready.podName!);
      return ready;
    },
  };
}

beforeEach(() => running.clear());

describe("pickPod", () => {
  it("prefers the pod the last attempt ran on while it is up and has a slot", async () => {
    const k = nextKey();
    await pod(k, { activeCount: 0, instanceIndex: 0 });
    const preferred = await pod(k, { activeCount: 1, instanceIndex: 1 });
    const { create } = creator(k);

    const picked = await podPool.pickPod("standalone", k, {
      isolationKey: "test-boundary",
      preferredPodId: preferred.id,
      maxAgentsPerPod: 2,
      maxPodInstances: 2,
      create,
    });
    expect(picked.id).toBe(preferred.id);
  });

  it("takes the least-loaded live pod, removing rows whose pod is gone or errored", async () => {
    const k = nextKey();
    const gone = await pod(k, { activeCount: 0, instanceIndex: 0, up: false });
    const errored = await pod(k, { state: "error", instanceIndex: 1 });
    const busy = await pod(k, { activeCount: 1, instanceIndex: 2 });
    const { create, created } = creator(k);

    const picked = await podPool.pickPod("standalone", k, {
      isolationKey: "test-boundary",
      maxAgentsPerPod: 2,
      maxPodInstances: 3,
      create,
    });
    expect(picked.id).toBe(busy.id);
    expect(created).toEqual([]);
    expect(await podPool.getPod(gone.id)).toBeNull();
    expect(await podPool.getPod(errored.id)).toBeNull();
  });

  it("removes a row stuck provisioning past ten minutes and scales up in its place", async () => {
    const k = nextKey();
    const stuck = await pod(k, {
      state: "provisioning",
      podName: null,
      createdAt: new Date(Date.now() - 11 * 60_000),
    });
    const { create, created } = creator(k);

    const picked = await podPool.pickPod("standalone", k, {
      isolationKey: "test-boundary",
      maxAgentsPerPod: 2,
      maxPodInstances: 1,
      create,
    });
    expect(await podPool.getPod(stuck.id)).toBeNull();
    expect(created).toEqual([0]);
    expect(picked.instanceIndex).toBe(0);
  });

  it("a row its creator abandoned just short of stale is waited on only until it is, then taken over", async () => {
    const k = nextKey();
    // Its creator died mid-creation: the row will never be marked ready.
    const stuck = await pod(k, {
      state: "provisioning",
      podName: null,
      createdAt: new Date(Date.now() - podPool.STALE_PROVISIONING_MS + 1_500),
    });
    expect(podPool.provisioningAbandoned(stuck)).toBe(false);
    const { create, created } = creator(k);
    const t0 = Date.now();
    const picked = await podPool.pickPod("standalone", k, {
      isolationKey: "test-boundary",
      maxAgentsPerPod: 2,
      maxPodInstances: 1,
      create,
    });
    // Seconds, not the 120 s a provisioning wait used to take before failing.
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(await podPool.getPod(stuck.id)).toBeNull();
    expect(created).toEqual([0]);
    expect(picked.state).toBe("ready");
  });

  it("waitForProvisioning tells another run's pod that isn't up from a failure of one's own", async () => {
    const coming = await pod(nextKey(), { state: "provisioning", podName: null });
    // Still coming up when the wait ends.
    await expect(podPool.waitForProvisioning(coming, 1_000)).rejects.toBeInstanceOf(
      podPool.OtherPodNotReadyError,
    );
    await podPool.markPodError(coming.id, new Error("no quota"));
    await expect(podPool.waitForProvisioning(coming, 1_000)).rejects.toBeInstanceOf(
      podPool.OtherPodNotReadyError,
    );
    // Nobody is creating these two: one the health sweep left to its
    // StatefulSet, one whose creator died making it again.
    for (const left of [
      { errorMessage: "Pod not found, may be restarting" },
      { updatedAt: new Date(Date.now() - 2 * podPool.STALE_PROVISIONING_MS) },
    ]) {
      const lost = await pod(nextKey(), {
        state: "provisioning",
        podName: "refused-0",
        managedBy: "statefulset",
        ...left,
      });
      const err = await podPool.waitForProvisioning(lost, 1_000).catch((e: unknown) => e);
      expect(err).toMatchObject({ message: expect.stringContaining("refused-0") });
      expect(err).not.toBeInstanceOf(podPool.OtherPodNotReadyError);
    }
  });

  it("waitForProvisioning returns the pod its live creator finishes, and null for an abandoned one", async () => {
    const k = nextKey();
    const coming = await pod(k, { state: "provisioning", podName: null });
    setTimeout(() => {
      void podPool.markPodReady(coming.id, { podName: "finished", podId: null });
    }, 300);
    expect(await podPool.waitForProvisioning(coming, 10_000)).toMatchObject({ state: "ready" });

    const gone = await pod(nextKey(), {
      state: "provisioning",
      podName: null,
      createdAt: new Date(Date.now() - podPool.STALE_PROVISIONING_MS + 500),
    });
    expect(await podPool.waitForProvisioning(gone, 10_000)).toBeNull();
    // A StatefulSet's pod is never anyone's to take over.
    const managed = await pod(nextKey(), {
      state: "provisioning",
      podName: null,
      managedBy: "statefulset",
      createdAt: new Date(Date.now() - 2 * podPool.STALE_PROVISIONING_MS),
    });
    expect(podPool.provisioningAbandoned(managed)).toBe(false);
  });

  it("scales up at the lowest free instance index", async () => {
    const k = nextKey();
    await pod(k, { activeCount: 2, instanceIndex: 0 });
    await pod(k, { activeCount: 2, instanceIndex: 2 });
    const { create, created } = creator(k);

    const picked = await podPool.pickPod("standalone", k, {
      isolationKey: "test-boundary",
      maxAgentsPerPod: 2,
      maxPodInstances: 3,
      create,
    });
    expect(created).toEqual([1]);
    expect(picked.instanceIndex).toBe(1);
  });

  it("at the instance limit, shares the least-loaded ready pod instead of creating one", async () => {
    const k = nextKey();
    await pod(k, { activeCount: 3, instanceIndex: 0 });
    const lighter = await pod(k, { activeCount: 2, instanceIndex: 1 });
    const { create, created } = creator(k);

    const picked = await podPool.pickPod("standalone", k, {
      isolationKey: "test-boundary",
      maxAgentsPerPod: 2,
      maxPodInstances: 2,
      create,
    });
    expect(picked.id).toBe(lighter.id);
    expect(created).toEqual([]);
  });

  it("keeps pools apart: another pool's pods under the same key are never picked", async () => {
    const k = nextKey();
    await pod(k, { pool: "repo", activeCount: 0 });
    const { create, created } = creator(k);

    const picked = await podPool.pickPod("standalone", k, {
      isolationKey: "test-boundary",
      maxAgentsPerPod: 2,
      maxPodInstances: 1,
      create,
    });
    expect(picked.pool).toBe("standalone");
    expect(created).toEqual([0]);
  });

  it("retries a scale-up that lost the instance-index race to a concurrent creator", async () => {
    const k = nextKey();
    let first = true;
    const create = async (instanceIndex: number) => {
      if (first) {
        first = false;
        // A concurrent creator takes index 0 between our read and our insert.
        await pod(k, { instanceIndex: 0, activeCount: 0 });
        return podPool.insertPod({
          isolationKey: "test-boundary",
          pool: "standalone",
          poolKey: k,
          instanceIndex,
        });
      }
      throw new Error("should have picked the winner's pod");
    };
    const picked = await podPool.pickPod("standalone", k, {
      isolationKey: "test-boundary",
      maxAgentsPerPod: 2,
      maxPodInstances: 1,
      create,
    });
    expect(picked.instanceIndex).toBe(0);
    expect(picked.state).toBe("ready");
  });
});

// Issue #809: the capacity check was a read and the slot a later,
// unconditional increment, so runs picking at once all saw the same free slot.
describe("pickPod with reserveSlot, concurrent callers", () => {
  const counts = async (k: string) =>
    (await podPool.listPods("standalone", k))
      .sort((a, b) => a.instanceIndex - b.instanceIndex)
      .map((p) => p.activeCount);

  it("two runs dispatched at an empty pool with one slot per pod end on different pods", async () => {
    const k = nextKey();
    const created: number[] = [];
    // A pod that takes a while to come up, as a real one does: the second
    // caller finds the first one's pod provisioning and waits for it.
    const create = async (instanceIndex: number) => {
      const row = await podPool.insertPod({
        isolationKey: "test-boundary",
        pool: "standalone",
        poolKey: k,
        instanceIndex,
      });
      created.push(instanceIndex);
      await new Promise((r) => setTimeout(r, 300));
      const name = `new-${k}-${instanceIndex}`;
      running.add(name);
      return podPool.markPodReady(row.id, { podName: name, podId: null });
    };
    const pick = () =>
      podPool.pickPod("standalone", k, {
        isolationKey: "test-boundary",
        maxAgentsPerPod: 1,
        maxPodInstances: 3,
        reserveSlot: true,
        create,
      });

    const [a, b] = await Promise.all([pick(), pick()]);

    expect(a.id).not.toBe(b.id);
    expect(created.sort()).toEqual([0, 1]);
    expect(await counts(k)).toEqual([1, 1]);
  }, 30_000);

  it("many runs at once fill each pod to its limit and scale out for the rest", async () => {
    const k = nextKey();
    await pod(k, { activeCount: 0, instanceIndex: 0 });
    await pod(k, { activeCount: 1, instanceIndex: 1 });
    const { create } = creator(k);

    const picked = await Promise.all(
      Array.from({ length: 7 }, () =>
        podPool.pickPod("standalone", k, {
          isolationKey: "test-boundary",
          maxAgentsPerPod: 2,
          maxPodInstances: 4,
          reserveSlot: true,
          create,
        }),
      ),
    );

    // Eight slots, one already held: seven runs fit exactly, two to a pod.
    expect(await counts(k)).toEqual([2, 2, 2, 2]);
    const perPod = new Map<string, number>();
    for (const p of picked) perPod.set(p.id, (perPod.get(p.id) ?? 0) + 1);
    expect(Math.max(...perPod.values())).toBeLessThanOrEqual(2);
  }, 30_000);

  // Real dispatches are not in phase: the callers start a moment apart, so
  // the ones that lose a pod's last slot re-read the pool at different times,
  // and the later one finds the pod the earlier one is still bringing up.
  const staggered = async (
    k: string,
    callers: number,
    limits: { maxAgentsPerPod: number; maxPodInstances: number },
  ) => {
    const create = async (instanceIndex: number) => {
      const row = await podPool.insertPod({
        isolationKey: "test-boundary",
        pool: "standalone",
        poolKey: k,
        instanceIndex,
      });
      await new Promise((r) => setTimeout(r, 1_000));
      const name = `new-${k}-${instanceIndex}`;
      running.add(name);
      return podPool.markPodReady(row.id, { podName: name, podId: null });
    };
    await Promise.all(
      Array.from({ length: callers }, async (_, i) => {
        await new Promise((r) => setTimeout(r, i * 150));
        return podPool.pickPod("standalone", k, {
          isolationKey: "test-boundary",
          ...limits,
          reserveSlot: true,
          create,
        });
      }),
    );
    return counts(k);
  };

  it("runs dispatched a moment apart wait for the pod coming up before sharing a full one", async () => {
    // Four runs, four slots: the fourth must not go to the full first pod
    // while the second, which has room for it, is still provisioning.
    expect(await staggered(nextKey(), 4, { maxAgentsPerPod: 2, maxPodInstances: 2 })).toEqual([
      2, 2,
    ]);
  }, 60_000);

  it("runs dispatched a moment apart fill the pod coming up before starting another", async () => {
    expect(await staggered(nextKey(), 5, { maxAgentsPerPod: 2, maxPodInstances: 4 })).toEqual([
      2, 2, 1,
    ]);
  }, 60_000);

  it("the last free slot goes to one of the runs racing for it, the other scales out", async () => {
    const k = nextKey();
    const only = await pod(k, { activeCount: 1, instanceIndex: 0 });
    const { create, created } = creator(k);

    const picked = await Promise.all(
      [0, 1].map(() =>
        podPool.pickPod("standalone", k, {
          isolationKey: "test-boundary",
          preferredPodId: only.id,
          maxAgentsPerPod: 2,
          maxPodInstances: 2,
          reserveSlot: true,
          create,
        }),
      ),
    );

    expect(picked.map((p) => p.instanceIndex).sort()).toEqual([0, 1]);
    expect(created).toEqual([1]);
    expect(await counts(k)).toEqual([2, 1]);
  });

  it("at the instance limit a run still shares a full pod, and holds a slot on it", async () => {
    const k = nextKey();
    const full = await pod(k, { activeCount: 1, instanceIndex: 0 });
    const { create, created } = creator(k);

    const picked = await podPool.pickPod("standalone", k, {
      isolationKey: "test-boundary",
      maxAgentsPerPod: 1,
      maxPodInstances: 1,
      reserveSlot: true,
      create,
    });

    expect(picked.id).toBe(full.id);
    expect(created).toEqual([]);
    expect(await counts(k)).toEqual([2]);
  });
});

describe("pod isolation", () => {
  it.each(["owner", "workspace", "review", "legacy", "other-pool", "other-repo"])(
    "rejects %s retry affinity and keeps old pods untouched",
    async (boundary) => {
      const k = nextKey();
      const other = await pod(boundary === "other-repo" ? nextKey() : k, {
        pool: boundary === "other-pool" ? "repo" : "standalone",
        isolationKey:
          boundary === "legacy"
            ? null
            : boundary === "other-pool" || boundary === "other-repo"
              ? "test-boundary"
              : boundary,
      });
      const { create } = creator(k);
      const selected = await podPool.pickPod("standalone", k, {
        isolationKey: "test-boundary",
        preferredPodId: other.id,
        maxAgentsPerPod: 2,
        maxPodInstances: 1,
        create,
      });
      expect(selected.id).not.toBe(other.id);
      expect(selected.isolationKey).toBe("test-boundary");
      expect(await podPool.getPod(other.id)).not.toBeNull();
    },
  );
});

describe("slots and count repair", () => {
  it("refuses a stale idle claim on a reserved bare repo pod and a stale slot on a claimed one", async () => {
    const old = new Date(Date.now() - 60_000);
    const cutoff = new Date(Date.now() - 1_000);
    const first = await pod(nextKey(), { pool: "repo", updatedAt: old });
    const second = await pod(nextKey(), { pool: "repo", updatedAt: old });
    expect(await podPool.acquireSlot(first.id)).toMatchObject({ activeCount: 1 });
    const destroy = vi.fn(async () => true);
    expect(await podPool.retireIdleRepoPods([first], cutoff, destroy)).toBe(false);
    expect(destroy).not.toHaveBeenCalled();
    expect(
      await podPool.retireIdleRepoPods([second], cutoff, async () => {
        expect(await podPool.acquireSlot(second.id)).toBeNull();
        return true;
      }),
    ).toBe(true);
    expect(await podPool.getPod(first.id)).toMatchObject({ activeCount: 1, state: "ready" });
    expect(await podPool.getPod(second.id)).toBeNull();
  });

  it("acquires and releases slots, never below zero", async () => {
    const k = nextKey();
    const p = await pod(k, { activeCount: 0 });
    await podPool.acquireSlot(p.id);
    expect((await podPool.getPod(p.id))!.activeCount).toBe(1);
    expect((await podPool.getPod(p.id))!.lastUsedAt).toBeInstanceOf(Date);
    await podPool.releaseSlot(p.id);
    const after = await podPool.releaseSlot(p.id);
    expect(after!.activeCount).toBe(0);
  });

  it("repairs drifted counts in one pool from the runs actually holding each pod", async () => {
    const k = nextKey();
    const drifted = await pod(k, { activeCount: 5 });
    const empty = await pod(k, { activeCount: 1, instanceIndex: 1 });
    const repoPod = await pod(k, { pool: "repo", activeCount: 7 });

    const corrected = await podPool.reconcileActiveCounts("standalone", new Map([[drifted.id, 2]]));
    expect(corrected).toBeGreaterThanOrEqual(2);
    expect((await podPool.getPod(drifted.id))!.activeCount).toBe(2);
    expect((await podPool.getPod(empty.id))!.activeCount).toBe(0);
    expect((await podPool.getPod(repoPod.id))!.activeCount).toBe(7);
  });

  it("lists the pool's idle pods: ready, nothing running, untouched since the cutoff", async () => {
    const k = nextKey();
    const old = new Date(Date.now() - 60 * 60_000);
    const idle = await pod(k, { activeCount: 0, updatedAt: old });
    const busy = await pod(k, { activeCount: 1, updatedAt: old, instanceIndex: 1 });
    const recent = await pod(k, { activeCount: 0, instanceIndex: 2 });
    const otherPool = await pod(k, { pool: "repo", activeCount: 0, updatedAt: old });

    const ids = (await podPool.idlePods("standalone", new Date(Date.now() - 60_000))).map(
      (p) => p.id,
    );
    expect(ids).toContain(idle.id);
    expect(ids).not.toContain(busy.id);
    expect(ids).not.toContain(recent.id);
    expect(ids).not.toContain(otherPool.id);
  });

  // Regression (#808): a task whose PR merged kept `worktree_state =
  // 'preserved'` from its `pr_opened` days, and that one row kept its repo pod
  // (and the pod's volume) from ever being reaped.
  it("lets a pod go idle once the task that preserved a worktree on it has completed", async () => {
    const k = nextKey();
    const old = new Date(Date.now() - 60 * 60_000);
    const merged = await pod(k, { pool: "repo", updatedAt: old });
    const open = await pod(k, { pool: "repo", updatedAt: old, instanceIndex: 1 });
    const lost = await pod(k, { pool: "repo", updatedAt: old, instanceIndex: 2 });
    await insertTask({ state: "completed", worktreeState: "preserved", lastPodId: merged.id });
    await insertTask({ state: "pr_opened", worktreeState: "preserved", lastPodId: open.id });
    await insertTask({ state: "failed", worktreeState: "preserved", lastPodId: lost.id });

    const ids = (await podPool.idlePods("repo", new Date(Date.now() - 60_000))).map((p) => p.id);
    expect(ids).toContain(merged.id);
    expect(ids).not.toContain(open.id);
    expect(ids).not.toContain(lost.id);
  });

  // #808, opt-in: with OPTIO_PRESERVED_WORKTREE_RETENTION_MS set, a cancelled
  // or failed task stops holding its pod once it has not been touched for
  // that long. Off by default, recovery and needs_attention always hold it.
  it("lets a cancelled or failed task's preserved worktree go past the opt-in retention", async () => {
    const k = nextKey();
    const old = new Date(Date.now() - 60 * 60_000);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    const failed = await pod(k, { pool: "repo", updatedAt: old });
    const cancelled = await pod(k, { pool: "repo", updatedAt: old, instanceIndex: 1 });
    const recent = await pod(k, { pool: "repo", updatedAt: old, instanceIndex: 2 });
    const recovery = await pod(k, { pool: "repo", updatedAt: old, instanceIndex: 3 });
    const attention = await pod(k, { pool: "repo", updatedAt: old, instanceIndex: 4 });
    const preserved = { worktreeState: "preserved", updatedAt: twoHoursAgo } as const;
    await insertTask({ ...preserved, state: "failed", lastPodId: failed.id });
    await insertTask({ ...preserved, state: "cancelled", lastPodId: cancelled.id });
    await insertTask({
      worktreeState: "preserved",
      state: "failed",
      updatedAt: new Date(Date.now() - 10 * 60_000),
      lastPodId: recent.id,
    });
    await insertTask({
      ...preserved,
      state: "failed",
      recoveryRequired: true,
      lastPodId: recovery.id,
    });
    await insertTask({ ...preserved, state: "needs_attention", lastPodId: attention.id });
    const idle = async () =>
      (await podPool.idlePods("repo", new Date(Date.now() - 60_000))).map((p) => p.id);

    // Unset: today's behaviour, every preserved worktree holds its pod.
    for (const p of [failed, cancelled, recent, recovery, attention]) {
      expect(await idle()).not.toContain(p.id);
    }

    vi.stubEnv("OPTIO_PRESERVED_WORKTREE_RETENTION_MS", String(60 * 60_000));
    try {
      const ids = await idle();
      expect(ids).toContain(failed.id);
      expect(ids).toContain(cancelled.id);
      expect(ids).not.toContain(recent.id);
      expect(ids).not.toContain(recovery.id);
      expect(ids).not.toContain(attention.id);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // A retention so large that "now minus retention" falls before year 1 (a
  // date Postgres refuses as written, or one JS cannot format at all) made
  // this query throw on every cleanup cycle, which stopped idle-pod reaping. Such a value is refused: retention
  // stays off and the query runs.
  it("an absurdly large retention leaves retention off instead of breaking the query", async () => {
    const k = nextKey();
    const old = new Date(Date.now() - 60 * 60_000);
    const free = await pod(k, { pool: "repo", updatedAt: old });
    const held = await pod(k, { pool: "repo", updatedAt: old, instanceIndex: 1 });
    await insertTask({
      worktreeState: "preserved",
      state: "failed",
      updatedAt: new Date(Date.now() - 2 * 60 * 60_000),
      lastPodId: held.id,
    });
    for (const value of ["99999999999999", "9000000000000000"]) {
      vi.stubEnv("OPTIO_PRESERVED_WORKTREE_RETENTION_MS", value);
      try {
        const ids = (await podPool.idlePods("repo", new Date(Date.now() - 60_000))).map(
          (p) => p.id,
        );
        expect(ids).toContain(free.id);
        expect(ids).not.toContain(held.id);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });
});

// A repo pod whose tasks only wait on their PRs (or on a person) is
// released: its StatefulSet goes, its row and volume claims stay, and the
// next pick makes it again under the same row.
describe("releasing repo pods whose tasks wait", () => {
  const old = () => new Date(Date.now() - 60 * 60_000);
  const cutoff = () => new Date(Date.now() - 60_000);

  function stsPod(
    poolKey: string,
    over: Partial<typeof agentPods.$inferInsert> & { up?: boolean } = {},
  ) {
    return pod(poolKey, {
      pool: "repo",
      managedBy: "statefulset",
      statefulSetName: `sts-${poolKey}`,
      updatedAt: old(),
      ...over,
    });
  }

  it("lists a StatefulSet pod whose every preserved worktree waits on a PR or a person", async () => {
    const k = nextKey();
    const waiting = await stsPod(`${k}-a`);
    const attention = await stsPod(`${k}-b`);
    const withFailed = await stsPod(`${k}-c`);
    const withQueued = await stsPod(`${k}-d`);
    const withRecovery = await stsPod(`${k}-e`);
    const plainIdle = await stsPod(`${k}-f`);
    const recent = await stsPod(`${k}-g`, { updatedAt: new Date() });
    const busy = await stsPod(`${k}-h`, { activeCount: 1 });
    const bare = await pod(`${k}-i`, { pool: "repo", updatedAt: old() });
    const preserved = { worktreeState: "preserved" } as const;
    await insertTask({ ...preserved, state: "pr_opened", lastPodId: waiting.id });
    await insertTask({ ...preserved, state: "completed", lastPodId: waiting.id });
    await insertTask({ ...preserved, state: "needs_attention", lastPodId: attention.id });
    await insertTask({ ...preserved, state: "pr_opened", lastPodId: withFailed.id });
    await insertTask({ ...preserved, state: "failed", lastPodId: withFailed.id });
    await insertTask({ ...preserved, state: "pr_opened", lastPodId: withQueued.id });
    await insertTask({ state: "queued", lastPodId: withQueued.id });
    await insertTask({
      ...preserved,
      state: "pr_opened",
      recoveryRequired: true,
      lastPodId: withRecovery.id,
    });
    await insertTask({ state: "completed", worktreeState: "removed", lastPodId: plainIdle.id });
    for (const p of [recent, busy, bare]) {
      await insertTask({ ...preserved, state: "pr_opened", lastPodId: p.id });
    }

    const ids = (await podPool.waitingPods(cutoff())).map((p) => p.id);
    expect(ids).toContain(waiting.id);
    expect(ids).toContain(attention.id);
    for (const p of [withFailed, withQueued, withRecovery, plainIdle, recent, busy, bare]) {
      expect(ids).not.toContain(p.id);
    }
    // Off (no cutoff): nothing is started, only a release left half done is finished.
    expect((await podPool.waitingPods(null)).map((p) => p.id)).not.toContain(waiting.id);
  });

  it("releases every row of the StatefulSet, fenced against a run picking it meanwhile", async () => {
    const k = nextKey();
    const first = await stsPod(k);
    const second = await stsPod(k, { instanceIndex: 1 });
    await insertTask({ worktreeState: "preserved", state: "pr_opened", lastPodId: first.id });
    await insertTask({
      worktreeState: "preserved",
      state: "needs_attention",
      lastPodId: second.id,
    });

    const released = await podPool.releaseRepoPods([first, second], cutoff(), async () => {
      expect(await podPool.acquireSlot(first.id)).toBeNull();
      return true;
    });

    expect(released).toBe(true);
    for (const p of [first, second]) {
      expect(await podPool.getPod(p.id)).toMatchObject({
        state: "released",
        activeCount: 0,
        podName: p.podName,
      });
    }
  });

  it("refuses while another row of the StatefulSet is not waiting", async () => {
    const k = nextKey();
    const waiting = await stsPod(k);
    const working = await stsPod(k, { instanceIndex: 1, activeCount: 1 });
    await insertTask({ worktreeState: "preserved", state: "pr_opened", lastPodId: waiting.id });
    const destroy = vi.fn(async () => true);

    expect(await podPool.releaseRepoPods([waiting], cutoff(), destroy)).toBe(false);
    expect(destroy).not.toHaveBeenCalled();
    expect(await podPool.getPod(waiting.id)).toMatchObject({ state: "ready" });
    expect(await podPool.getPod(working.id)).toMatchObject({ state: "ready", activeCount: 1 });
  });

  it("a release the cluster could not finish stays fenced, and a later sweep finishes it", async () => {
    const k = nextKey();
    const held = await stsPod(k);
    await insertTask({ worktreeState: "preserved", state: "pr_opened", lastPodId: held.id });

    expect(await podPool.releaseRepoPods([held], cutoff(), async () => false)).toBe(false);
    expect(await podPool.getPod(held.id)).toMatchObject({ state: "terminating" });
    expect(await podPool.markPodProvisioning(held.id)).toBeNull();
    // The plain idle reaper leaves it to the release: a task still waits on it.
    expect((await podPool.idlePods("repo", cutoff())).map((p) => p.id)).not.toContain(held.id);

    // Even with the release switched off since, the half-done one is finished.
    const left = await podPool.waitingPods(null);
    expect(left.map((p) => p.id)).toContain(held.id);
    expect(
      await podPool.releaseRepoPods(
        left.filter((p) => p.id === held.id),
        null,
        async () => true,
      ),
    ).toBe(true);
    expect(await podPool.getPod(held.id)).toMatchObject({ state: "released" });
  });

  // A waiting task resumed while its pod's release is still deleting the
  // StatefulSet is queued: neither the waiting test nor the idle reaper's would
  // take the fenced row then, and every pick for the repo would be refused.
  it("finishes a fenced release even after its waiting task was resumed", async () => {
    const k = nextKey();
    const held = await stsPod(k);
    const task = await insertTask({
      worktreeState: "preserved",
      state: "pr_opened",
      lastPodId: held.id,
    });
    expect(await podPool.releaseRepoPods([held], cutoff(), async () => false)).toBe(false);
    await db.update(tasks).set({ state: "queued" }).where(eq(tasks.id, task.id));

    const left = (await podPool.waitingPods(null)).filter((p) => p.id === held.id);
    expect(left).toHaveLength(1);
    expect(await podPool.releaseRepoPods(left, null, async () => true)).toBe(true);
    expect(await podPool.getPod(held.id)).toMatchObject({ state: "released" });
  });

  it("leaves a partial scale-down's fenced tail to the idle reaper", async () => {
    const k = nextKey();
    const live = await stsPod(k);
    const tail = await stsPod(k, { instanceIndex: 1, state: "terminating" });
    await insertTask({ worktreeState: "preserved", state: "pr_opened", lastPodId: live.id });

    const ids = (await podPool.waitingPods(null)).map((p) => p.id);
    expect(ids).not.toContain(tail.id);
    expect(ids).not.toContain(live.id);
  });

  it("a released pod is reaped once nothing waits on it any more", async () => {
    const k = nextKey();
    const released = await stsPod(k, { state: "released" });
    const stillWaiting = await stsPod(`${k}-b`, { state: "released" });
    await insertTask({ worktreeState: "preserved", state: "completed", lastPodId: released.id });
    await insertTask({
      worktreeState: "preserved",
      state: "pr_opened",
      lastPodId: stillWaiting.id,
    });

    const ids = (await podPool.idlePods("repo", cutoff())).map((p) => p.id);
    expect(ids).toContain(released.id);
    expect(ids).not.toContain(stillWaiting.id);
    expect(await podPool.retireIdleRepoPods([released], cutoff(), async () => true)).toBe(true);
    expect(await podPool.getPod(released.id)).toBeNull();
  });

  function restoring(workloadGone: () => Promise<boolean>) {
    const recreated: string[] = [];
    return {
      recreated,
      create: async (): Promise<podPool.AgentPod> => {
        throw new Error("a released pod is restored, never created anew");
      },
      restore: {
        workloadGone,
        recreate: async (p: podPool.AgentPod) => {
          recreated.push(p.id);
          await podPool.markPodProvisioning(p.id);
          running.add(p.podName!);
          return podPool.markPodReady(p.id, { podName: p.podName!, podId: null });
        },
      },
    };
  }

  it("a resume restores its own released pod first, and the StatefulSet's other rows come back", async () => {
    const k = nextKey();
    const first = await stsPod(k, { state: "released", up: false });
    const own = await stsPod(k, { state: "released", instanceIndex: 1, up: false });
    const pool = restoring(async () => true);

    const picked = await podPool.pickPod("repo", k, {
      isolationKey: "test-boundary",
      preferredPodId: own.id,
      maxAgentsPerPod: 2,
      maxPodInstances: 2,
      reserveSlot: true,
      ...pool,
    });

    expect(picked).toMatchObject({ id: own.id, state: "ready", activeCount: 1 });
    expect(pool.recreated).toEqual([own.id]);
    // It comes back with the StatefulSet; the health sweep marks it ready.
    expect(await podPool.getPod(first.id)).toMatchObject({ state: "provisioning" });
  });

  it("new work for the repo restores a released pod under its row", async () => {
    const k = nextKey();
    const released = await stsPod(k, { state: "released", up: false });
    const pool = restoring(async () => true);

    const picked = await podPool.pickPod("repo", k, {
      isolationKey: "test-boundary",
      maxAgentsPerPod: 2,
      maxPodInstances: 1,
      ...pool,
    });

    expect(picked).toMatchObject({ id: released.id, state: "ready" });
    expect(pool.recreated).toEqual([released.id]);
  });

  it("a released pod whose StatefulSet exists again waits like a pod coming back", async () => {
    const k = nextKey();
    const released = await stsPod(k, { state: "released", up: false });
    const pool = restoring(async () => false);

    await expect(
      podPool.pickPod("repo", k, {
        isolationKey: "test-boundary",
        maxAgentsPerPod: 2,
        maxPodInstances: 1,
        ...pool,
      }),
    ).rejects.toThrow("Pod is recovering");
    expect(pool.recreated).toEqual([]);
    expect(await podPool.getPod(released.id)).toMatchObject({ state: "provisioning" });
  });

  it("a cluster that can't be asked leaves a released pod released", async () => {
    const k = nextKey();
    const released = await stsPod(k, { state: "released", up: false });
    const pool = restoring(async () => {
      throw Object.assign(new Error("Service Unavailable"), { code: 503 });
    });

    await expect(
      podPool.pickPod("repo", k, {
        isolationKey: "test-boundary",
        preferredPodId: released.id,
        maxAgentsPerPod: 2,
        maxPodInstances: 1,
        ...pool,
      }),
    ).rejects.toThrow("Service Unavailable");
    expect(await podPool.getPod(released.id)).toMatchObject({ state: "released" });
  });
});
