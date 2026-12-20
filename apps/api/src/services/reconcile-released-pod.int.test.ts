/**
 * A resumed task is provisioning before its pick has restored the
 * released pod it last ran on. The reconciler must read that pod as coming
 * back, not as dead, or it fails the very task it is resuming.
 */
import { afterAll, describe, expect, it } from "vitest";
import { reconcileRepo, TaskState } from "@optio/shared";
import { db } from "../db/client.js";
import { agentPods } from "../db/schema.js";
import { insertTask } from "../test-utils/integration/fixtures.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { reconcileQueue } from "./reconcile-queue.js";

afterAll(async () => {
  await reconcileQueue.close();
});

describe("a task whose last pod was released", () => {
  it("is not failed while it provisions: the released pod reads as pending", async () => {
    const [pod] = await db
      .insert(agentPods)
      .values({
        pool: "repo",
        poolKey: "https://github.com/it-org/released-pod",
        isolationKey: "test-boundary",
        managedBy: "statefulset",
        statefulSetName: "optio-repo-released",
        podName: "optio-repo-released-0",
        state: "released",
      })
      .returning();
    const task = await insertTask({ state: "provisioning", lastPodId: pod.id });

    const snapshot = await buildWorldSnapshot({ kind: "repo", id: task.id });

    expect(snapshot?.pod?.phase).toBe("pending");
    expect(reconcileRepo(snapshot!)).not.toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
    });
  });
});
