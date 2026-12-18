/**
 * The one writer that derives an `agent_pods` row's health state from what
 * Kubernetes reports. The health sweep and `pickPod` both ask this module
 * what the cluster says and let it apply the resulting row transition, so the
 * two paths cannot disagree about a row.
 *
 * Identity and the desired slot stay on the row (`statefulSetName` and
 * `instanceIndex` name a StatefulSet pod even before `podName` is recorded);
 * observed state (`ready` / `provisioning` / `error`) is what this module
 * writes, guarded by CAS-style conditions so concurrent writers never stomp a
 * foreign transition.
 */
import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods, podHealthEvents } from "../db/schema.js";
import { getRuntime } from "./container-service.js";
import { getWorkloadManager } from "./k8s-workload-service.js";
import { isPodNotFound } from "../utils/pod-status.js";
import { logger } from "../logger.js";
import { recordPodHealthEvent } from "../telemetry/metrics.js";
import { emitPodHealthEventLog } from "../telemetry/logs.js";

export type PodRow = typeof agentPods.$inferSelect;

/**
 * The Kubernetes pod name for a row. A StatefulSet pod's name is its
 * controller's name and the row's ordinal; a row whose `podName` was never
 * written (the create failed before the pod wait) still names its pod.
 */
export function podNameOf(
  pod: Pick<PodRow, "podName" | "managedBy" | "statefulSetName" | "instanceIndex">,
): string | null {
  if (pod.podName) return pod.podName;
  if (pod.managedBy === "statefulset" && pod.statefulSetName) {
    return `${pod.statefulSetName}-${pod.instanceIndex}`;
  }
  return null;
}

/**
 * Whether the StatefulSet was last asked for by this exact row. A row whose
 * create failed before its pod name was recorded must not be put in service
 * because an older pod from a previous row happens to run at its ordinal.
 */
export async function statefulSetOwnsRow(
  pod: Pick<PodRow, "id" | "managedBy" | "statefulSetName">,
): Promise<boolean> {
  if (pod.managedBy !== "statefulset" || !pod.statefulSetName) return false;
  try {
    const manager = getWorkloadManager() as {
      statefulSetRowId?: (name: string) => Promise<string | null>;
    };
    if (typeof manager.statefulSetRowId !== "function") return false;
    return (await manager.statefulSetRowId(pod.statefulSetName)) === pod.id;
  } catch (err) {
    logger.warn(
      { err, statefulSetName: pod.statefulSetName, podId: pod.id },
      "Could not tell which row a StatefulSet belongs to; leaving the row alone",
    );
    return false;
  }
}

export type PodObservation =
  | { kind: "status"; state: string; reason?: string }
  | { kind: "not_found"; error: unknown }
  | { kind: "unreachable"; error: unknown };

/** Ask the cluster about the row's pod; never throws for an outage or a missing pod. */
export async function observePod(pod: PodRow): Promise<PodObservation> {
  const name = podNameOf(pod);
  if (!name) return { kind: "not_found", error: new Error("Pod row has no Kubernetes name") };
  try {
    const status = await getRuntime().status({ id: pod.podId ?? name, name });
    return { kind: "status", state: status.state, reason: status.reason };
  } catch (err) {
    if (isPodNotFound(err)) return { kind: "not_found", error: err };
    // An API outage is not evidence that the workload has disappeared.
    return { kind: "unreachable", error: err };
  }
}

/**
 * The pod runs: put its row back in service, record the recovery and return
 * the row. Only transitions rows in one of `fromStates`, so a concurrent
 * writer's transition is left untouched (returns null).
 */
export async function markPodRecovered(
  podId: string,
  opts: { podName: string; fromStates?: Array<"error" | "provisioning"> },
): Promise<PodRow | null> {
  const fromStates = opts.fromStates ?? ["error", "provisioning"];
  const [row] = await db
    .update(agentPods)
    .set({
      state: "ready",
      podName: opts.podName,
      errorMessage: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentPods.id, podId),
        inArray(agentPods.state, fromStates),
        ne(agentPods.state, "terminating"),
      ),
    )
    .returning();
  if (!row) return null;
  await db.insert(podHealthEvents).values({
    workspaceId: row.workspaceId,
    repoPodId: row.id,
    repoUrl: row.poolKey,
    eventType: "healthy",
    podName: row.podName,
    message: "Pod recovered",
  });
  recordPodHealthEvent("healthy", row.poolKey);
  emitPodHealthEventLog("healthy", row.podName ?? "unknown", row.poolKey);
  logger.info(
    {
      podId: row.id,
      podName: row.podName,
      pool: row.pool,
      poolKey: row.poolKey,
      state: row.state,
      message: "Pod recovered",
    },
    "Pod recovered",
  );
  return row;
}

/** A StatefulSet pod died or vanished: its controller will restart it, wait for it. */
export async function markPodAwaitingRestart(
  podId: string,
  podName: string,
  errorMessage: string,
): Promise<void> {
  await db
    .update(agentPods)
    .set({
      state: "provisioning",
      podName,
      activeCount: 0,
      errorMessage,
      updatedAt: new Date(),
    })
    .where(and(eq(agentPods.id, podId), ne(agentPods.state, "terminating")));
}

/** A bare pod died or vanished: mark its row failed before it is removed. */
export async function markBarePodFailed(podId: string, errorMessage: string): Promise<void> {
  await db
    .update(agentPods)
    .set({ state: "error", errorMessage, updatedAt: new Date() })
    .where(and(eq(agentPods.id, podId), ne(agentPods.state, "terminating")));
}
