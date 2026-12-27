import { agentNodePlacement } from "./agent-node-placement.js";
import { withAgentOfflineEnv } from "./agent-offline-env.js";
import { podIsolationKey, isolatedPodResource } from "./pod-isolation.js";
/**
 * Pods for Jobs (standalone runs): runs of one Job share pods, scaling out to
 * the Job's `maxPodInstances` replicas each hosting up to `maxAgentsPerPod`
 * concurrent runs. Rows live in `agent_pods` (pool "standalone", keyed by the
 * Job's id); picking, slots, and count repair are agent-pod-pool's.
 */
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods, workflowRuns, interactiveSessions, sessionChatTurns } from "../db/schema.js";
import { getRuntime } from "./container-service.js";
import type { ContainerSpec } from "@optio/shared";
import { generateWorkflowPodName, parseIntEnv, type RepoImageConfig } from "@optio/shared";
import { logger } from "../logger.js";
import { resolveImage } from "./repo-pool-service.js";
import { getWorkloadManager, isStatefulSetEnabled } from "./k8s-workload-service.js";
import * as podPool from "./agent-pod-pool.js";
import { buildPooledStartScript, KEEP_POD_ALIVE } from "../utils/pod-env.js";
import { runHome } from "../utils/harness-config.js";
import type { RunStartResult } from "@optio/container-runtime";
import { updatedAtMatches } from "../utils/pg-timestamp.js";

const IDLE_TIMEOUT_MS = parseIntEnv("OPTIO_WORKFLOW_POD_IDLE_MS", 600000); // 10 min default
const REMOVE_TIMEOUT_MS = 15_000;

export type WorkflowPod = podPool.AgentPod;

export interface GetOrCreateOpts {
  preferredPodId?: string;
  maxAgentsPerPod?: number;
  maxPodInstances?: number;
  imageConfig?: RepoImageConfig;
  workspaceId?: string | null;
  ownerUserId?: string | null;
  credentialProfile?: unknown;
  cpuRequest?: string | null;
  cpuLimit?: string | null;
  memoryRequest?: string | null;
  memoryLimit?: string | null;
  /**
   * Hold a slot on the pod from the pick on (agent-pod-pool's `reserveSlot`):
   * the caller starts its run with `slotReserved` and gives the slot back.
   */
  reserveSlot?: boolean;
}

/** Pick (or create) a pod for a run of `workflowId` — see agent-pod-pool's pickPod. */
export async function getOrCreateWorkflowPod(
  workflowId: string,
  opts: GetOrCreateOpts = {},
): Promise<WorkflowPod> {
  return podPool.pickPod("standalone", workflowId, {
    isolationKey: podIsolationKey(opts),
    preferredPodId: opts.preferredPodId,
    maxAgentsPerPod: opts.maxAgentsPerPod ?? 2,
    maxPodInstances: opts.maxPodInstances ?? 1,
    reserveSlot: opts.reserveSlot,
    create: (instanceIndex) =>
      isStatefulSetEnabled()
        ? createWorkflowPodViaJob(workflowId, instanceIndex, opts)
        : createWorkflowPod(workflowId, instanceIndex, opts),
  });
}

function buildInitScript(): string {
  return [
    "set -e",
    "mkdir -p /workspace/runs",
    "touch /workspace/.ready",
    "echo '[optio] Workflow pod ready'",
    KEEP_POD_ALIVE,
  ].join("\n");
}

function podSpec(
  name: string,
  workflowId: string,
  instanceIndex: number,
  opts: GetOrCreateOpts,
): ContainerSpec {
  return {
    name,
    image: resolveImage(opts.imageConfig),
    command: ["bash", "-c", buildInitScript()],
    env: withAgentOfflineEnv({
      OPTIO_WORKFLOW_ID: workflowId,
      OPTIO_POD_INSTANCE_INDEX: String(instanceIndex),
    }),
    workDir: "/workspace",
    serviceAccountName: process.env.OPTIO_AGENT_SERVICE_ACCOUNT_NAME,
    ...agentNodePlacement(),
    imagePullPolicy: (process.env.OPTIO_IMAGE_PULL_POLICY as any) ?? "Never",
    cpuRequest: opts.cpuRequest ?? undefined,
    cpuLimit: opts.cpuLimit ?? undefined,
    memoryRequest: opts.memoryRequest ?? undefined,
    memoryLimit: opts.memoryLimit ?? undefined,
    labels: {
      "optio.workflow-id": workflowId.slice(0, 63),
      "optio.instance-index": String(instanceIndex),
      "optio.type": "workflow-pod",
      "managed-by": "optio",
    },
  };
}

async function createWorkflowPod(
  workflowId: string,
  instanceIndex: number,
  opts: GetOrCreateOpts,
): Promise<WorkflowPod> {
  const record = await podPool.insertPod({
    pool: "standalone",
    poolKey: workflowId,
    isolationKey: podIsolationKey(opts),
    instanceIndex,
    workspaceId: opts.workspaceId ?? undefined,
  });

  const rt = getRuntime();
  const podName = generateWorkflowPodName(workflowId, instanceIndex);
  try {
    const handle = await rt.create(podSpec(podName, workflowId, instanceIndex, opts));
    const ready = await podPool.markPodReady(record.id, { podName: handle.name, podId: handle.id });
    logger.info({ workflowId, instanceIndex, podName: handle.name }, "Workflow pod created");
    return ready;
  } catch (err) {
    await podPool.markPodError(record.id, err);
    try {
      await rt.destroy({ id: podName, name: podName });
      logger.info({ podName }, "Cleaned up failed workflow pod");
    } catch (cleanupErr) {
      logger.warn({ err: cleanupErr, podName }, "Failed to cleanup errored workflow pod");
    }
    throw err;
  }
}

/**
 * Create a workflow pod managed by a K8s Job. Used when OPTIO_STATEFULSET_ENABLED=true.
 */
async function createWorkflowPodViaJob(
  workflowId: string,
  instanceIndex: number,
  opts: GetOrCreateOpts,
): Promise<WorkflowPod> {
  const jobName = `${isolatedPodResource("optio-wf", workflowId, podIsolationKey(opts))}-${instanceIndex}`;
  const record = await podPool.insertPod({
    pool: "standalone",
    poolKey: workflowId,
    isolationKey: podIsolationKey(opts),
    instanceIndex,
    workspaceId: opts.workspaceId ?? undefined,
    jobName,
    managedBy: "job",
  });

  try {
    const result = await getWorkloadManager().createJob({
      name: jobName,
      spec: podSpec(jobName, workflowId, instanceIndex, opts),
    });
    const ready = await podPool.markPodReady(record.id, {
      podName: result.podName,
      podId: result.podId,
    });
    logger.info(
      { workflowId, instanceIndex, podName: result.podName, jobName },
      "Workflow pod created via Job",
    );
    return ready;
  } catch (err) {
    await podPool.markPodError(record.id, err);
    try {
      await getWorkloadManager().deleteJob(jobName);
      logger.info({ jobName }, "Cleaned up failed workflow Job");
    } catch (cleanupErr) {
      logger.warn({ err: cleanupErr, jobName }, "Failed to cleanup errored workflow Job");
    }
    throw err;
  }
}

/**
 * Starts a Job run's agent in a pooled pod under the run protocol
 * (run-protocol.ts): the run's env, setup files and setup commands in its
 * own directory, then the agent launched under its supervisor, and the
 * exec returns once it runs. The run holds a slot on the pod from here
 * (given back by `releaseRun`, from whichever instance finishes the run).
 * With `slotReserved` the caller took the slot when it picked the pod
 * (`reserveSlot`) and keeps it whatever happens here. `initialStdin` is the run's first stdin (Claude's first stream-json
 * message), primed before the agent starts.
 */
export async function startRunInPod(
  pod: WorkflowPod,
  runId: string,
  agentCommand: string[],
  env: Record<string, string>,
  opts: { initialStdin: string; slotReserved?: boolean },
): Promise<RunStartResult> {
  if (!opts.slotReserved) await podPool.acquireSlot(pod.id);
  const script = buildPooledStartScript({
    env: { ...env, OPTIO_WORKFLOW_RUN_ID: runId },
    runId,
    workDir: `/workspace/runs/${runId}`,
    agentCommand,
    label: "workflow pod",
  });
  try {
    return await getRuntime().startRun(podPool.podHandle(pod), {
      runId,
      runDir: runHome(runId).podDir,
      script,
      initialStdin: opts.initialStdin,
    });
  } catch (err) {
    if (!opts.slotReserved) await podPool.releaseSlot(pod.id).catch(() => {});
    throw err;
  }
}

/**
 * A run's attempt on the pod ended: free the slot it took, and clear the
 * run's pod while the run still points at this attempt's (a retry may hold it
 * by now; `lastPodId` stays for retry affinity). Each step stands alone.
 */
export async function releaseRun(runId: string, podId: string, startedAt?: Date): Promise<void> {
  await podPool
    .releaseSlot(podId)
    .catch((err) => logger.warn({ err, runId, podId }, "Failed to release workflow pod slot"));
  await db
    .update(workflowRuns)
    .set({ podId: null, updatedAt: new Date() })
    .where(
      and(
        eq(workflowRuns.id, runId),
        eq(workflowRuns.podId, podId),
        startedAt ? updatedAtMatches(workflowRuns.startedAt, startedAt) : undefined,
      ),
    )
    .catch((err) => logger.warn({ err, runId, podId }, "Failed to clear the run's pod"));
}

/** Delete the pod from the cluster, then its row. Throws when the cluster didn't take it. */
async function removeWorkflowPod(pod: WorkflowPod): Promise<void> {
  if (pod.managedBy === "job" && pod.jobName) {
    await getWorkloadManager().deleteJob(pod.jobName);
  } else if (pod.podName) {
    await getRuntime().destroy(podPool.podHandle(pod));
  }
  await podPool.deletePod(pod.id);
}

/** The pods of `workflowId` that came up: one that never did has run nothing. */
const podsThatRan = (workflowId: string) =>
  db
    .select()
    .from(agentPods)
    .where(
      and(
        eq(agentPods.pool, "standalone"),
        eq(agentPods.poolKey, workflowId),
        isNotNull(agentPods.podName),
      ),
    );

export const workflowPodsLeft = async (workflowId: string): Promise<boolean> =>
  (await podsThatRan(workflowId)).length > 0;

/**
 * Delete every pod of `workflowId` now, busy or not. One that can't be
 * deleted, or not within REMOVE_TIMEOUT_MS, keeps its row for the next try.
 */
export async function removeWorkflowPods(workflowId: string): Promise<void> {
  await Promise.all(
    (await podsThatRan(workflowId)).map(async (pod) => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("The cluster did not answer")),
          REMOVE_TIMEOUT_MS,
        );
      });
      await Promise.race([removeWorkflowPod(pod), late])
        .catch((err) => logger.warn({ err, podId: pod.id }, "Failed to remove workflow pod"))
        .finally(() => clearTimeout(timer));
    }),
  );
}

/**
 * Reap idle workflow pods: ready, nothing running, and no use within
 * IDLE_TIMEOUT_MS. Higher instance indices go first so the pool contracts
 * LIFO, matching repo pods.
 */
export async function cleanupIdleWorkflowPods(): Promise<number> {
  const idle = await podPool.idlePods("standalone", new Date(Date.now() - IDLE_TIMEOUT_MS));
  let cleaned = 0;

  for (const pod of [...idle].sort((a, b) => b.instanceIndex - a.instanceIndex)) {
    try {
      // An interactive workspace is still in use while it waits for its owner.
      const [session] = await db
        .select({ id: interactiveSessions.id })
        .from(interactiveSessions)
        .where(and(eq(interactiveSessions.podId, pod.id), eq(interactiveSessions.state, "active")))
        .limit(1);
      if (session) continue;
      await removeWorkflowPod(pod);
      logger.info(
        {
          workflowId: pod.poolKey,
          instanceIndex: pod.instanceIndex,
          podName: pod.podName,
          managedBy: pod.managedBy,
        },
        "Cleaned up idle workflow pod",
      );
      cleaned++;
    } catch (err) {
      logger.warn({ err, podId: pod.id }, "Failed to cleanup workflow pod");
    }
  }

  return cleaned;
}

/**
 * Repair each Job pod's active count from the runs actually holding it
 * (running / provisioning with this pod_id). Mirrors
 * repo-pool-service.reconcileActiveTaskCounts.
 */
export async function reconcileActiveRunCounts(): Promise<number> {
  const rows = await db
    .select({ podId: workflowRuns.podId, n: sql<number>`count(*)::int` })
    .from(workflowRuns)
    .where(
      and(
        inArray(workflowRuns.state, ["running", "provisioning"]),
        sql`${workflowRuns.podId} IS NOT NULL`,
      ),
    )
    .groupBy(workflowRuns.podId);
  const sessions = await db
    .select({ podId: interactiveSessions.podId, n: sql<number>`count(*)::int` })
    .from(sessionChatTurns)
    .innerJoin(interactiveSessions, eq(sessionChatTurns.sessionId, interactiveSessions.id))
    .where(
      and(eq(sessionChatTurns.state, "running"), sql`${interactiveSessions.podId} IS NOT NULL`),
    )
    .groupBy(interactiveSessions.podId);
  const counts = new Map(rows.map((r) => [r.podId as string, r.n]));
  for (const row of sessions) counts.set(row.podId!, (counts.get(row.podId!) ?? 0) + row.n);
  return podPool.reconcileActiveCounts("standalone", counts);
}
