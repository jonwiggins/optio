import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods } from "../db/schema.js";

const annotationOwner = vi.hoisted(() => ({ id: null as string | null }));
vi.mock("./k8s-workload-service.js", () => ({
  getWorkloadManager: () => ({
    statefulSetRowId: async () => annotationOwner.id,
  }),
}));

import {
  markBarePodFailed,
  markPodAwaitingRestart,
  markPodRecovered,
  statefulSetOwnsRow,
} from "./pod-state-writer.js";

let n = 0;
async function insertPod(overrides: Partial<typeof agentPods.$inferInsert> = {}) {
  const key = `writer-${++n}-${Date.now()}`;
  const [row] = await db
    .insert(agentPods)
    .values({
      pool: "repo",
      poolKey: key,
      isolationKey: "boundary",
      instanceIndex: 0,
      managedBy: "statefulset",
      statefulSetName: `sts-${key}`,
      podName: `sts-${key}-0`,
      state: "error",
      ...overrides,
    })
    .returning();
  return row;
}

async function setEnsured(id: string, ensured: boolean) {
  await db.execute(
    sql.raw(
      `UPDATE agent_pods SET workload_ensured = ${ensured ? "true" : "false"} WHERE id = '${id}'`,
    ),
  );
}

async function get(id: string) {
  const [row] = await db.select().from(agentPods).where(eq(agentPods.id, id));
  if (!row) throw new Error(`agent_pods row ${id} not found`);
  return row;
}

beforeEach(() => {
  annotationOwner.id = null;
});

describe("pod-state-writer ownership and CAS guards", () => {
  it("statefulSetOwnsRow trusts the row's workload_ensured flag, not a StatefulSet annotation", async () => {
    const owned = await insertPod();
    await setEnsured(owned.id, true);
    annotationOwner.id = null;
    expect(await statefulSetOwnsRow(await get(owned.id))).toBe(true);

    const notOwned = await insertPod();
    await setEnsured(notOwned.id, false);
    // Even an old annotation naming this row must not put an unensured row in service.
    annotationOwner.id = notOwned.id;
    expect(await statefulSetOwnsRow(await get(notOwned.id))).toBe(false);
  });

  it("markPodRecovered resets activeCount when a row comes back in service", async () => {
    const row = await insertPod({ state: "error", activeCount: 2 });

    const recovered = await markPodRecovered(row.id, { podName: row.podName! });

    expect(recovered).toMatchObject({ state: "ready", activeCount: 0 });
    expect(await get(row.id)).toMatchObject({ state: "ready", activeCount: 0 });
  });

  it("markPodRecovered leaves a concurrent provisioning transition untouched", async () => {
    const row = await insertPod({ state: "error", errorMessage: "old" });
    await db
      .update(agentPods)
      .set({ state: "provisioning", errorMessage: "other writer" })
      .where(eq(agentPods.id, row.id));

    const recovered = await markPodRecovered(row.id, {
      podName: row.podName!,
      fromStates: ["error"],
    });

    expect(recovered).toBeNull();
    expect(await get(row.id)).toMatchObject({
      state: "provisioning",
      errorMessage: "other writer",
    });
  });

  it("markPodAwaitingRestart only moves rows still in the expected fromStates", async () => {
    const concurrent = await insertPod({ state: "ready", activeCount: 2, errorMessage: null });

    await markPodAwaitingRestart(concurrent.id, concurrent.podName!, "crashed", {
      fromStates: ["error"],
    });

    expect(await get(concurrent.id)).toMatchObject({
      state: "ready",
      activeCount: 2,
      errorMessage: null,
    });

    const expected = await insertPod({ state: "error" });
    await markPodAwaitingRestart(expected.id, expected.podName!, "crashed", {
      fromStates: ["error"],
    });
    expect(await get(expected.id)).toMatchObject({
      state: "provisioning",
      activeCount: 0,
      errorMessage: "crashed",
    });
  });

  it("markBarePodFailed only marks rows still in the expected fromStates", async () => {
    const concurrent = await insertPod({ state: "ready", errorMessage: null });

    await markBarePodFailed(concurrent.id, "crashed", { fromStates: ["error"] });
    expect(await get(concurrent.id)).toMatchObject({ state: "ready", errorMessage: null });

    const expected = await insertPod({ state: "ready", managedBy: "bare-pod" });
    await markBarePodFailed(expected.id, "crashed", { fromStates: ["ready"] });
    expect(await get(expected.id)).toMatchObject({ state: "error", errorMessage: "crashed" });
  });
});
