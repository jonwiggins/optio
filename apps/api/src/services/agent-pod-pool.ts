import { errorText } from "../utils/log-errors.js";
import { isPodNotFound } from "../utils/pod-status.js";
/**
 * The verbs every agent pod pool shares, over the one pod table
 * (`agent_pods`). A pool is what pods are shared across — a repo's pods, a
 * Job's pods, a persistent agent's pod — named by `(pool, poolKey)`. The
 * per-pool services build the pod spec and own their lifecycle quirks
 * (repo-pool-service: StatefulSets, PVCs, sidecars, the clone;
 * workflow-pool-service: Jobs; persistent-agent-pool-service: warm windows);
 * picking a pod, the row's lifecycle, slots, and count repair live here.
 */
import { and, asc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { parseIntEnv, type ContainerHandle } from "@optio/shared";
import { db } from "../db/client.js";
import { agentPods } from "../db/schema.js";
import { getRuntime } from "./container-service.js";
import { logger } from "../logger.js";
import { isUniqueViolation } from "../utils/db-errors.js";
import { preservedWorktreeRetentionMs } from "./preserved-worktree-retention.js";

export type PodPool = "repo" | "standalone" | "persistent-agent";
export type AgentPod = typeof agentPods.$inferSelect;

/**
 * A bare pod's row still `provisioning` after this was abandoned: its
 * creator went away mid-creation (a live one marks it ready, or failed, once
 * the runtime's create returns — the Kubernetes runtime gives a pod 120 s to
 * run). Whoever needs the pool then removes the row and makes a new pod.
 * Shorter in the scale-out e2e tier, where pods start at once.
 */
export const STALE_PROVISIONING_MS = parseIntEnv("OPTIO_STALE_PROVISIONING_MS", 10 * 60 * 1000);
/**
 * A row this young with no pod name yet is its creator's, between inserting
 * the row and creating the workload: a missing workload says nothing then.
 */
const WORKLOAD_CREATE_GRACE_MS = 30_000;
/** How many times a scale-up retries after losing an instance-index race. */
const CREATE_RACE_RETRIES = 3;
/** How long a run waits at a time for a pod another is bringing up. */
const PROVISIONING_WAIT_MS = parseIntEnv("OPTIO_PROVISIONING_WAIT_MS", 120_000);

/** Whether a pod row is a bare pod's provisioning that its creator abandoned (STALE_PROVISIONING_MS). */
export function provisioningAbandoned(
  pod: Pick<AgentPod, "state" | "createdAt" | "managedBy">,
  now = Date.now(),
): boolean {
  return (
    pod.state === "provisioning" &&
    pod.managedBy !== "statefulset" &&
    now - pod.createdAt.getTime() > STALE_PROVISIONING_MS
  );
}

/**
 * Whether a StatefulSet pod's row is a creation its creator abandoned: still
 * `provisioning`, never named, and untouched for STALE_PROVISIONING_MS. A
 * live creator names the row once its wait for the pod ends (ready when the
 * pod runs, failed when the wait times out, OPTIO_POD_READY_TIMEOUT_MS); one
 * that died in between — an API restart mid-create — leaves it like this for
 * good, and every pick would wait on it and time out. Unlike a bare pod's,
 * the row is not removed (its workspace outlives the pod): it is provisioned
 * again under the same id (`restore.recreate`), which finds the StatefulSet
 * and its running pod. Measured from `updatedAt`, so a recreate that is
 * itself still waiting is not second-guessed.
 */
export function statefulSetCreationAbandoned(
  pod: Pick<AgentPod, "state" | "updatedAt" | "managedBy" | "podName">,
  now = Date.now(),
): boolean {
  return (
    pod.state === "provisioning" &&
    pod.managedBy === "statefulset" &&
    !pod.podName &&
    now - pod.updatedAt.getTime() > STALE_PROVISIONING_MS
  );
}

/**
 * After a takeover of an abandoned row (`statefulSetCreationAbandoned`) that
 * failed before its pod was waited for — the Kubernetes API answered 503,
 * say: the row is put back as it was found, so the next pick takes it over
 * again. The failed create left it `error` with no name, and nothing returns
 * to such a row while its StatefulSet exists (it is not `workloadGone`, and
 * the health sweep skips rows without a name). A takeover that got as far as
 * the pod wait named the row and is the sweep's; a row someone else changed
 * meanwhile is theirs. The error stays on the row to be read.
 */
async function abandonAgain(pod: AgentPod): Promise<void> {
  await db
    .update(agentPods)
    .set({ state: "provisioning", updatedAt: pod.updatedAt })
    .where(and(eq(agentPods.id, pod.id), eq(agentPods.state, "error"), isNull(agentPods.podName)))
    .catch((err: unknown) =>
      logger.warn({ err, podId: pod.id }, "Could not put a failed takeover's row back"),
    );
}

/**
 * Another job's pod didn't become ready for a job that waited for it: its
 * creator is still at it, or failed. Nothing the waiting run tried went
 * wrong, so it may simply pick again; it ends with the creator, whose own
 * failures are counted. Not thrown when nobody is creating the pod
 * (`beingCreated`): that wait has no end of its own.
 */
export class OtherPodNotReadyError extends Error {}

/**
 * Whether some job may still be bringing a `provisioning` pod up. A creator
 * starts with no error on the row and is done with it, or dead, by
 * STALE_PROVISIONING_MS. An error on it is the health sweep's: a StatefulSet's
 * pod that crashed or was never created (a quota refused it), left to its
 * controller, and marked again by every sweep for as long as it is missing.
 */
function beingCreated(pod: AgentPod): boolean {
  return !pod.errorMessage && Date.now() - pod.updatedAt.getTime() < STALE_PROVISIONING_MS;
}

/**
 * Waits for another job's pod to finish provisioning — at most until the
 * row would count as abandoned (and never longer than `timeoutMs`). Null
 * when it timed out and the row is abandoned by now: the caller removes it
 * and makes a pod of its own. Otherwise `OtherPodNotReadyError`, or a plain
 * error when nobody is creating the pod: a failed start like any other.
 */
export async function waitForProvisioning(
  pod: AgentPod,
  timeoutMs = PROVISIONING_WAIT_MS,
): Promise<AgentPod | null> {
  const untilAbandoned = STALE_PROVISIONING_MS - (Date.now() - pod.createdAt.getTime()) + 1_000;
  const wait =
    pod.managedBy === "statefulset"
      ? timeoutMs
      : Math.max(1_000, Math.min(timeoutMs, untilAbandoned));
  try {
    return await waitForPodReady(pod.id, wait);
  } catch (err) {
    const now = await getPod(pod.id);
    if (now && provisioningAbandoned(now)) return null;
    throw err;
  }
}

export function podHandle(pod: Pick<AgentPod, "podId" | "podName">): ContainerHandle {
  return { id: pod.podId ?? pod.podName!, name: pod.podName! };
}

async function isRunning(pod: AgentPod): Promise<boolean> {
  if (!pod.podName) return false;
  try {
    return (await getRuntime().status(podHandle(pod))).state === "running";
  } catch (err) {
    if (isPodNotFound(err)) return false;
    // An API outage is not evidence that the workload has disappeared.
    throw err;
  }
}

export interface PickPodOpts {
  /** Required trust boundary; null legacy pods are never eligible. */
  isolationKey: string;
  /** Same-pod retry affinity: the pod the previous attempt ran on. */
  preferredPodId?: string;
  /** A conversation cannot continue in a different or newly created home. */
  requirePreferredPod?: boolean;
  maxAgentsPerPod: number;
  maxPodInstances: number;
  /**
   * Take a slot on the pod as part of picking it, so runs picking at once
   * can't all be given the same free slot: the caller holds a slot on the pod
   * it gets (and gives it back with `releaseSlot`) instead of calling
   * `acquireSlot` when its run starts.
   */
  reserveSlot?: boolean;
  /** Provision instance `instanceIndex` of the pool (insert its row, create the pod). */
  create: (instanceIndex: number) => Promise<AgentPod>;
  /**
   * For pods a controller keeps (a StatefulSet's replicas), whose rows are
   * never removed here because their workspace outlives the pod: how to tell
   * that the controller object itself no longer exists, and how to make it
   * again under the same row.
   */
  restore?: {
    /**
     * True only on definitive evidence that the workload object is gone (the
     * cluster answered 404). False while it exists, whatever its pod is
     * doing; throws when it can't tell.
     */
    workloadGone: (pod: AgentPod) => Promise<boolean>;
    /** Provision the pod again under its existing row (same id, same index). */
    recreate: (pod: AgentPod) => Promise<AgentPod>;
  };
}

/**
 * Pick (or create) a pod in a pool that scales out:
 *   1. the preferred pod, if it is up and has a free slot;
 *   2. the least-loaded ready pod with a free slot — rows whose pod is gone,
 *      errored, or stuck provisioning are removed on the way, and a pod still
 *      provisioning is waited for;
 *   3. at the instance limit, the least-loaded ready pod (the callers' own
 *      concurrency limits keep it from overfilling) or one still coming up;
 *   4. otherwise a new instance at the lowest free index (StatefulSet scaling
 *      only ever grows to `index + 1` replicas, so this maps onto the ordinal
 *      the controller keeps).
 *
 * A StatefulSet pod's row is kept through all of this (its workspace is
 * retained for recovery), with one exception to the waiting: when the
 * StatefulSet itself is definitively gone (`restore.workloadGone`), nothing
 * will ever bring the pod back, so it is made again under the same row
 * (`restore.recreate`) — the row's id, which runs and sessions point at, and
 * the volume claims, which are found again by name, both survive. A pod that
 * is slow, restarting or failing, or a cluster that can't be asked, changes
 * nothing.
 *
 * With `reserveSlot` a free slot is taken, not just seen (`takeFreeSlot`): a
 * caller that loses the last one to another picks again from the pool as it
 * is by then — a pod another caller began bringing up meanwhile is waited
 * for, before a new one is made and before a full one is shared. Each loss is
 * another caller's slot taken, so this ends: at the latest at the instance
 * limit with nothing coming up, where a full pod is shared.
 */
export async function pickPod(
  pool: PodPool,
  poolKey: string,
  opts: PickPodOpts,
  attempt = 0,
): Promise<AgentPod> {
  const take = async (pod: AgentPod): Promise<AgentPod | null> =>
    opts.reserveSlot ? takeFreeSlot(pod.id, opts.maxAgentsPerPod) : pod;
  // After losing a pod's last slot: the rows read so far are stale. Losing is
  // not a creation race (others got somewhere), so those retries start over.
  const pickAgain = () => pickPod(pool, poolKey, opts, 0);
  // The pod again, under the same row, when its StatefulSet no longer exists;
  // null (nothing done) when it exists, can't be checked, or is being created.
  // Also when its creator went away before naming the row: the StatefulSet
  // may well exist then, its pod running, but nobody will ever mark it ready.
  const restoreIfGone = async (pod: AgentPod): Promise<AgentPod | null> => {
    if (!opts.restore || pod.managedBy !== "statefulset") return null;
    if (statefulSetCreationAbandoned(pod)) {
      logger.warn(
        { podId: pod.id, pool, poolKey, statefulSetName: pod.statefulSetName },
        "Pod's creator went away before naming it; provisioning it again under the same row",
      );
      try {
        return await opts.restore.recreate(pod);
      } catch (err) {
        await abandonAgain(pod);
        throw err;
      }
    }
    const justInserted =
      pod.state === "provisioning" &&
      !pod.podName &&
      Date.now() - pod.createdAt.getTime() < WORKLOAD_CREATE_GRACE_MS;
    if (justInserted) return null;
    try {
      if (!(await opts.restore.workloadGone(pod))) return null;
    } catch (err) {
      // An API outage is not evidence that the workload has disappeared.
      logger.warn({ err, podId: pod.id, pool }, "Workload check failed; keeping the pod's row");
      return null;
    }
    logger.warn(
      { podId: pod.id, pool, poolKey, state: pod.state, statefulSetName: pod.statefulSetName },
      "Pod's StatefulSet no longer exists; creating it again under the same row",
    );
    return opts.restore.recreate(pod);
  };

  // A released pod (releaseRepoPods) is needed again: its StatefulSet is made
  // again under this row. The restored StatefulSet brings back a replica for
  // every row it has, so its other released rows go back to provisioning, for
  // the health sweep to mark ready when their pods run. When the StatefulSet
  // exists after all (made again by someone else), the row waits for its pod
  // like any pod coming back. A cluster that can't be asked leaves it released.
  const restoreReleased = async (pod: AgentPod): Promise<AgentPod> => {
    if (opts.restore && (await opts.restore.workloadGone(pod))) {
      logger.info(
        { podId: pod.id, pool, poolKey, statefulSetName: pod.statefulSetName },
        "Released pod needed again; creating its StatefulSet under the same row",
      );
      const restored = await opts.restore.recreate(pod);
      await db
        .update(agentPods)
        .set({ state: "provisioning", errorMessage: null, updatedAt: new Date() })
        .where(
          and(eq(agentPods.statefulSetName, pod.statefulSetName!), eq(agentPods.state, "released")),
        );
      return restored;
    }
    await markPodProvisioning(pod.id);
    throw new Error("Pod is recovering; its persistent workspace is retained");
  };

  if (opts.preferredPodId) {
    const preferred = await getPod(opts.preferredPodId);
    // The run's own pod first: its worktree and session are on its claims.
    if (
      preferred?.state === "released" &&
      preferred.pool === pool &&
      preferred.poolKey === poolKey &&
      preferred.isolationKey === opts.isolationKey
    ) {
      return (await take(await restoreReleased(preferred))) ?? pickAgain();
    }
    if (
      preferred?.state === "ready" &&
      preferred.pool === pool &&
      preferred.poolKey === poolKey &&
      preferred.isolationKey === opts.isolationKey &&
      preferred.activeCount < opts.maxAgentsPerPod &&
      (await isRunning(preferred))
    ) {
      const taken = await take(preferred);
      if (taken) return taken;
    }
  }

  if (opts.requirePreferredPod)
    throw new Error("The original review pod is busy or unavailable. Retry or start a new review.");

  const pods = await db
    .select()
    .from(agentPods)
    .where(
      and(
        eq(agentPods.pool, pool),
        eq(agentPods.poolKey, poolKey),
        eq(agentPods.isolationKey, opts.isolationKey),
      ),
    )
    .orderBy(asc(agentPods.activeCount));

  // The reaper owns its ordinals until the cluster operation succeeds.
  // In particular, do not create a higher ordinal under a shrinking set.
  if (pods.some((p) => p.state === "terminating")) throw new Error(RETIRING);
  for (const pod of pods) {
    if (pod.state === "ready" && pod.podName && pod.activeCount < opts.maxAgentsPerPod) {
      if (await isRunning(pod)) {
        return (await take(pod)) ?? pickAgain();
      }
      if (pod.managedBy === "statefulset") {
        const restored = await restoreIfGone(pod);
        if (restored) return (await take(restored)) ?? pickAgain();
        throw new Error("Pod is recovering; its persistent workspace is retained");
      }
      await deletePod(pod.id);
    } else if (pod.state === "released") {
      return (await take(await restoreReleased(pod))) ?? pickAgain();
    } else if (pod.state === "provisioning") {
      const restored = await restoreIfGone(pod);
      if (restored) return (await take(restored)) ?? pickAgain();
      if (!provisioningAbandoned(pod)) {
        const ready = await waitForProvisioning(pod);
        // Up — and maybe full already of the runs that waited for it with us.
        if (ready) return (await take(ready)) ?? pickAgain();
      }
      logger.warn(
        { podId: pod.id, pool, ageMs: Date.now() - pod.createdAt.getTime() },
        "Removing a pod stuck provisioning",
      );
      await deletePod(pod.id);
    } else if (pod.state === "error") {
      if (pod.managedBy === "statefulset") {
        const restored = await restoreIfGone(pod);
        if (restored) return (await take(restored)) ?? pickAgain();
        throw new Error("Pod needs recovery; its persistent workspace is retained");
      }
      await deletePod(pod.id);
    }
  }

  const live = await db
    .select()
    .from(agentPods)
    .where(
      and(
        eq(agentPods.pool, pool),
        eq(agentPods.poolKey, poolKey),
        eq(agentPods.isolationKey, opts.isolationKey),
      ),
    )
    .orderBy(asc(agentPods.activeCount));
  if (live.some((p) => p.state === "terminating")) throw new Error(RETIRING);
  if (live.length >= opts.maxPodInstances) {
    const busy = live.find((p) => p.state === "ready");
    const coming = live.find((p) => p.state === "provisioning");
    if (opts.reserveSlot) {
      // A full pod is shared only when no pod has a slot and none is coming
      // up: one that began provisioning since the rows above were read has
      // room for this run in a moment.
      for (const pod of live) {
        const taken = pod.state === "ready" ? await take(pod) : null;
        if (taken) return taken;
      }
      if (coming) {
        if (!(await restoreIfGone(coming)) && !(await waitForProvisioning(coming)))
          await deletePod(coming.id);
        return pickAgain();
      }
      if (busy) return (await acquireSlot(busy.id)) ?? pickAgain();
    }
    if (busy) return busy;
    if (coming) {
      const ready = (await restoreIfGone(coming)) ?? (await waitForProvisioning(coming));
      if (ready) return ready;
      await deletePod(coming.id);
      return pickPod(pool, poolKey, opts, attempt + 1);
    }
    throw new Error(`All ${opts.maxPodInstances} ${pool} pod instances for ${poolKey} unavailable`);
  }

  const taken = new Set(live.map((p) => p.instanceIndex));
  let instanceIndex = 0;
  while (taken.has(instanceIndex)) instanceIndex++;
  let created: AgentPod;
  try {
    created = await opts.create(instanceIndex);
  } catch (err: unknown) {
    if (isUniqueViolation(err) && attempt < CREATE_RACE_RETRIES) {
      logger.info({ pool, poolKey, instanceIndex }, "Concurrent pod creation detected, retrying");
      return pickPod(pool, poolKey, opts, attempt + 1);
    }
    throw err;
  }
  // The runs that waited for this pod to come up may have filled it already.
  return (await take(created)) ?? pickAgain();
}

/** Block until a provisioning pod is ready (or failed, or gone). */
async function waitForPodReady(podId: string, timeoutMs: number): Promise<AgentPod> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pod = await getPod(podId);
    if (!pod) throw new OtherPodNotReadyError(`Pod record ${podId} disappeared`);
    if (pod.state === "ready" && pod.podName) return pod;
    if (pod.state === "error") throw new OtherPodNotReadyError(`Pod failed: ${pod.errorMessage}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  const pod = await getPod(podId);
  if (pod?.state === "provisioning" && !beingCreated(pod))
    throw new Error(`Timed out waiting for pod ${pod.podName ?? podId}: it is not running`);
  throw new OtherPodNotReadyError(`Timed out waiting for pod ${podId}`);
}

// ── The row's lifecycle ─────────────────────────────────────────────────────

const RETIRING = "Repo pod is being retired. Retry once cleanup has finished.";

/** Record a pod being provisioned. */
export async function insertPod(
  values: Omit<typeof agentPods.$inferInsert, "state">,
): Promise<AgentPod> {
  const insert = (client: Pick<typeof db, "insert">) =>
    client
      .insert(agentPods)
      .values({ ...values, state: "provisioning" })
      .returning();
  const name = values.statefulSetName;
  if (!name || values.pool !== "repo") return (await insert(db))[0];
  // Serialize publishing a new ordinal with the reaper checking the tail.
  // Never hold the advisory lock while talking to Kubernetes.
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${name}))`);
    const [retiring] = await tx
      .select({ id: agentPods.id })
      .from(agentPods)
      .where(and(eq(agentPods.statefulSetName, name), eq(agentPods.state, "terminating")))
      .limit(1);
    if (retiring) throw new Error(RETIRING);
    return (await insert(tx))[0];
  });
}

/** The pod is up: record where it lives. */
export async function markPodReady(
  podId: string,
  where: { podName: string; podId: string | null },
): Promise<AgentPod> {
  const [row] = await db
    .update(agentPods)
    .set({ podName: where.podName, podId: where.podId, state: "ready", updatedAt: new Date() })
    .where(and(eq(agentPods.id, podId), ne(agentPods.state, "terminating")))
    .returning();
  if (!row) throw new Error(`Pod record ${podId} disappeared`);
  return row;
}

/** The pod is being provisioned again under its existing row. Null when the row is gone. */
export async function markPodProvisioning(podId: string): Promise<AgentPod | null> {
  const [row] = await db
    .update(agentPods)
    .set({ state: "provisioning", errorMessage: null, updatedAt: new Date() })
    .where(and(eq(agentPods.id, podId), ne(agentPods.state, "terminating")))
    .returning();
  return row ?? null;
}

/** The pod could not be provisioned. */
export async function markPodError(podId: string, err: unknown): Promise<void> {
  await db
    .update(agentPods)
    .set({ state: "error", errorMessage: errorText(err), updatedAt: new Date() })
    .where(and(eq(agentPods.id, podId), ne(agentPods.state, "terminating")));
}

export async function getPod(id: string): Promise<AgentPod | null> {
  const [row] = await db.select().from(agentPods).where(eq(agentPods.id, id));
  return row ?? null;
}

export async function listPods(pool?: PodPool, poolKey?: string): Promise<AgentPod[]> {
  return db
    .select()
    .from(agentPods)
    .where(
      and(
        pool ? eq(agentPods.pool, pool) : undefined,
        poolKey !== undefined ? eq(agentPods.poolKey, poolKey) : undefined,
      ),
    );
}

export async function deletePod(id: string): Promise<void> {
  await db.delete(agentPods).where(and(eq(agentPods.id, id), ne(agentPods.state, "terminating")));
}

// ── Slots ───────────────────────────────────────────────────────────────────

/** A run starts on the pod, whatever its load. Returns the pod. */
export async function acquireSlot(podId: string): Promise<AgentPod | null> {
  const [row] = await db
    .update(agentPods)
    .set({
      activeCount: sql`${agentPods.activeCount} + 1`,
      lastUsedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(agentPods.id, podId), eq(agentPods.state, "ready")))
    .returning();
  return row ?? null;
}

/**
 * Takes a slot on a ready pod only while it has one free — the check and the
 * increment are one statement, so of the callers racing for the last slot one
 * gets it. Null for the others (and for a pod that is gone or not ready).
 */
async function takeFreeSlot(podId: string, maxAgentsPerPod: number): Promise<AgentPod | null> {
  const [row] = await db
    .update(agentPods)
    .set({
      activeCount: sql`${agentPods.activeCount} + 1`,
      lastUsedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentPods.id, podId),
        eq(agentPods.state, "ready"),
        lt(agentPods.activeCount, maxAgentsPerPod),
      ),
    )
    .returning();
  return row ?? null;
}

/**
 * A run on the pod ended. Clamped at zero so a double release (zombie cleanup
 * plus the worker's finally) can't drive it negative. Returns the pod.
 */
export async function releaseSlot(podId: string): Promise<AgentPod | null> {
  const [row] = await db
    .update(agentPods)
    .set({
      activeCount: sql`GREATEST(${agentPods.activeCount} - 1, 0)`,
      updatedAt: new Date(),
    })
    .where(eq(agentPods.id, podId))
    .returning();
  return row ?? null;
}

/**
 * With OPTIO_PRESERVED_WORKTREE_RETENTION_MS set, a cancelled or failed
 * task's preserved worktree stops holding its pod once the task has not been
 * touched for that long (off by default: it holds it indefinitely). An
 * `AND NOT (...)` over the tasks row `t`, or nothing while off.
 */
function preservedWorktreeExpiredSql() {
  const retentionMs = preservedWorktreeRetentionMs();
  return retentionMs > 0
    ? sql`AND NOT (t.state IN ('cancelled', 'failed')
          AND t.updated_at < ${new Date(Date.now() - retentionMs).toISOString()}::timestamptz)`
    : sql``;
}

function idleCandidate(pool: PodPool, cutoff: Date) {
  const expired = preservedWorktreeExpiredSql();
  return and(
    eq(agentPods.pool, pool),
    eq(agentPods.activeCount, 0),
    or(
      and(eq(agentPods.state, "ready"), lt(agentPods.updatedAt, cutoff)),
      pool === "repo" ? eq(agentPods.state, "terminating") : undefined,
      // A released pod (releaseRepoPods) goes for good once nothing waits on it.
      pool === "repo" ? eq(agentPods.state, "released") : undefined,
    ),
    // Keep uncertain work reachable, including ephemeral Job/bare-pod files.
    // A preserved worktree holds its pod only while the task can still
    // use it: `completed` is final (a merged PR), so nothing resumes there.
    sql`NOT EXISTS (SELECT 1 FROM tasks t
          WHERE (t.last_pod_id = ${agentPods.id} OR t.pod_id = ${agentPods.id})
          AND (t.recovery_required = true
            OR (t.worktree_state = 'preserved' AND t.state <> 'completed' ${expired})))`,
    sql`NOT EXISTS (SELECT 1 FROM pr_review_runs r
          WHERE r.pod_id = ${agentPods.id}
          AND r.state IN ('running', 'provisioning'))`,
  );
}

/** Idle candidates, including unfinished repo retirements from a previous sweep. */
export async function idlePods(pool: PodPool, cutoff: Date): Promise<AgentPod[]> {
  return db.select().from(agentPods).where(idleCandidate(pool, cutoff));
}

/**
 * Claim the whole tail (or one bare pod) before touching the cluster. A
 * reservation updates the same row only while ready. Whichever locks first
 * wins, and a newly published higher ordinal invalidates a stale scale-down.
 * Commit 'terminating' first so even a crash or ambiguous cluster error
 * leaves the workload fenced, for the next sweep to finish idempotently.
 */
export async function retireIdleRepoPods(
  pods: AgentPod[],
  cutoff: Date,
  destroy: () => Promise<boolean>,
  targetReplicas = 0,
): Promise<boolean> {
  const ids = pods.map((p) => p.id);
  const name = pods[0].statefulSetName;
  const claimed = await db.transaction(async (tx) => {
    if (name) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${name}))`);
      const members = await tx.select().from(agentPods).where(eq(agentPods.statefulSetName, name));
      if (
        members.some(
          (p) =>
            !ids.includes(p.id) &&
            (p.instanceIndex >= targetReplicas || p.state === "provisioning"),
        )
      )
        return false;
    }
    const candidates = await tx
      .select({ id: agentPods.id })
      .from(agentPods)
      .where(
        and(
          inArray(agentPods.id, ids),
          idleCandidate("repo", cutoff),
          sql`NOT EXISTS (SELECT 1 FROM interactive_sessions s WHERE s.pod_id = ${agentPods.id} AND s.state = 'active')`,
        ),
      )
      .for("update", { skipLocked: true });
    if (candidates.length !== ids.length) return false;
    await tx
      .update(agentPods)
      .set({ state: "terminating", updatedAt: new Date() })
      .where(inArray(agentPods.id, ids));
    return true;
  });
  if (!claimed) return false;

  // A second sweeper must never replay a stale delete on a replacement set.
  // Lock only the claimed rows. The callback does cluster I/O only.
  return db.transaction(async (tx) => {
    const retiring = and(inArray(agentPods.id, ids), eq(agentPods.state, "terminating"));
    const rows = await tx
      .select({ id: agentPods.id })
      .from(agentPods)
      .where(retiring)
      .for("update", { skipLocked: true });
    if (rows.length !== ids.length) return false;
    if (!(await destroy())) return false;
    await tx.delete(agentPods).where(retiring);
    return true;
  });
}

const WAITING_TASK_STATES = ["pr_opened", "needs_attention"] as const;

/**
 * A repo StatefulSet pod that runs nothing and only keeps worktrees for tasks
 * that wait (WAITING_TASK_STATES): at least one such task's preserved
 * worktree is on it, and nothing else holds it — no task that is running or
 * about to (it would pick this pod), none that needs recovery, no preserved
 * worktree of another task the idle reaper would keep it for, no PR review
 * in flight and no interactive session. A pod without a waiting task is the
 * idle reaper's (idleCandidate), not this.
 *
 * `ready` ones untouched since `cutoff` are started on; with no cutoff (the
 * release switched off) none are.
 *
 * A StatefulSet whose every row is `terminating` is a release (or a whole-set
 * retirement) a previous sweep could not finish: the cluster was still
 * deleting it. It is finished whatever its tasks do by now and whatever the
 * setting, or it would stay fenced, and every pick for the repo refused, for
 * good — a waiting task resumed meanwhile is queued, which the idle reaper's
 * test and the one above both refuse. Releasing it is always safe: the rows
 * and claims stay, the next pick restores the pod, and the idle reaper takes
 * released rows nothing holds.
 */
function waitingCandidate(cutoff: Date | null) {
  const expired = preservedWorktreeExpiredSql();
  const waiting = sql.raw(WAITING_TASK_STATES.map((s) => `'${s}'`).join(", "));
  const onPod = sql`(t.last_pod_id = ${agentPods.id} OR t.pod_id = ${agentPods.id})`;
  const onlyWaiting = and(
    eq(agentPods.state, "ready"),
    eq(agentPods.activeCount, 0),
    sql`EXISTS (SELECT 1 FROM tasks t WHERE ${onPod}
          AND t.worktree_state = 'preserved' AND t.state IN (${waiting}))`,
    sql`NOT EXISTS (SELECT 1 FROM tasks t WHERE ${onPod}
          AND (t.recovery_required = true
            OR t.state IN ('pending', 'waiting_on_deps', 'queued', 'provisioning', 'running')
            OR (t.worktree_state = 'preserved'
              AND t.state NOT IN (${waiting}, 'completed') ${expired})))`,
    sql`NOT EXISTS (SELECT 1 FROM pr_review_runs r
          WHERE r.pod_id = ${agentPods.id}
          AND r.state IN ('running', 'provisioning'))`,
    sql`NOT EXISTS (SELECT 1 FROM interactive_sessions s
          WHERE s.pod_id = ${agentPods.id} AND s.state = 'active')`,
  );
  const wholeSetFenced = and(
    eq(agentPods.state, "terminating"),
    sql`NOT EXISTS (SELECT 1 FROM agent_pods o
          WHERE o.statefulset_name = ${agentPods.statefulSetName}
          AND o.state <> 'terminating')`,
  );
  return and(
    eq(agentPods.pool, "repo"),
    eq(agentPods.managedBy, "statefulset"),
    or(cutoff ? and(lt(agentPods.updatedAt, cutoff), onlyWaiting) : undefined, wholeSetFenced),
  );
}

/**
 * Repo pods whose tasks only wait (waitingCandidate), to be released with
 * `releaseRepoPods`; with no cutoff only the releases a previous sweep left
 * half done.
 */
export async function waitingPods(cutoff: Date | null): Promise<AgentPod[]> {
  return db.select().from(agentPods).where(waitingCandidate(cutoff));
}

/**
 * Release a StatefulSet's pods while their tasks wait: `destroy`
 * deletes the StatefulSet, and the rows stay, as `released`, so the next pick
 * makes the pod again under the same row and the tasks' worktrees and agent
 * sessions are found on the same volume claims. Only the whole StatefulSet:
 * every row it has must be a candidate.
 *
 * Claimed like `retireIdleRepoPods`: under the StatefulSet's advisory lock the
 * rows are checked and marked `terminating` first, so a run picking the pod
 * meanwhile is refused (it retries) instead of starting on a pod being
 * deleted, and a crash or a cluster error leaves them fenced for the next
 * sweep to finish.
 */
export async function releaseRepoPods(
  pods: AgentPod[],
  cutoff: Date | null,
  destroy: () => Promise<boolean>,
): Promise<boolean> {
  const ids = pods.map((p) => p.id);
  const name = pods[0]?.statefulSetName;
  if (!name) return false;
  const claimed = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${name}))`);
    const members = await tx
      .select({ id: agentPods.id })
      .from(agentPods)
      .where(eq(agentPods.statefulSetName, name));
    if (members.some((p) => !ids.includes(p.id))) return false;
    const candidates = await tx
      .select({ id: agentPods.id })
      .from(agentPods)
      .where(and(inArray(agentPods.id, ids), waitingCandidate(cutoff)))
      .for("update", { skipLocked: true });
    if (candidates.length !== ids.length) return false;
    await tx
      .update(agentPods)
      .set({ state: "terminating", updatedAt: new Date() })
      .where(and(inArray(agentPods.id, ids), eq(agentPods.state, "ready")));
    return true;
  });
  if (!claimed) return false;

  return db.transaction(async (tx) => {
    const fenced = and(inArray(agentPods.id, ids), eq(agentPods.state, "terminating"));
    const rows = await tx
      .select({ id: agentPods.id })
      .from(agentPods)
      .where(fenced)
      .for("update", { skipLocked: true });
    if (rows.length !== ids.length) return false;
    if (!(await destroy())) return false;
    await tx
      .update(agentPods)
      .set({ state: "released", activeCount: 0, updatedAt: new Date() })
      .where(fenced);
    return true;
  });
}

/**
 * Repair `activeCount` drift (a worker that died between starting a run and
 * releasing its slot) from the runs actually holding each pod. `actual`
 * counts live runs per pod id; pods it doesn't name hold none. Returns how
 * many pods were corrected.
 */
export async function reconcileActiveCounts(
  pool: PodPool,
  actual: Map<string, number>,
): Promise<number> {
  const pods = await db
    .select({ id: agentPods.id, activeCount: agentPods.activeCount })
    .from(agentPods)
    .where(eq(agentPods.pool, pool));
  let corrected = 0;
  for (const pod of pods) {
    const now = actual.get(pod.id) ?? 0;
    if (pod.activeCount === now) continue;
    const [updated] = await db
      .update(agentPods)
      .set({ activeCount: now, updatedAt: new Date() })
      .where(
        and(
          eq(agentPods.id, pod.id),
          eq(agentPods.activeCount, pod.activeCount),
          ne(agentPods.state, "terminating"),
        ),
      )
      .returning({ id: agentPods.id });
    if (!updated) continue;
    logger.info({ podId: pod.id, pool, was: pod.activeCount, now }, "Reconciled pod activeCount");
    corrected++;
  }
  return corrected;
}
