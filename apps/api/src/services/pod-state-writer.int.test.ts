import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods } from "../db/schema.js";

import { markPodError, markPodReady, markWorkloadEnsured } from "./agent-pod-pool.js";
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

describe("pod-state-writer ownership and CAS guards", () => {
  it("statefulSetOwnsRow trusts the row's workload_ensured flag", async () => {
    const owned = await insertPod();
    await setEnsured(owned.id, true);
    expect(await statefulSetOwnsRow(await get(owned.id))).toBe(true);

    const notOwned = await insertPod();
    await setEnsured(notOwned.id, false);
    expect(await statefulSetOwnsRow(await get(notOwned.id))).toBe(false);
  });

  it("markPodError does not overwrite a row that was healed meanwhile", async () => {
    const row = await insertPod({ state: "error", errorMessage: "old" });
    await markPodRecovered(row.id, { podName: row.podName!, fromStates: ["error"] });

    await markPodError(row.id, new Error("late provisioning failure"));

    expect(await get(row.id)).toMatchObject({ state: "ready", errorMessage: null });
  });

  it("markPodError marks a provisioning row failed", async () => {
    const row = await insertPod({ state: "provisioning", errorMessage: null });

    await markPodError(row.id, new Error("create failed"));

    expect(await get(row.id)).toMatchObject({
      state: "error",
      errorMessage: "Error: create failed",
    });
  });

  it("markPodReady does not overwrite a row that left provisioning", async () => {
    const row = await insertPod({
      state: "error",
      managedBy: "bare-pod",
      errorMessage: "old",
      podName: "old-pod",
      podId: "old-id",
    });

    await expect(markPodReady(row.id, { podName: "late-pod", podId: "late-id" })).rejects.toThrow();
    expect(await get(row.id)).toMatchObject({
      state: "error",
      podName: "old-pod",
      podId: "old-id",
      errorMessage: "old",
    });
  });

  it("markWorkloadEnsured does not revive a terminating row", async () => {
    const row = await insertPod({ state: "terminating" });
    await setEnsured(row.id, false);

    await markWorkloadEnsured(row.id);

    expect((await get(row.id)).workloadEnsured).toBe(false);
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
