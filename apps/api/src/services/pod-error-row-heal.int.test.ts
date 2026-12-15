/**
 * An agent_pods row stuck in `error` while its real pod is back to running
 * (externally restored, restarted): picking must not throw fatally on the
 * stale row, it heals the row back to ready and uses the pod. A row whose
 * real pod is not running keeps today's behaviour (recover / delete path).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import { agentPods } from "../db/schema.js";

const running = new Set<string>();
let apiDown = false;
vi.mock("./container-service.js", () => ({
  getRuntime: () => ({
    status: async (h: { name: string }) => {
      if (apiDown) throw Object.assign(new Error("Service Unavailable"), { code: 503 });
      if (!running.has(h.name)) throw Object.assign(new Error("pods not found"), { code: 404 });
      return { state: "running" };
    },
  }),
}));

import * as podPool from "./agent-pod-pool.js";

let key = 0;
const nextKey = () => `heal-key-${++key}-${Date.now()}`;

async function errorRow(
  poolKey: string,
  over: Partial<typeof agentPods.$inferInsert> & { up?: boolean } = {},
) {
  const { up = true, ...values } = over;
  const name = `pod-${poolKey}-${values.instanceIndex ?? 0}-${Math.random().toString(36).slice(2, 6)}`;
  const [row] = await db
    .insert(agentPods)
    .values({
      isolationKey: "test-boundary",
      pool: "repo",
      poolKey,
      state: "error",
      managedBy: "statefulset",
      podName: name,
      statefulSetName: `sts-${poolKey}`,
      errorMessage: "Pod crashed: container died",
      ...values,
    })
    .returning();
  if (up && row.podName) running.add(row.podName);
  return row;
}

function creator(poolKey: string) {
  const created: number[] = [];
  return {
    created,
    create: async (instanceIndex: number) => {
      created.push(instanceIndex);
      const row = await podPool.insertPod({
        isolationKey: "test-boundary",
        pool: "repo",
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

const restore = {
  workloadGone: async () => false,
  recreate: async () => {
    throw new Error("recreate must not run while the workload exists");
  },
};

function pick(
  k: string,
  opts: Partial<Parameters<typeof podPool.pickPod>[2]> = {},
  c = creator(k),
) {
  return podPool.pickPod("repo", k, {
    isolationKey: "test-boundary",
    maxAgentsPerPod: 2,
    maxPodInstances: 1,
    create: c.create,
    restore,
    ...opts,
  });
}

beforeEach(() => {
  running.clear();
  apiDown = false;
});

describe("an error row whose real pod is running", () => {
  it("pickPod heals the row and returns it instead of throwing Pod needs recovery", async () => {
    const k = nextKey();
    const row = await errorRow(k);
    const c = creator(k);

    const picked = await pick(k, {}, c);

    expect(picked.id).toBe(row.id);
    expect(picked.state).toBe("ready");
    expect(picked.errorMessage).toBeNull();
    expect(c.created).toEqual([]);
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "ready", errorMessage: null });
  });

  it("pickPod heals an error row reached via preferredPodId", async () => {
    const k = nextKey();
    const row = await errorRow(k);
    const c = creator(k);

    const picked = await pick(k, { preferredPodId: row.id }, c);

    expect(picked.id).toBe(row.id);
    expect(picked.state).toBe("ready");
    expect(c.created).toEqual([]);
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "ready", errorMessage: null });
  });
});

describe("non-repo pools", () => {
  it.each(["standalone", "persistent-agent"] as const)(
    "pickPod heals a running pod's error row in the %s pool too",
    async (pool) => {
      const k = nextKey();
      const row = await errorRow(k, { pool });

      const picked = await podPool.pickPod(pool, k, {
        isolationKey: "test-boundary",
        maxAgentsPerPod: 2,
        maxPodInstances: 1,
        create: async () => {
          throw new Error("a running pod must be healed instead of creating one");
        },
      });

      expect(picked.id).toBe(row.id);
      expect(picked.state).toBe("ready");
      expect(await podPool.getPod(row.id)).toMatchObject({
        state: "ready",
        errorMessage: null,
      });
    },
  );
});

describe("an error row whose real pod is not running keeps the current behaviour", () => {
  it("statefulset: still throws Pod needs recovery and keeps the row", async () => {
    const k = nextKey();
    const row = await errorRow(k, { up: false });
    const c = creator(k);

    await expect(pick(k, {}, c)).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(c.created).toEqual([]);
    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "error",
      errorMessage: row.errorMessage,
    });
  });

  it("bare pod: still deletes the row", async () => {
    const k = nextKey();
    const row = await errorRow(k, { up: false, managedBy: "bare-pod" });
    const c = creator(k);

    const picked = await pick(k, {}, c);

    expect(await podPool.getPod(row.id)).toBeNull();
    expect(c.created).toEqual([0]);
    expect(picked.state).toBe("ready");
  });
});

describe("waitForProvisioning on an error row whose real pod is running", () => {
  it("heals and returns ready instead of throwing Pod failed", async () => {
    const k = nextKey();
    const row = await errorRow(k);

    const ready = await podPool.waitForProvisioning(row, 10_000);

    expect(ready).toMatchObject({ id: row.id, state: "ready" });
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "ready", errorMessage: null });
  });

  it("an error row whose pod is not running still throws Pod failed", async () => {
    const k = nextKey();
    const row = await errorRow(k, { up: false });

    await expect(podPool.waitForProvisioning(row, 2_000)).rejects.toThrow("Pod failed");
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "error" });
  });
});

describe("an error row while the cluster cannot be asked", () => {
  it("pickPod never heals and keeps the row in error", async () => {
    const k = nextKey();
    const row = await errorRow(k);
    apiDown = true;

    await expect(pick(k)).rejects.toThrow("Service Unavailable");
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "error" });
  });

  it("waitForProvisioning never heals and keeps the row in error", async () => {
    const k = nextKey();
    const row = await errorRow(k);
    apiDown = true;

    await expect(podPool.waitForProvisioning(row, 2_000)).rejects.toThrow("Service Unavailable");
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "error" });
  });
});
