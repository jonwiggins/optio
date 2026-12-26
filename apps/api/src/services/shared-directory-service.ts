import { isolatedPodResource } from "./pod-isolation.js";
import { eq, and, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { repoSharedDirectories, repos, agentPods, tasks } from "../db/schema.js";
import { listPods } from "./agent-pod-pool.js";
import { logger } from "../logger.js";
import { MAX_CACHE_SIZE_PER_DIR_GI, MAX_CACHE_SIZE_TOTAL_GI, parseIntEnv } from "@optio/shared";

export type SharedDirectory = typeof repoSharedDirectories.$inferSelect;

export interface CreateSharedDirectoryInput {
  repoId: string;
  workspaceId?: string | null;
  name: string;
  description?: string;
  mountLocation: "workspace" | "home";
  mountSubPath: string;
  sizeGi: number;
  scope?: string;
  createdBy?: string;
}

export interface UpdateSharedDirectoryInput {
  description?: string | null;
  sizeGi?: number;
}

const NAME_REGEX = /^[a-z0-9](-?[a-z0-9])*$/;
const SUBPATH_REGEX = /^[a-zA-Z0-9._/-]+$/;

/**
 * Validate shared directory input. Returns error message or null.
 */
export function validateSharedDirectoryInput(input: {
  name: string;
  mountLocation: string;
  mountSubPath: string;
  sizeGi: number;
  scope?: string;
}): string | null {
  const maxSizePerDir = parseInt(
    process.env.OPTIO_CACHE_MAX_SIZE_PER_DIR_GI ?? String(MAX_CACHE_SIZE_PER_DIR_GI),
    10,
  );

  if (!NAME_REGEX.test(input.name) || input.name.length > 40) {
    return "Invalid name: must be 1-40 lowercase alphanumeric characters with optional hyphens";
  }

  if (input.mountLocation !== "workspace" && input.mountLocation !== "home") {
    return "Invalid mount location: must be 'workspace' or 'home'";
  }

  if (input.mountSubPath.startsWith("/")) {
    return "mountSubPath must not start with /";
  }

  if (input.mountSubPath.includes("..")) {
    return "mountSubPath must not contain path traversal (..)";
  }

  if (!SUBPATH_REGEX.test(input.mountSubPath) || input.mountSubPath.length > 200) {
    return "mountSubPath must be 1-200 characters, alphanumeric with . _ / - only";
  }

  if (input.sizeGi < 1) {
    return "sizeGi must be at least 1";
  }

  if (input.sizeGi > maxSizePerDir) {
    return `sizeGi must be at most ${maxSizePerDir}`;
  }

  if (input.scope && input.scope !== "per-pod") {
    return "Only 'per-pod' scope is supported in v1";
  }

  return null;
}

/**
 * Generate the full mount path from location and subpath.
 */
export function getMountPath(mountLocation: string, mountSubPath: string): string {
  if (mountLocation === "home") {
    return `/home/agent/${mountSubPath}`;
  }
  return `/workspace/${mountSubPath}`;
}

/**
 * Generate a PVC name for cache storage.
 */
function generateCachePvcName(
  repoUrl: string,
  instanceIndex: number,
  isolationKey?: string,
): string {
  if (isolationKey)
    return `${isolatedPodResource("optio-cache", repoUrl, isolationKey)}-${instanceIndex}`;
  const slug = repoUrl.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 40);
  const suffix = instanceIndex > 0 ? `-${instanceIndex}` : "";
  return `optio-cache-${slug}${suffix}`;
}

/**
 * List all shared directories for a repo.
 */
export async function listSharedDirectories(repoId: string): Promise<SharedDirectory[]> {
  return db.select().from(repoSharedDirectories).where(eq(repoSharedDirectories.repoId, repoId));
}

/**
 * Get a single shared directory by ID.
 */
export async function getSharedDirectory(id: string): Promise<SharedDirectory | null> {
  const [row] = await db
    .select()
    .from(repoSharedDirectories)
    .where(eq(repoSharedDirectories.id, id));
  return row ?? null;
}

/**
 * Create a shared directory entry.
 */
export async function createSharedDirectory(
  input: CreateSharedDirectoryInput,
): Promise<SharedDirectory> {
  const maxSizeTotal = parseInt(
    process.env.OPTIO_CACHE_MAX_SIZE_TOTAL_GI ?? String(MAX_CACHE_SIZE_TOTAL_GI),
    10,
  );

  // Check total size cap across all dirs for this repo
  const existing = await db
    .select()
    .from(repoSharedDirectories)
    .where(eq(repoSharedDirectories.repoId, input.repoId));

  const currentTotalSize = existing.reduce((sum, d) => sum + d.sizeGi, 0);
  if (currentTotalSize + input.sizeGi > maxSizeTotal) {
    throw new Error(
      `Adding ${input.sizeGi}Gi would exceed total cache size limit of ${maxSizeTotal}Gi ` +
        `(current: ${currentTotalSize}Gi)`,
    );
  }

  const [row] = await db
    .insert(repoSharedDirectories)
    .values({
      repoId: input.repoId,
      workspaceId: input.workspaceId ?? undefined,
      name: input.name,
      description: input.description ?? undefined,
      mountLocation: input.mountLocation,
      mountSubPath: input.mountSubPath,
      sizeGi: input.sizeGi,
      scope: input.scope ?? "per-pod",
      createdBy: input.createdBy ?? undefined,
    })
    .returning();
  return row;
}

/**
 * Update a shared directory.
 */
export async function updateSharedDirectory(
  id: string,
  input: UpdateSharedDirectoryInput,
): Promise<SharedDirectory | null> {
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (input.description !== undefined) updates.description = input.description;
  if (input.sizeGi !== undefined) updates.sizeGi = input.sizeGi;

  const [row] = await db
    .update(repoSharedDirectories)
    .set(updates)
    .where(eq(repoSharedDirectories.id, id))
    .returning();
  return row ?? null;
}

/**
 * Delete a shared directory entry.
 */
export async function deleteSharedDirectory(id: string): Promise<void> {
  await db.delete(repoSharedDirectories).where(eq(repoSharedDirectories.id, id));
}

/**
 * Get shared directories for a repo by repo URL (used during pod creation).
 */
export async function getSharedDirectoriesForRepo(
  repoUrl: string,
  workspaceId?: string | null,
): Promise<SharedDirectory[]> {
  // Look up the repo to get the repoId
  const conditions = [eq(repos.repoUrl, repoUrl)];
  if (workspaceId) {
    conditions.push(eq(repos.workspaceId, workspaceId));
  }
  const [repo] = await db
    .select({ id: repos.id })
    .from(repos)
    .where(and(...conditions));

  if (!repo) return [];

  return db.select().from(repoSharedDirectories).where(eq(repoSharedDirectories.repoId, repo.id));
}

/**
 * Ensure a cache PVC exists for a given repo pod instance.
 * Creates the PVC if it doesn't exist. Returns the PVC name and volume mounts.
 */
export async function ensureCachePvcForPod(
  repoUrl: string,
  instanceIndex: number,
  sharedDirs: SharedDirectory[],
  isolationKey?: string,
): Promise<{
  pvcName: string;
  volumeMounts: Array<{ mountPath: string; subPath: string }>;
} | null> {
  if (sharedDirs.length === 0) return null;

  const pvcName = generateCachePvcName(repoUrl, instanceIndex, isolationKey);
  const totalSizeGi = sharedDirs.reduce((sum, d) => sum + d.sizeGi, 0);
  const storageClass = process.env.OPTIO_CACHE_STORAGE_CLASS || undefined;

  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const namespace = process.env.OPTIO_NAMESPACE ?? "optio";

    // Check if PVC already exists
    try {
      await execFileAsync("kubectl", ["get", "pvc", pvcName, "-n", namespace]);
    } catch {
      // PVC doesn't exist, create it
      const storageClassLine = storageClass ? `\n  storageClassName: ${storageClass}` : "";
      // The isolation and repo labels are what the stale-claim sweep
      // (`cleanupStaleRepoClaims`) attributes a claim with. A legacy claim
      // (created without them) stays out of its reach.
      const isolationLabelLine = isolationKey
        ? `\n    optio.isolation: ${isolationKey}\n    optio.repo-url: ${repoUrl.replace(/[^a-zA-Z0-9-_.]/g, "_").slice(0, 63)}`
        : "";
      const pvcManifest = `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ${pvcName}
  namespace: ${namespace}
  labels:
    managed-by: optio
    optio.type: cache-pvc${isolationLabelLine}
spec:
  accessModes: [ReadWriteOnce]${storageClassLine}
  resources:
    requests:
      storage: ${totalSizeGi}Gi`;

      await execFileAsync("bash", [
        "-c",
        `echo '${pvcManifest}' | kubectl apply -f - -n ${namespace}`,
      ]);
      logger.info({ pvcName, totalSizeGi }, "Created cache PVC for repo pod");
    }
  } catch (err) {
    logger.warn({ err, pvcName }, "Failed to create cache PVC");
    return null;
  }

  // Build volume mounts — one per shared directory using subPath
  const volumeMounts = sharedDirs.map((dir) => ({
    mountPath: getMountPath(dir.mountLocation, dir.mountSubPath),
    subPath: dir.name,
  }));

  return { pvcName, volumeMounts };
}

/**
 * Clear the contents of a shared directory across all ready pods for a repo.
 */
export async function clearSharedDirectory(dir: SharedDirectory, repoUrl: string): Promise<void> {
  const pods = (await listPods("repo", repoUrl)).filter(
    (p) => p.state === "ready" && (p.workspaceId ?? null) === (dir.workspaceId ?? null),
  );

  const mountPath = getMountPath(dir.mountLocation, dir.mountSubPath);

  for (const pod of pods) {
    if (!pod.podName) continue;
    try {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const execFileAsync = promisify(execFile);
      const namespace = process.env.OPTIO_NAMESPACE ?? "optio";

      await execFileAsync("kubectl", [
        "exec",
        pod.podName,
        "-n",
        namespace,
        "--",
        "sh",
        "-c",
        `rm -rf ${mountPath}/* ${mountPath}/.[!.]* ${mountPath}/..?* 2>/dev/null || true`,
      ]);
      logger.info(
        { podName: pod.podName, mountPath, dirName: dir.name },
        "Cleared shared directory",
      );
    } catch (err) {
      logger.warn(
        { err, podName: pod.podName, dirName: dir.name },
        "Failed to clear shared directory in pod",
      );
    }
  }

  // Update lastClearedAt
  await db
    .update(repoSharedDirectories)
    .set({ lastClearedAt: new Date(), updatedAt: new Date() })
    .where(eq(repoSharedDirectories.id, dir.id));
}

/**
 * Get disk usage for a shared directory in a ready pod.
 */
export async function getSharedDirectoryUsage(
  dir: SharedDirectory,
  repoUrl: string,
): Promise<string | null> {
  const pod = (await listPods("repo", repoUrl)).find(
    (p) => p.state === "ready" && (p.workspaceId ?? null) === (dir.workspaceId ?? null),
  );

  if (!pod?.podName) return null;

  const mountPath = getMountPath(dir.mountLocation, dir.mountSubPath);

  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const namespace = process.env.OPTIO_NAMESPACE ?? "optio";

    const { stdout } = await execFileAsync("kubectl", [
      "exec",
      pod.podName,
      "-n",
      namespace,
      "--",
      "du",
      "-sh",
      mountPath,
    ]);

    return stdout.split("\t")[0]?.trim() ?? null;
  } catch {
    return null;
  }
}

/**
 * Clean up all cache PVCs for a repo URL.
 */
export async function cleanupCachePvcsForRepo(repoUrl: string): Promise<void> {
  const slug = repoUrl.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 40);
  const pvcPrefix = `optio-cache-${slug}`;
  const namespace = process.env.OPTIO_NAMESPACE ?? "optio";

  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    // List PVCs matching the prefix
    const { stdout } = await execFileAsync("kubectl", [
      "get",
      "pvc",
      "-n",
      namespace,
      "-o",
      "jsonpath={.items[*].metadata.name}",
      "-l",
      "optio.type=cache-pvc",
    ]);

    const pvcNames = stdout
      .trim()
      .split(/\s+/)
      .filter((n: string) => n.startsWith(pvcPrefix));

    for (const name of pvcNames) {
      try {
        await execFileAsync("kubectl", [
          "delete",
          "pvc",
          name,
          "-n",
          namespace,
          "--ignore-not-found",
        ]);
        logger.info({ pvcName: name }, "Deleted cache PVC");
      } catch (err) {
        logger.warn({ err, pvcName: name }, "Failed to delete cache PVC");
      }
    }
  } catch (err) {
    logger.warn({ err, repoUrl }, "Failed to cleanup cache PVCs");
  }
}

/**
 * Clean up home PVCs for a repo URL (fixes pre-existing leak).
 */
export async function cleanupHomePvcsForRepo(repoUrl: string): Promise<void> {
  const slug = repoUrl.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 40);
  const pvcPrefix = `optio-home-${slug}`;
  const namespace = process.env.OPTIO_NAMESPACE ?? "optio";

  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    // List PVCs matching the prefix
    const { stdout } = await execFileAsync("kubectl", [
      "get",
      "pvc",
      "-n",
      namespace,
      "-o",
      "jsonpath={.items[*].metadata.name}",
      "-l",
      "optio.type=home-pvc",
    ]);

    const pvcNames = stdout
      .trim()
      .split(/\s+/)
      .filter((n: string) => n.startsWith(pvcPrefix));

    for (const name of pvcNames) {
      try {
        await execFileAsync("kubectl", [
          "delete",
          "pvc",
          name,
          "-n",
          namespace,
          "--ignore-not-found",
        ]);
        logger.info({ pvcName: name }, "Deleted home PVC");
      } catch (err) {
        logger.warn({ err, pvcName: name }, "Failed to delete home PVC");
      }
    }
  } catch (err) {
    logger.warn({ err, repoUrl }, "Failed to cleanup home PVCs");
  }
}

/**
 * How long a claim whose isolation key has had no pod is kept before the
 * sweep deletes it (#1055). A key stops matching when its credentials rotate,
 * a Work's settings or secrets change, or the pod was cleaned up and nothing
 * came back: the claim can never be found by name again, and on a cluster
 * with a PVC quota its storage is what stops the next repo pod from starting.
 * The default is a few days, so a short-lived key (a token rotated twice in
 * an hour) does not have its claim deleted under a run that is about to
 * reuse it.
 */
const REPO_CLAIM_RETENTION_MS = parseIntEnv(
  "OPTIO_REPO_CLAIM_RETENTION_MS",
  72 * 60 * 60 * 1000,
);

/** Same rule the pod labels use: a DNS-safe label value of the repo URL. */
function repoClaimLabel(repoUrl: string): string {
  return repoUrl.replace(/[^a-zA-Z0-9-_.]/g, "_").slice(0, 63);
}

/**
 * The StatefulSet name inside a claim name made from a volumeClaimTemplate:
 * `<template>-<stsName>-<ordinal>`, with stsName `optio-repo-<digest>` and a
 * 24-hex-digit digest (isolatedPodResource). Bare-pod home and cache claims
 * (`optio-home-…` / `optio-cache-…`) do not match, and their staleness is
 * decided by the isolation label alone.
 */
const REPO_STS_CLAIM_NAME = /^(?:home|workspace|agent-data)-(optio-repo-[0-9a-f]{24})-\d+$/;

/**
 * Delete repo pod volume claims whose isolation key has had no pod for
 * `OPTIO_CLAIM_RETENTION_MS` (#1055). The idle pod cleanup deletes a repo
 * pod's rows on purpose and keeps its claims "so the next run finds them by
 * name" — but a key that changed (rotated token, edited Work) never comes
 * back under the same name, so its claims are storage nothing will ever use.
 *
 * A claim is only deleted when ALL of these hold:
 * - it carries the `optio.isolation` and `optio.repo-url` labels (claims made
 *   before they existed cannot be attributed to a key, and are left alone);
 * - its creation is older than the retention window;
 * - no `agent_pods` row holds the claim's isolation key (any state — a row is
 *   the proof the key can still be selected again), and, for claims made from
 *   a StatefulSet's template, no row holds the claim's StatefulSet name (the
 *   set's controller would remake the claim under a live set);
 * - the repo has no task with a preserved worktree. The checkout of a
 *   preserved task lives on one of the repo's claims, and its pod's row may
 *   already be gone — which claim it was cannot be proven, so none of the
 *   repo's claims is deleted while it is preserved.
 *
 * Never throws: the sweep is a backstop, and a failing cluster query must not
 * take the cleanup worker down. Returns the number of claims deleted.
 */
export async function cleanupStaleRepoClaims(now = new Date()): Promise<number> {
  if (process.env.OPTIO_RUNTIME !== "kubernetes") return 0;
  const namespace = process.env.OPTIO_NAMESPACE ?? "optio";

  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    const { stdout } = await execFileAsync("kubectl", [
      "get",
      "pvc",
      "-n",
      namespace,
      "-o",
      "json",
      "-l",
      "managed-by=optio",
    ]);
    const items = ((JSON.parse(stdout) as { items?: unknown }).items ?? []) as Array<{
      metadata: { name: string; creationTimestamp?: string; labels?: Record<string, string> };
    }>;

    const cutoff = now.getTime() - REPO_CLAIM_RETENTION_MS;
    const candidates = items.filter((item) => {
      const labels = item.metadata.labels ?? {};
      const created = item.metadata.creationTimestamp
        ? Date.parse(item.metadata.creationTimestamp)
        : Number.NaN;
      return (
        labels["optio.isolation"] != null &&
        labels["optio.repo-url"] != null &&
        Number.isFinite(created) &&
        created <= cutoff
      );
    });
    if (candidates.length === 0) return 0;

    const keys = [...new Set(candidates.map((c) => c.metadata.labels!["optio.isolation"]))];
    const podsByKey = await db
      .select({ key: agentPods.isolationKey })
      .from(agentPods)
      .where(inArray(agentPods.isolationKey, keys));
    const liveKeys = new Set(podsByKey.map((row) => row.key));

    const stsNames = [
      ...new Set(
        candidates
          .map((c) => c.metadata.name.match(REPO_STS_CLAIM_NAME)?.[1])
          .filter((n): n is string => n != null),
      ),
    ];
    const podsBySts =
      stsNames.length === 0
        ? []
        : await db
            .select({ sts: agentPods.statefulSetName })
            .from(agentPods)
            .where(inArray(agentPods.statefulSetName, stsNames));
    const liveSts = new Set(podsBySts.map((row) => row.sts));

    const preserved = await db
      .select({ url: tasks.repoUrl })
      .from(tasks)
      .where(eq(tasks.worktreeState, "preserved"));
    const preservedRepos = new Set(
      preserved.map((row) => (row.url ? repoClaimLabel(row.url) : "")),
    );

    const stale = candidates.filter((c) => {
      const labels = c.metadata.labels!;
      if (liveKeys.has(labels["optio.isolation"])) return false;
      const sts = c.metadata.name.match(REPO_STS_CLAIM_NAME)?.[1];
      if (sts && liveSts.has(sts)) return false;
      if (preservedRepos.has(labels["optio.repo-url"])) return false;
      return true;
    });
    if (stale.length === 0) return 0;

    await execFileAsync("kubectl", [
      "delete",
      "pvc",
      ...stale.map((c) => c.metadata.name),
      "-n",
      namespace,
      "--ignore-not-found",
    ]);
    logger.info(
      {
        claims: stale.map((c) => c.metadata.name),
        retentionMs: REPO_CLAIM_RETENTION_MS,
      },
      "Deleted stale repo pod volume claims",
    );
    return stale.length;
  } catch (err) {
    logger.warn({ err }, "Failed to clean up stale repo pod volume claims");
    return 0;
  }
}
