import { commitTrailerHookSetup } from "./commit-trailers.js";
import { agentNodePlacement } from "./agent-node-placement.js";
import { dindPodEnv, dindRepoPodFields } from "./dind-pod.js";
import { withAgentOfflineEnv } from "./agent-offline-env.js";
import { randomUUID } from "node:crypto";
import { eq, and, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods, tasks, interactiveSessions, prReviewRuns, workspaces } from "../db/schema.js";
import * as podPool from "./agent-pod-pool.js";
import {
  podRunId,
  runPodIsolationKey,
  isolatedPodResource,
  type PodIsolation,
  type PodScope,
} from "./pod-isolation.js";
import { getRuntime } from "./container-service.js";
import type { ContainerHandle, ContainerSpec, RepoImageConfig } from "@optio/shared";
import type { RunStartResult } from "@optio/container-runtime";
import {
  DEFAULT_AGENT_IMAGE,
  PRESET_IMAGES,
  generateRepoPodName,
  normalizeRepoUrl,
  shellQuote,
} from "@optio/shared";
import {
  K8sWorkloadManager,
  getWorkloadManager,
  isStatefulSetEnabled,
} from "./k8s-workload-service.js";
import { logger } from "../logger.js";
import {
  generateEnvoyConfig,
  buildEnvoySidecarContainer,
  buildSecretInitContainer,
  buildEnvoyVolumes,
  getAgentProxyEnv,
  getAgentCaVolumeMount,
  PROXIED_SECRET_ENV_VARS,
  type SecretProxySecrets,
} from "./envoy-sidecar.js";
import { assessStall, parseIntEnv, type StallLimits } from "@optio/shared";
import { withSpan } from "../telemetry/spans.js";
import {
  buildEnvExports,
  RUN_WORK_SETUP_COMMANDS,
  superviseAgent,
  WRITE_SETUP_FILES,
  gitBotEnv,
  gitBotIdentity,
} from "../utils/pod-env.js";
import { runHome } from "../utils/harness-config.js";
import {
  taskWorktreeSetupLines,
  worktreeInstallLines,
  type trustedWorktreeSetup,
} from "./task-worktree-setup.js";
import { restrictedAgentNetworkPolicy } from "../utils/agent-network-policy.js";
import { agentEgressAllowlistOn } from "../utils/agent-policy-env.js";
import { resolveSecretsForSetup, workspaceRestrictsPodSecrets } from "./secret-service.js";

/** The run env a repo pod starts with: git sign-in and the repo's setup. */
const POD_ENV_KEYS = [
  "OPTIO_GIT_CREDENTIAL_URL",
  "OPTIO_CREDENTIAL_SECRET",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "GITLAB_HOST",
  "GITLAB_HOSTS",
  "OPTIO_EXTRA_PACKAGES",
  "OPTIO_SETUP_COMMANDS",
] as const;

/**
 * The env a repo pod starts with (repo-init.sh), from a run's env: git
 * sign-in, the repo's packages and setup commands, the GitHub App's bot
 * identity, and the secrets setup may use (repo-scoped over global; the
 * organization's only when the workspace doesn't restrict pods to the
 * secrets work picks). Never the run's own secrets — the pod is shared
 * across runs and users; those travel only in each run's exec env.
 */
export async function repoPodEnv(
  runEnv: Record<string, string>,
  repoUrl: string,
  workspaceId: string | null,
): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const key of POD_ENV_KEYS) if (runEnv[key]) env[key] = runEnv[key];
  if (process.env.GITHUB_APP_BOT_NAME) env.GITHUB_APP_BOT_NAME = process.env.GITHUB_APP_BOT_NAME;
  if (process.env.GITHUB_APP_BOT_EMAIL) env.GITHUB_APP_BOT_EMAIL = process.env.GITHUB_APP_BOT_EMAIL;
  Object.assign(env, gitBotEnv());
  // A GitLab repo commits as the bot user of the organization's token (a
  // project or group access token), unless the deployment named its own
  // bot (GIT_BOT_*).
  if (!process.env.GIT_BOT_NAME && !process.env.GIT_BOT_EMAIL) {
    const { gitLabCommitIdentity } = await import("./gitlab-commit-identity.js");
    const identity = await gitLabCommitIdentity(repoUrl, workspaceId).catch(() => null);
    if (identity) {
      env.GIT_BOT_NAME = identity.name;
      env.GIT_BOT_EMAIL = identity.email;
    }
  }
  const setupSecrets = await resolveSecretsForSetup(repoUrl, workspaceId, {
    orgSecrets: !(await workspaceRestrictsPodSecrets(workspaceId)),
  });
  const podEnv = { ...env, ...setupSecrets };
  const { restrictGitCredentialsToRepo } = await import("./git-access-env.js");
  await restrictGitCredentialsToRepo(podEnv, repoUrl);
  return podEnv;
}

const IDLE_TIMEOUT_MS = parseIntEnv("OPTIO_REPO_POD_IDLE_MS", 600000); // 10 min default
const REPO_INIT_TIMEOUT_MS = parseIntEnv("OPTIO_REPO_INIT_TIMEOUT_MS", 120000); // 2 min default
if (Number.isNaN(REPO_INIT_TIMEOUT_MS) || REPO_INIT_TIMEOUT_MS <= 0) {
  throw new Error("OPTIO_REPO_INIT_TIMEOUT_MS must be a positive integer");
}

function getServiceAccountName(): string | undefined {
  return process.env.OPTIO_AGENT_SERVICE_ACCOUNT_NAME;
}

/** A repo's pod: an `agent_pods` row with pool "repo", keyed by the normalized repo URL. */
export type RepoPod = podPool.AgentPod;

/**
 * A repo pod in the shape the cluster API has always served it (the web's
 * cluster pages and the apps' Insights decode these field names).
 */
function repoPodView(pod: RepoPod) {
  return {
    id: pod.id,
    repoUrl: pod.poolKey,
    workspaceId: pod.workspaceId,
    repoBranch: pod.repoBranch ?? "main",
    instanceIndex: pod.instanceIndex,
    podName: pod.podName,
    podId: pod.podId,
    state: pod.state,
    activeTaskCount: pod.activeCount,
    lastTaskAt: pod.lastUsedAt,
    errorMessage: pod.errorMessage,
    cachePvcName: pod.cachePvcName,
    cachePvcState: pod.cachePvcState,
    statefulSetName: pod.statefulSetName,
    managedBy: pod.managedBy,
    createdAt: pod.createdAt,
    updatedAt: pod.updatedAt,
  };
}

/** One repo pod by id in its cluster-API shape; null for a miss or another pool's pod. */
export async function getRepoPodView(id: string) {
  const pod = await podPool.getPod(id);
  return pod?.pool === "repo" ? repoPodView(pod) : null;
}

/** Repo pods, optionally only those recorded under a workspace. */
export async function listRepoPodViews(workspaceId?: string | null) {
  const pods = await podPool.listPods("repo");
  return pods.filter((p) => !workspaceId || p.workspaceId === workspaceId).map(repoPodView);
}

/**
 * Select (or create) a repo pod for the given repo URL — agent-pod-pool's
 * pickPod over the repo's pods (retry affinity, least-loaded, scale out to
 * `maxPodInstances`), creating a bare pod or a StatefulSet replica.
 */
export async function getOrCreateRepoPod(
  rawRepoUrl: string,
  repoBranch: string,
  env: Record<string, string>,
  imageConfig?: RepoImageConfig,
  opts?: {
    preferredPodId?: string;
    requirePreferredPod?: boolean;
    maxAgentsPerPod?: number;
    maxPodInstances?: number;
    networkPolicy?: string;
    cpuRequest?: string | null;
    cpuLimit?: string | null;
    memoryRequest?: string | null;
    memoryLimit?: string | null;
    dockerInDocker?: boolean;
    secretProxy?: boolean;
    workspaceId?: string | null;
    ownerUserId?: string | null;
    isolationPurpose?: string;
    credentialProfile?: unknown;
    /**
     * Hold a slot on the pod from the pick on (agent-pod-pool's `reserveSlot`):
     * the caller starts its run with `slotReserved` and gives the slot back.
     */
    reserveSlot?: boolean;
    /** Tasks and reviews only. Interactive sessions have their own boundary. */
    run?: { id: string; podScope?: PodScope | null };
  },
): Promise<RepoPod> {
  // The legacy CONNECT sidecar does not terminate client TLS or keep per-run
  // credentials out of the agent's exec environment. Do not claim isolation,
  // including when an existing pod would otherwise be reused.
  if (opts?.secretProxy) {
    throw new Error(
      "Secret proxy is unavailable: the legacy sidecar does not isolate agent credentials. " +
        "Disable secretProxy only if the agent is trusted with its configured credentials.",
    );
  }
  return withSpan("k8s.pod.get_or_create", { "k8s.repo_url": rawRepoUrl }, async () => {
    const repoUrl = normalizeRepoUrl(rawRepoUrl);
    const isolation: PodIsolation = { ...opts };
    if (opts?.run) {
      const prior = opts.preferredPodId ? await podPool.getPod(opts.preferredPodId) : null;
      isolation.runId = podRunId(
        opts.run.podScope,
        opts.run.id,
        isolation,
        prior?.pool === "repo" && prior.poolKey === repoUrl ? prior.isolationKey : null,
      );
    }
    const statefulSets = isStatefulSetEnabled();
    const createFn = statefulSets ? createRepoPodViaStatefulSet : createRepoPod;
    const createArgs = (instanceIndex: number) =>
      [
        repoUrl,
        repoBranch,
        env,
        imageConfig,
        instanceIndex,
        opts?.networkPolicy,
        {
          cpuRequest: opts?.cpuRequest ?? undefined,
          cpuLimit: opts?.cpuLimit ?? undefined,
          memoryRequest: opts?.memoryRequest ?? undefined,
          memoryLimit: opts?.memoryLimit ?? undefined,
        },
        opts?.dockerInDocker,
        opts?.secretProxy,
        opts?.workspaceId,
        isolation,
      ] as const;
    return podPool.pickPod("repo", repoUrl, {
      isolationKey: runPodIsolationKey(isolation),
      preferredPodId: opts?.preferredPodId,
      requirePreferredPod: opts?.requirePreferredPod,
      maxAgentsPerPod: opts?.maxAgentsPerPod ?? 2,
      maxPodInstances: opts?.maxPodInstances ?? 1,
      reserveSlot: opts?.reserveSlot,
      create: (instanceIndex) => createFn(...createArgs(instanceIndex)),
      // A StatefulSet deleted behind Optio's back is made again under the
      // pod's row: only on the cluster's 404 for it, never on a slow or
      // failing pod (agent-pod-pool's `restore`).
      restore: statefulSets
        ? {
            // Only a row named the way the create path names it, so the
            // StatefulSet asked about is the one that would be made.
            workloadGone: async (pod) =>
              pod.statefulSetName ===
                isolatedPodResource("optio-repo", repoUrl, pod.isolationKey ?? "") &&
              (await getWorkloadManager().statefulSetGone(pod.statefulSetName)),
            recreate: (pod) => createRepoPodViaStatefulSet(...createArgs(pod.instanceIndex), pod),
          }
        : undefined,
    });
  });
}

export function resolveImage(imageConfig?: RepoImageConfig): string {
  if (imageConfig?.customImage) return imageConfig.customImage;
  if (imageConfig?.preset && imageConfig.preset in PRESET_IMAGES) {
    const prefix = process.env.OPTIO_AGENT_IMAGE_PREFIX;
    if (prefix) {
      const tag = process.env.OPTIO_AGENT_IMAGE_TAG ?? "latest";
      return `${prefix}${imageConfig.preset}:${tag}`;
    }
    return PRESET_IMAGES[imageConfig.preset].tag;
  }
  return process.env.OPTIO_AGENT_IMAGE ?? DEFAULT_AGENT_IMAGE;
}

async function createRepoPod(
  repoUrl: string,
  repoBranch: string,
  env: Record<string, string>,
  imageConfig?: RepoImageConfig,
  instanceIndex = 0,
  networkPolicy?: string,
  resources?: {
    cpuRequest?: string;
    cpuLimit?: string;
    memoryRequest?: string;
    memoryLimit?: string;
  },
  dockerInDocker?: boolean,
  secretProxy?: boolean,
  workspaceId?: string | null,
  isolation: PodIsolation = {},
): Promise<RepoPod> {
  // Admission check: Docker-in-Docker requires explicit workspace admin opt-in
  if (dockerInDocker) {
    if (!workspaceId) {
      throw new Error("Docker-in-Docker requires a workspace with allowDockerInDocker enabled");
    }
    const [ws] = await db
      .select({ allowDockerInDocker: workspaces.allowDockerInDocker })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (!ws?.allowDockerInDocker) {
      throw new Error(
        "Docker-in-Docker requires workspace admin opt-in. " +
          "Enable allowDockerInDocker in workspace settings.",
      );
    }
  }

  const isolationKey = runPodIsolationKey({ ...isolation, workspaceId });
  const record = await podPool.insertPod({
    isolationKey,
    workspaceId,
    pool: "repo",
    poolKey: repoUrl,
    repoBranch,
    instanceIndex,
  });

  const rt = getRuntime();
  const image = resolveImage(imageConfig);

  const pvcSuffix = instanceIndex > 0 ? `-${instanceIndex}` : "";
  const pvcName = `${isolatedPodResource("optio-home", repoUrl, isolationKey)}${pvcSuffix}`;
  let pvcReady = false;
  const namespace = process.env.OPTIO_NAMESPACE ?? "optio";
  // PVCs only exist for the kubernetes runtime. In docker/fake mode the
  // kubectl shell-out would target whatever cluster the local kubeconfig
  // points at — creating real PVCs from dev/test runs.
  // A run's own pod keeps nothing: its home is the pod's ephemeral storage.
  if (process.env.OPTIO_RUNTIME === "kubernetes" && !isolation.runId) {
    try {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const execFileAsync = promisify(execFile);

      // Check if PVC already exists
      try {
        await execFileAsync("kubectl", ["get", "pvc", pvcName, "-n", namespace]);
        pvcReady = true;
      } catch {
        // PVC doesn't exist, create it
        const pvcManifest = `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ${pvcName}
  namespace: ${namespace}
  labels:
    managed-by: optio
    optio.type: home-pvc
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 5Gi`;
        // Use bash -c with heredoc since execFile doesn't support stdin input
        await execFileAsync("bash", [
          "-c",
          `echo '${pvcManifest}' | kubectl apply -f - -n ${namespace}`,
        ]);
        pvcReady = true;
        logger.info({ pvcName }, "Created PVC for repo pod home directory");
      }
    } catch (err) {
      logger.warn({ err, pvcName }, "Failed to create PVC, pod will use ephemeral storage");
    }
  }

  // Load shared directories and ensure cache PVC exists
  let cacheInfo: {
    pvcName: string;
    volumeMounts: Array<{ mountPath: string; subPath: string }>;
  } | null = null;
  try {
    const { getSharedDirectoriesForRepo, ensureCachePvcForPod } =
      await import("./shared-directory-service.js");
    // Cache volumes are per pod: one made for a single run would never be reused.
    const sharedDirs = isolation.runId
      ? []
      : await getSharedDirectoriesForRepo(repoUrl, workspaceId);
    if (sharedDirs.length > 0) {
      cacheInfo = await ensureCachePvcForPod(repoUrl, instanceIndex, sharedDirs, isolationKey);
      if (cacheInfo) {
        await db
          .update(agentPods)
          .set({
            cachePvcName: cacheInfo.pvcName,
            cachePvcState: "bound",
            updatedAt: new Date(),
          })
          .where(eq(agentPods.id, record.id));
      }
    }
  } catch (err) {
    logger.warn({ err, repoUrl }, "Failed to set up cache PVC — continuing without cache");
  }

  let podNameForCleanup: string | undefined;
  try {
    // A busy repo may keep many preserved runs. Give each bare pod a name
    // tied to its unique row, so a failed create cannot clean up another run.
    const podName = isolation.runId
      ? isolatedPodResource("optio-repo", record.id, isolationKey)
      : generateRepoPodName(repoUrl);
    podNameForCleanup = podName;
    const volumes = pvcReady
      ? [{ persistentVolumeClaim: pvcName, mountPath: "/home/agent" }]
      : undefined;

    // Build base agent env, stripping proxied secrets when secret proxy is enabled
    const agentEnv: Record<string, string> = withAgentOfflineEnv({
      ...env,
      OPTIO_REPO_URL: repoUrl,
      OPTIO_REPO_BRANCH: repoBranch,
    });
    if (secretProxy) {
      Object.assign(agentEnv, getAgentProxyEnv());
      agentEnv.OPTIO_SECRET_PROXY = "true";
    }

    // Build cache volume and mounts for shared directories
    const cacheVolumeName = "optio-cache";
    const cacheExtraVolume = cacheInfo
      ? {
          raw: {
            name: cacheVolumeName,
            persistentVolumeClaim: { claimName: cacheInfo.pvcName },
          },
        }
      : null;
    const cacheVolumeMounts = cacheInfo
      ? cacheInfo.volumeMounts.map((vm) => ({
          name: cacheVolumeName,
          mountPath: vm.mountPath,
          subPath: vm.subPath,
        }))
      : [];

    const spec: ContainerSpec = {
      name: podName,
      image,
      command: ["/opt/optio/repo-init.sh"],
      env: dockerInDocker ? { ...agentEnv, ...dindPodEnv() } : agentEnv,
      workDir: "/workspace",
      imagePullPolicy: (process.env.OPTIO_IMAGE_PULL_POLICY as any) ?? "Never",
      volumes,
      cpuRequest: resources?.cpuRequest,
      cpuLimit: resources?.cpuLimit,
      memoryRequest: resources?.memoryRequest,
      memoryLimit: resources?.memoryLimit,
      labels: {
        "optio.repo-url": repoUrl.replace(/[^a-zA-Z0-9-_.]/g, "_").slice(0, 63),
        "optio.type": "repo-pod",
        "optio.isolation": isolationKey,
        "optio.instance-index": String(instanceIndex),
        "optio.network-policy": networkPolicy ?? "unrestricted",
        "optio.secret-proxy": secretProxy ? "true" : "false",
        "managed-by": "optio",
      },
      // dockerd via the dind entrypoint, stopped by a preStop hook; the
      // privileged spec only when the deployment allows it (dind-pod.ts).
      ...(dockerInDocker
        ? dindRepoPodFields(image, process.env.OPTIO_IMAGE_PULL_POLICY ?? "Never")
        : {}),
      ...agentNodePlacement(),
      ...(getServiceAccountName() ? { serviceAccountName: getServiceAccountName() } : {}),
    };

    // Add Envoy sidecar containers and volumes when secret proxy is enabled
    if (secretProxy) {
      const envoyImage = process.env.OPTIO_ENVOY_IMAGE ?? "envoyproxy/envoy:v1.39.5";
      const pullPolicy = (process.env.OPTIO_IMAGE_PULL_POLICY as string) ?? "IfNotPresent";

      const proxySecrets: SecretProxySecrets = {
        githubToken: env.GITHUB_TOKEN,
        anthropicApiKey: env.ANTHROPIC_API_KEY,
      };

      const envoyConfig = generateEnvoyConfig(proxySecrets);

      // Create a ConfigMap for the Envoy config
      const configMapName = `envoy-config-${podName}`;
      await createEnvoyConfigMap(configMapName, envoyConfig).catch((err) => {
        logger.warn({ err, podName }, "Failed to create Envoy ConfigMap");
      });

      spec.sidecarContainers = [
        { raw: buildEnvoySidecarContainer({ envoyImage, imagePullPolicy: pullPolicy }) },
      ];
      spec.initContainers = [
        ...(spec.initContainers ?? []),
        {
          raw: buildSecretInitContainer({
            envoyImage,
            secrets: proxySecrets,
            imagePullPolicy: pullPolicy,
          }),
        },
      ];
      spec.extraVolumes = [
        ...(spec.extraVolumes ?? []),
        ...buildEnvoyVolumes(envoyConfig).map((v) => {
          // Patch the configMap volume to use the actual ConfigMap name
          if (v.name === "envoy-config") {
            return {
              raw: {
                name: "envoy-config",
                configMap: {
                  name: configMapName,
                  items: [{ key: "envoy.yaml", path: "envoy.yaml" }],
                },
              },
            };
          }
          return { raw: v };
        }),
      ];
      spec.extraVolumeMounts = [...(spec.extraVolumeMounts ?? []), getAgentCaVolumeMount()];

      // Strip raw secret values from the agent container env
      for (const key of PROXIED_SECRET_ENV_VARS) {
        delete spec.env[key];
      }

      logger.info({ podName }, "Envoy secret proxy sidecar configured");
    }

    // Add cache volume and mounts for shared directories
    if (cacheExtraVolume && cacheVolumeMounts.length > 0) {
      spec.extraVolumes = [...(spec.extraVolumes ?? []), cacheExtraVolume];
      spec.extraVolumeMounts = [...(spec.extraVolumeMounts ?? []), ...cacheVolumeMounts];
    }

    // Install restrictions before the pod starts. A failed policy write must
    // fail provisioning, never silently launch an unrestricted agent.
    if (networkPolicy === "restricted") await applyRestrictedNetworkPolicy(podName);
    const handle = await rt.create(spec);

    const ready = await podPool.markPodReady(record.id, {
      podName: handle.name,
      podId: handle.id,
    });

    logger.info(
      {
        repoUrl,
        podName: handle.name,
        instanceIndex,
        networkPolicy: networkPolicy ?? "unrestricted",
        secretProxy: !!secretProxy,
      },
      "Repo pod created",
    );

    return ready;
  } catch (err) {
    await podPool.markPodError(record.id, err);

    // Clean up the K8s pod if it was created — prevents dead pods from
    // accumulating when provisioning repeatedly fails (e.g. ErrImageNeverPull).
    if (podNameForCleanup) {
      try {
        const rtForCleanup = getRuntime();
        await rtForCleanup.destroy({ id: podNameForCleanup, name: podNameForCleanup });
        await deleteNetworkPolicy(podNameForCleanup).catch(() => {});
        await deleteEnvoyConfigMap(podNameForCleanup).catch(() => {});
        logger.info({ podName: podNameForCleanup }, "Cleaned up failed pod");
      } catch (cleanupErr) {
        logger.warn(
          { err: cleanupErr, podName: podNameForCleanup },
          "Failed to cleanup errored pod",
        );
      }
    }

    throw err;
  }
}

/**
 * Create a repo pod managed by a StatefulSet. Used when OPTIO_STATEFULSET_ENABLED=true.
 * The StatefulSet and headless Service are created on first use for a repo,
 * then scaled up for additional instances.
 */
async function createRepoPodViaStatefulSet(
  repoUrl: string,
  repoBranch: string,
  env: Record<string, string>,
  imageConfig?: RepoImageConfig,
  instanceIndex = 0,
  networkPolicy?: string,
  resources?: {
    cpuRequest?: string;
    cpuLimit?: string;
    memoryRequest?: string;
    memoryLimit?: string;
  },
  dockerInDocker?: boolean,
  secretProxy?: boolean,
  workspaceId?: string | null,
  isolation: PodIsolation = {},
  /** The pod's row, when its StatefulSet is being made again (pickPod's `restore`). */
  existing?: RepoPod,
): Promise<RepoPod> {
  // Admission check: Docker-in-Docker requires explicit workspace admin opt-in
  if (dockerInDocker) {
    if (!workspaceId) {
      throw new Error("Docker-in-Docker requires a workspace with allowDockerInDocker enabled");
    }
    const [ws] = await db
      .select({ allowDockerInDocker: workspaces.allowDockerInDocker })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (!ws?.allowDockerInDocker) {
      throw new Error(
        "Docker-in-Docker requires workspace admin opt-in. " +
          "Enable allowDockerInDocker in workspace settings.",
      );
    }
  }

  const isolationKey = runPodIsolationKey({ ...isolation, workspaceId });
  const stsName = isolatedPodResource("optio-repo", repoUrl, isolationKey);
  const podName = K8sWorkloadManager.podNameForOrdinal(stsName, instanceIndex);

  let record: RepoPod;
  if (existing) {
    // Same row, so what points at it (runs, sessions, the idle reaper's
    // recovery guard) still does; the StatefulSet finds its claims by name.
    const row = await podPool.markPodProvisioning(existing.id);
    if (!row) throw new Error(`Pod record ${existing.id} disappeared`);
    record = row;
  } else {
    record = await podPool.insertPod({
      pool: "repo",
      poolKey: repoUrl,
      repoBranch,
      instanceIndex,
      isolationKey,
      workspaceId,
      statefulSetName: stsName,
      managedBy: "statefulset",
    });
  }

  try {
    const image = resolveImage(imageConfig);
    const manager = getWorkloadManager();

    // Build the base agent env
    const agentEnv: Record<string, string> = withAgentOfflineEnv({
      ...env,
      OPTIO_REPO_URL: repoUrl,
      OPTIO_REPO_BRANCH: repoBranch,
    });
    if (secretProxy) {
      Object.assign(agentEnv, getAgentProxyEnv());
      agentEnv.OPTIO_SECRET_PROXY = "true";
    }

    // Build the ContainerSpec (same as bare pod path)
    const spec: ContainerSpec = {
      name: podName,
      image,
      command: ["/opt/optio/repo-init.sh"],
      env: dockerInDocker ? { ...agentEnv, ...dindPodEnv() } : agentEnv,
      workDir: "/workspace",
      imagePullPolicy: (process.env.OPTIO_IMAGE_PULL_POLICY as any) ?? "Never",
      cpuRequest: resources?.cpuRequest,
      cpuLimit: resources?.cpuLimit,
      memoryRequest: resources?.memoryRequest,
      memoryLimit: resources?.memoryLimit,
      labels: {
        "optio.repo-url": repoUrl.replace(/[^a-zA-Z0-9-_.]/g, "_").slice(0, 63),
        "optio.type": "repo-pod",
        "optio.isolation": isolationKey,
        "optio.instance-index": String(instanceIndex),
        "optio.network-policy": networkPolicy ?? "unrestricted",
        "optio.secret-proxy": secretProxy ? "true" : "false",
        "managed-by": "optio",
      },
      // dockerd via the dind entrypoint, stopped by a preStop hook; the
      // privileged spec only when the deployment allows it (dind-pod.ts).
      ...(dockerInDocker
        ? dindRepoPodFields(image, process.env.OPTIO_IMAGE_PULL_POLICY ?? "Never")
        : {}),
      ...agentNodePlacement(),
      ...(getServiceAccountName() ? { serviceAccountName: getServiceAccountName() } : {}),
    };

    // Add Envoy sidecar if secret proxy is enabled
    if (secretProxy) {
      const envoyImage = process.env.OPTIO_ENVOY_IMAGE ?? "envoyproxy/envoy:v1.39.5";
      const pullPolicy = (process.env.OPTIO_IMAGE_PULL_POLICY as string) ?? "IfNotPresent";
      const proxySecrets: SecretProxySecrets = {
        githubToken: env.GITHUB_TOKEN,
        anthropicApiKey: env.ANTHROPIC_API_KEY,
      };
      const envoyConfig = generateEnvoyConfig(proxySecrets);
      const configMapName = `envoy-config-${stsName}`;
      await createEnvoyConfigMap(configMapName, envoyConfig).catch((err) => {
        logger.warn({ err, podName }, "Failed to create Envoy ConfigMap");
      });

      spec.sidecarContainers = [
        { raw: buildEnvoySidecarContainer({ envoyImage, imagePullPolicy: pullPolicy }) },
      ];
      spec.initContainers = [
        ...(spec.initContainers ?? []),
        {
          raw: buildSecretInitContainer({
            envoyImage,
            secrets: proxySecrets,
            imagePullPolicy: pullPolicy,
          }),
        },
      ];
      spec.extraVolumes = [
        ...(spec.extraVolumes ?? []),
        ...buildEnvoyVolumes(envoyConfig).map((v) => {
          if (v.name === "envoy-config") {
            return {
              raw: {
                name: "envoy-config",
                configMap: {
                  name: configMapName,
                  items: [{ key: "envoy.yaml", path: "envoy.yaml" }],
                },
              },
            };
          }
          return { raw: v };
        }),
      ];
      spec.extraVolumeMounts = [...(spec.extraVolumeMounts ?? []), getAgentCaVolumeMount()];

      for (const key of PROXIED_SECRET_ENV_VARS) {
        delete spec.env[key];
      }
    }

    // Load shared directories and ensure cache PVC exists
    let cacheInfo: {
      pvcName: string;
      volumeMounts: Array<{ mountPath: string; subPath: string }>;
    } | null = null;
    try {
      const { getSharedDirectoriesForRepo, ensureCachePvcForPod } =
        await import("./shared-directory-service.js");
      // Cache volumes are per pod: one made for a single run would never be reused.
      const sharedDirs = isolation.runId
        ? []
        : await getSharedDirectoriesForRepo(repoUrl, workspaceId);
      if (sharedDirs.length > 0) {
        cacheInfo = await ensureCachePvcForPod(repoUrl, instanceIndex, sharedDirs, isolationKey);
        if (cacheInfo) {
          await db
            .update(agentPods)
            .set({
              cachePvcName: cacheInfo.pvcName,
              cachePvcState: "bound",
              updatedAt: new Date(),
            })
            .where(eq(agentPods.id, record.id));
        }
      }
    } catch (err) {
      logger.warn({ err, repoUrl }, "Failed to set up cache PVC — continuing without cache");
    }

    // Add cache volume and mounts
    if (cacheInfo) {
      const cacheVolumeName = "optio-cache";
      spec.extraVolumes = [
        ...(spec.extraVolumes ?? []),
        { raw: { name: cacheVolumeName, persistentVolumeClaim: { claimName: cacheInfo.pvcName } } },
      ];
      spec.extraVolumeMounts = [
        ...(spec.extraVolumeMounts ?? []),
        ...cacheInfo.volumeMounts.map((vm) => ({
          name: cacheVolumeName,
          mountPath: vm.mountPath,
          subPath: vm.subPath,
        })),
      ];
    }

    // Ensure StatefulSet exists and scale to needed replica count
    const homePvcSize = process.env.OPTIO_HOME_PVC_SIZE ?? "10Gi";
    const homePvcStorageClass = process.env.OPTIO_HOME_PVC_STORAGE_CLASS || undefined;

    logger.info(
      {
        stsName,
        serviceAccountName: spec.serviceAccountName,
        SERVICE_ACCOUNT_NAME_ENV: getServiceAccountName(),
      },
      "Calling ensureStatefulSet",
    );

    if (networkPolicy === "restricted") await applyRestrictedNetworkPolicy(podName);
    const sts = await manager.ensureStatefulSet({
      name: stsName,
      spec,
      homePvcSize,
      homePvcStorageClass,
      // A run's own pod: its home and workspace volumes go when it does.
      deleteVolumesWithPods: !!isolation.runId,
    });

    // Scale up if needed. A recreated StatefulSet starts at zero or one replica.
    // bring it back to cover every row it still has (the highest index held),
    // or the pods above this one would never return.
    let replicas = instanceIndex + 1;
    if (existing) {
      const held = (await podPool.listPods("repo", repoUrl)).filter(
        (p) => p.statefulSetName === stsName,
      );
      replicas = Math.max(replicas, ...held.map((p) => p.instanceIndex + 1));
    }
    if (replicas > sts.replicas) {
      await manager.scale(stsName, replicas);
    }

    // Wait for the pod to be running
    // A wait that fails leaves the pod's name on the row (which the catch
    // below marks `error`): the StatefulSet now asks for this pod as this
    // create specified it, so it may still start (a quota is raised, an image
    // pull ends), and the health sweep puts a named row back in service when
    // its pod runs. A create that failed before this point leaves no name,
    // and such a row is never put in service.
    try {
      await manager.waitForPodRunning(podName);
    } catch (waitErr) {
      await db
        .update(agentPods)
        .set({ podName, podId: podName })
        .where(eq(agentPods.id, record.id))
        .catch((err: unknown) => logger.warn({ err, podName }, "Could not record the pod's name"));
      throw waitErr;
    }

    // Read pod UID
    const rt = getRuntime();
    let podId = podName;
    try {
      const status = await rt.status({ id: podName, name: podName });
      if (status.state === "running") podId = podName;
    } catch {
      // Pod status check failed, use name as fallback
    }

    const ready = await podPool.markPodReady(record.id, { podName, podId });

    logger.info(
      {
        repoUrl,
        podName,
        instanceIndex,
        statefulSetName: stsName,
        networkPolicy: networkPolicy ?? "unrestricted",
        secretProxy: !!secretProxy,
      },
      "Repo pod created via StatefulSet",
    );

    return ready;
  } catch (err) {
    await podPool.markPodError(record.id, err);
    if (existing) await removeStatefulSetWithoutRows(repoUrl, stsName, record.id);
    throw err;
  }
}

/**
 * The idle cleanup deletes a StatefulSet and then its rows; a recreate that
 * lands in between would leave a StatefulSet running that no row knows (so
 * nothing would ever reap it). When the recreated row is gone and no other
 * row holds the StatefulSet, delete it again, as the cleanup meant: its
 * volume claims stay, and the next run finds them by name.
 */
async function removeStatefulSetWithoutRows(
  repoUrl: string,
  stsName: string,
  podId: string,
): Promise<void> {
  try {
    if (await podPool.getPod(podId)) return;
    const held = (await podPool.listPods("repo", repoUrl)).some(
      (p) => p.statefulSetName === stsName,
    );
    if (held) return;
    await getWorkloadManager().deleteStatefulSet(stsName);
    logger.warn({ repoUrl, stsName }, "Pod record removed during recreate; StatefulSet deleted");
  } catch (cleanupErr) {
    logger.warn({ err: cleanupErr, stsName }, "Could not remove a StatefulSet left without rows");
  }
}

export interface TaskScriptOptions {
  worktreeSetup?: ReturnType<typeof trustedWorktreeSetup>;
  /** On a same-pod retry: reset the existing worktree instead of recreating it. */
  resetWorktree?: boolean;
  /** The run token written to the worktree (a fresh one when omitted). */
  runToken?: string;
  /**
   * Remove the task's internal `-wt` worktree and prune stale worktree
   * records after the worktree setup (what the exec script's EXIT trap does
   * at the end; the start script has no trap, so it does it up front).
   */
  pruneStaleWorktrees?: boolean;
  /**
   * Files (paths relative to the worktree) removed once it is set up, so
   * that what the run reads back from them afterwards is what its agent
   * wrote — not a file committed in the repo at that path, nor one a
   * previous attempt left (a same-pod retry keeps the excluded `.optio/`).
   */
  clearFiles?: string[];
}

/**
 * The setup every task run does in its repo pod before its agent starts:
 * the task lock, the repo lock and worktree, the credential helper and CLI
 * wrappers, the setup files, and git's exclude list. Shared by the exec
 * script (the agent inline, in the exec's lifetime) and the start script
 * (the agent under the run supervisor, outliving the exec).
 */
function taskSetupLines(
  taskId: string,
  env: Record<string, string>,
  opts: TaskScriptOptions,
): string[] {
  // Build the exec command. Env values (including the task prompt) are
  // embedded as inert single-quoted exports — see buildEnvExports.
  const envExports = buildEnvExports({
    ...env,
    OPTIO_TASK_ID: taskId,
    REPO_INIT_TIMEOUT_SECS: String(Math.ceil(REPO_INIT_TIMEOUT_MS / 1000)),
  });
  const runToken = opts.runToken ?? randomUUID();
  // A stored string, not checked everywhere it is set: always quoted.
  const branch = env.OPTIO_REPO_BRANCH ?? "main";

  const worktreeSetup = taskWorktreeSetupLines(taskId, branch, {
    resetWorktree: opts.resetWorktree,
  });

  const setup = [
    "set -e",
    // Clear pod-level git tokens inherited from whichever run started the
    // shared repo pod; envExports below re-exports them if this run supplies
    // its own.
    "unset GITHUB_TOKEN GITLAB_TOKEN",
    ...envExports,
    `exec 7>${shellQuote(`/workspace/.task-${taskId}.lock`)}`,
    "flock -n 7 || { echo 'Previous task process is still running; inspect it before retrying.' >&2; exit 75; }",
    `echo "[optio] Waiting for repo to be ready..."`,
    `for i in $(seq 1 \${REPO_INIT_TIMEOUT_SECS}); do [ -f /workspace/.ready ] && break; sleep 1; done`,
    `[ -f /workspace/.ready ] || { echo "[optio] ERROR: repo not ready after \${REPO_INIT_TIMEOUT_SECS}s (increase OPTIO_REPO_INIT_TIMEOUT_MS to extend)"; exit 1; }`,
    `echo "[optio] Repo ready"`,
    // Use task-scoped credential URL for git operations (user-scoped token).
    // Override the pod-level URL which returns an installation token.
    `if [ -n "\${OPTIO_GIT_TASK_CREDENTIAL_URL:-}" ]; then`,
    `  export OPTIO_GIT_CREDENTIAL_URL="\${OPTIO_GIT_TASK_CREDENTIAL_URL}"`,
    `fi`,
    // Set up gh CLI wrapper with PATH prepend (no root required)
    `if [ -f /usr/local/bin/optio-gh-wrapper ]; then`,
    `  mkdir -p /home/agent/.local/bin`,
    `  cp /usr/local/bin/optio-gh-wrapper /home/agent/.local/bin/gh 2>/dev/null || true`,
    `  chmod +x /home/agent/.local/bin/gh 2>/dev/null || true`,
    `  export PATH="/home/agent/.local/bin:$PATH"`,
    `fi`,
    // Set up glab CLI wrapper and authenticate for GitLab repos
    `if [ -n "\${GITLAB_TOKEN:-}" ]; then`,
    `  if [ -f /usr/local/bin/optio-glab-wrapper ]; then`,
    `    mkdir -p /home/agent/.local/bin`,
    `    cp /usr/local/bin/optio-glab-wrapper /home/agent/.local/bin/glab 2>/dev/null || true`,
    `    chmod +x /home/agent/.local/bin/glab 2>/dev/null || true`,
    `    export PATH="/home/agent/.local/bin:$PATH"`,
    `  fi`,
    `  GITLAB_HOST="gitlab.com"`,
    `  case "\${OPTIO_REPO_URL:-}" in *://*) GITLAB_HOST=$(echo "\${OPTIO_REPO_URL}" | sed -E 's|.*://([^/]+).*|\\1|');; esac`,
    `  glab auth login --hostname "\${GITLAB_HOST}" --token "\${GITLAB_TOKEN}" 2>/dev/null || true`,
    `fi`,
    `ENV_FRESH="true"`,
    `[ -f /home/agent/.optio-env-ready ] && ENV_FRESH="false"`,
    `export ENV_FRESH`,
    `if [ "$ENV_FRESH" = "true" ]; then echo "[optio] Fresh environment — tools may need to be installed"; else echo "[optio] Warm environment — tools from previous tasks should be available"; fi`,
    `echo "[optio] Acquiring repo lock..."`,
    `exec 9>/workspace/.repo-lock`,
    `flock 9`,
    `echo "[optio] Repo lock acquired"`,
    `cd /workspace/repo`,
    // The fetch below is the run's first git network operation. A freshly
    // cloned checkout carries no [credential] section and the exec user's
    // (root's) global config has none either — repo init registers the
    // helper for the agent user only. Configure the helper before the
    // fetch, or the first task on a new pod dies at the username prompt.
    `if [ -n "\${OPTIO_GIT_CREDENTIAL_URL:-}" ] && [ -f /usr/local/bin/optio-git-credential ]; then`,
    `  git config --local credential.helper '/usr/local/bin/optio-git-credential'`,
    `  echo "[optio] Credential helper configured before fetch"`,
    `fi`,
    `git fetch origin`,
    `git checkout ${shellQuote(branch)} 2>/dev/null || true`,
    `git reset --hard ${shellQuote(`origin/${branch}`)}`,
    ...worktreeSetup,
    ...(opts.pruneStaleWorktrees
      ? [
          `git worktree remove --force /workspace/tasks/${taskId}-wt 2>/dev/null || true`,
          `git worktree prune 2>/dev/null || true`,
        ]
      : []),
    `if [ -f /workspace/repo/.gitmodules ]; then git -C /workspace/tasks/${taskId} submodule update --init --recursive 2>&1 || true; fi`,
    `flock -u 9`,
    `exec 9>&-`,
    `cd /workspace/tasks/${taskId}`,
    ...(opts.clearFiles ?? []).map(
      (file) => `rm -rf -- ${shellQuote(`/workspace/tasks/${taskId}/${file}`)}`,
    ),
    ...worktreeInstallLines(branch, opts.worktreeSetup),
    // Git identity for the run's commits; the credential helper is already
    // in the common config from before the fetch, so worktrees see it too.
    `git config --local user.name "${gitBotIdentity().name}"`,
    `git config --local user.email "${gitBotIdentity().email}"`,
    `echo "${runToken}" > /workspace/tasks/${taskId}/.optio-run-token`,
    `export OPTIO_TASK_ID="${taskId}"`,
    ...WRITE_SETUP_FILES,
    ...commitTrailerHookSetup(),
    // Exclude Optio runtime files from git tracking using the local exclude file
    // (never committed, unlike .gitignore modifications)
    `EXCLUDE_FILE="$(git rev-parse --git-dir)/info/exclude"`,
    `mkdir -p "$(dirname "$EXCLUDE_FILE")"`,
    `grep -qxF '.optio/' "$EXCLUDE_FILE" 2>/dev/null || echo '.optio/' >> "$EXCLUDE_FILE"`,
    `grep -qxF '.optio-run-token' "$EXCLUDE_FILE" 2>/dev/null || echo '.optio-run-token' >> "$EXCLUDE_FILE"`,
    `grep -qxF '.optio-cache/' "$EXCLUDE_FILE" 2>/dev/null || echo '.optio-cache/' >> "$EXCLUDE_FILE"`,
  ];
  return setup;
}

/**
 * The start script of the run protocol (run-protocol.ts): the task's
 * setup, the stale `-wt` worktree and worktree records pruned, then the
 * agent launched under the supervisor in the task's run home, so the exec
 * returns as soon as the agent runs and any API instance can attach later.
 * The run home stays until the attached worker removes it — when the run is
 * terminal and every byte of its output is a log row — with the run-home
 * sweep (`run-home-sweep-service.ts`) as the backstop.
 */
export function buildTaskStartScript(
  taskId: string,
  env: Record<string, string>,
  agentCommand: string[],
  opts: TaskScriptOptions = {},
): string {
  const setup = taskSetupLines(taskId, env, { ...opts, pruneStaleWorktrees: true });
  const home = runHome(taskId);
  return [
    ...setup,
    ...RUN_WORK_SETUP_COMMANDS,
    ...superviseAgent(home.podDir, agentCommand, { markEnvReady: true }),
  ].join("\n");
}

/**
 * Starts a task's agent in a repo pod under the run protocol
 * (run-protocol.ts): the worktree and setup, then the agent launched
 * under its supervisor, and the exec returns once it runs. The task holds a slot on the pod from here (given back when the
 * run ends, by whichever instance finishes it) and `lastPodId` says where
 * to attach. With `slotReserved` the caller took the slot when it picked the
 * pod (`reserveSlot`) and keeps it whatever happens here. `initialStdin` is the run's first stdin (Claude's first
 * stream-json message), primed before the agent starts.
 */
export async function startTaskInRepoPod(
  pod: RepoPod,
  taskId: string,
  agentCommand: string[],
  env: Record<string, string>,
  opts: {
    resetWorktree?: boolean;
    worktreeSetup?: TaskScriptOptions["worktreeSetup"];
    clearFiles?: string[];
    initialStdin: string;
    slotReserved?: boolean;
  },
): Promise<RunStartResult> {
  return withSpan(
    "k8s.pod.startRun",
    { "k8s.pod.name": pod.podName ?? "unknown", "task.id": taskId },
    async () => {
      const rt = getRuntime();
      const handle: ContainerHandle = { id: pod.podId ?? pod.podName!, name: pod.podName! };

      // Take a slot on the pod; given back if the start fails.
      if (!opts.slotReserved && !(await podPool.acquireSlot(pod.id)))
        throw new Error("Pod no longer available to start a run");
      try {
        // Mark pod as non-disruptable while tasks are running (Karpenter)
        if (isStatefulSetEnabled() && pod.podName) {
          getWorkloadManager()
            .patchPodAnnotations(pod.podName, { "karpenter.sh/do-not-disrupt": "true" })
            .catch((err) => logger.warn({ err }, "Failed to set do-not-disrupt annotation"));
        }

        // Update task worktree state to active and record which pod it's running on
        await db
          .update(tasks)
          .set({ worktreeState: "active", lastPodId: pod.id, updatedAt: new Date() })
          .where(eq(tasks.id, taskId));

        const script = buildTaskStartScript(taskId, env, agentCommand, {
          resetWorktree: opts.resetWorktree,
          worktreeSetup: opts.worktreeSetup,
          clearFiles: opts.clearFiles,
        });
        return await rt.startRun(handle, {
          runId: taskId,
          runDir: runHome(taskId).podDir,
          script,
          initialStdin: opts.initialStdin,
        });
      } catch (err) {
        if (!opts.slotReserved) await podPool.releaseSlot(pod.id).catch(() => {});
        throw err;
      }
    },
  );
}

/**
 * Decrement the active task count for a repo pod.
 * Removes the do-not-disrupt annotation when count reaches 0.
 */
export async function releaseRepoPodTask(podId: string): Promise<void> {
  const updated = await podPool.releaseSlot(podId);

  // Remove do-not-disrupt when pod becomes idle (allow Karpenter consolidation)
  if (isStatefulSetEnabled()) {
    if (updated && updated.activeCount <= 0 && updated.podName) {
      getWorkloadManager()
        .patchPodAnnotations(updated.podName, { "karpenter.sh/do-not-disrupt": null })
        .catch((err) => logger.warn({ err }, "Failed to remove do-not-disrupt annotation"));
    }
  }
}

/**
 * Update worktree state for a task.
 */
export async function updateWorktreeState(taskId: string, worktreeState: string): Promise<void> {
  await db.update(tasks).set({ worktreeState, updatedAt: new Date() }).where(eq(tasks.id, taskId));
}

/**
 * Marks a task's worktree `removed` only if the task is still as the caller
 * read it: same task state, same worktree state. False means something moved
 * it in between (a retry or resume queued it, a run made its worktree active),
 * and the caller must leave the worktree alone. The worktree sweep claims
 * before it deletes, so a decision made from a stale row deletes nothing.
 */
export async function claimWorktreeRemoval(
  taskId: string,
  seen: { state: (typeof tasks.$inferSelect)["state"]; worktreeState: string | null },
): Promise<boolean> {
  const claimed = await db
    .update(tasks)
    .set({ worktreeState: "removed", updatedAt: new Date() })
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.state, seen.state),
        sql`${tasks.worktreeState} IS NOT DISTINCT FROM ${seen.worktreeState}`,
      ),
    )
    .returning({ id: tasks.id });
  return claimed.length > 0;
}

/**
 * Clean up idle repo pods. With multi-pod support, scale down higher-index pods first.
 */
export async function cleanupIdleRepoPods(): Promise<number> {
  const cutoff = new Date(Date.now() - IDLE_TIMEOUT_MS);

  const idlePods = await podPool.idlePods("repo", cutoff);

  const rt = getRuntime();
  let cleaned = 0;

  // Group by repoUrl to implement scale-down logic
  const podsByRepo = new Map<string, (typeof idlePods)[number][]>();
  for (const pod of idlePods) {
    const key = JSON.stringify([pod.poolKey, pod.isolationKey]);
    const existing = podsByRepo.get(key) ?? [];
    existing.push(pod);
    podsByRepo.set(key, existing);
  }

  for (const repoIdlePods of podsByRepo.values()) {
    const repoUrl = repoIdlePods[0].poolKey;
    // Sort by instance index descending (remove higher instances first)
    const sorted = repoIdlePods.sort((a, b) => b.instanceIndex - a.instanceIndex);

    // Separate StatefulSet-managed pods from bare pods
    const stsPods = sorted.filter((p) => p.managedBy === "statefulset" && p.statefulSetName);
    const barePods = sorted.filter((p) => p.managedBy !== "statefulset");

    // Handle StatefulSet-managed pods: scale down rather than delete individually
    if (stsPods.length > 0) {
      const stsName = stsPods[0].statefulSetName!;
      // Filter out pods with active sessions
      const cleanable: typeof stsPods = [];
      for (const pod of stsPods) {
        const [activeSession] = await db
          .select({ id: interactiveSessions.id })
          .from(interactiveSessions)
          .where(
            and(eq(interactiveSessions.podId, pod.id), eq(interactiveSessions.state, "active")),
          )
          .limit(1);
        if (!activeSession) cleanable.push(pod);
      }

      if (cleanable.length > 0) {
        try {
          const manager = getWorkloadManager();
          // Count non-idle pods for this repo to determine target replica count
          const allPodsForRepo = (await podPool.listPods("repo", repoUrl)).filter(
            (p) => p.statefulSetName === stsName,
          );
          const retained = allPodsForRepo.filter((p) => !cleanable.some((c) => c.id === p.id));
          // A StatefulSet removes the highest ordinals, never arbitrary holes.
          // An idle ordinal below a live one must stay until the tail is idle.
          const targetReplicas = retained.length
            ? Math.max(...retained.map((p) => p.instanceIndex)) + 1
            : 0;
          const removable = cleanable.filter((p) => p.instanceIndex >= targetReplicas);
          if (!removable.length) continue;

          const retired = await podPool.retireIdleRepoPods(
            removable,
            cutoff,
            async () => {
              if (targetReplicas === 0) {
                await manager.deleteStatefulSet(stsName);
                // Foreground deletion may still be draining pods. Keep their
                // ordinals fenced until a sweep observes a definitive 404.
                if (!(await manager.statefulSetGone(stsName))) return false;
                await deleteEnvoyConfigMap(`envoy-config-${stsName}`).catch(() => {});
              } else {
                await manager.scale(stsName, targetReplicas);
              }
              for (const pod of removable) {
                if (pod.podName) await deleteNetworkPolicy(pod.podName).catch(() => {});
              }
              return true;
            },
            targetReplicas,
          );
          if (retired) {
            logger.info(
              { repoUrl, stsName, targetReplicas },
              "Cleaned up idle repo pods (StatefulSet scale-down)",
            );
            cleaned += removable.length;
          }
        } catch (err) {
          logger.warn(
            { err, stsName: stsPods[0].statefulSetName },
            "Failed to scale down StatefulSet",
          );
        }
      }
    }

    // Handle bare pods: existing logic
    for (const pod of barePods) {
      const [activeSession] = await db
        .select({ id: interactiveSessions.id })
        .from(interactiveSessions)
        .where(and(eq(interactiveSessions.podId, pod.id), eq(interactiveSessions.state, "active")))
        .limit(1);
      if (activeSession) {
        logger.info(
          { podName: pod.podName, sessionId: activeSession.id },
          "Skipping idle pod cleanup — active session exists",
        );
        continue;
      }

      try {
        const retired = await podPool.retireIdleRepoPods([pod], cutoff, async () => {
          if (pod.podName) {
            await deleteNetworkPolicy(pod.podName).catch(() => {});
            await deleteEnvoyConfigMap(pod.podName).catch(() => {});
            await rt.destroy({ id: pod.podId ?? pod.podName, name: pod.podName });
          }
          return true;
        });
        if (!retired) continue;
        logger.info(
          { repoUrl: pod.poolKey, podName: pod.podName, instanceIndex: pod.instanceIndex },
          "Cleaned up idle repo pod",
        );
        cleaned++;
      } catch (err) {
        logger.warn({ err, podId: pod.id }, "Failed to cleanup repo pod");
      }
    }
  }

  return cleaned;
}

/**
 * Release repo pods whose tasks only wait on their PRs or on a person, once
 * untouched for OPTIO_WAITING_REPO_POD_RELEASE_MS: the StatefulSet is
 * deleted, its rows (`released`) and volume claims stay, and the next run on
 * the pod makes it again under the same row. Off by default; a release a
 * previous sweep left half done is finished either way. A run's own pod is
 * never released: its claims are deleted with the StatefulSet. Returns how
 * many pods were released.
 */
export async function releaseWaitingRepoPods(): Promise<number> {
  const releaseMs = parseIntEnv("OPTIO_WAITING_REPO_POD_RELEASE_MS", 0);
  const cutoff = releaseMs > 0 ? new Date(Date.now() - releaseMs) : null;
  const bySet = new Map<string, RepoPod[]>();
  for (const pod of await podPool.waitingPods(cutoff)) {
    // Only a StatefulSet named the way the create path names it: the restore
    // makes that one again (pickPod's `restore.workloadGone`).
    const named = isolatedPodResource("optio-repo", pod.poolKey, pod.isolationKey ?? "");
    if (!pod.statefulSetName || pod.statefulSetName !== named) continue;
    bySet.set(pod.statefulSetName, [...(bySet.get(pod.statefulSetName) ?? []), pod]);
  }

  let released = 0;
  for (const [stsName, pods] of bySet) {
    try {
      const manager = getWorkloadManager();
      if (!(await manager.statefulSetKeepsClaims(stsName))) continue;
      const done = await podPool.releaseRepoPods(pods, cutoff, async () => {
        await manager.deleteStatefulSet(stsName);
        // Foreground deletion may still be draining the pods: stay fenced
        // until a sweep sees the StatefulSet gone.
        if (!(await manager.statefulSetGone(stsName))) return false;
        await deleteEnvoyConfigMap(`envoy-config-${stsName}`).catch(() => {});
        for (const pod of pods) {
          if (pod.podName) await deleteNetworkPolicy(pod.podName).catch(() => {});
        }
        return true;
      });
      if (done) {
        logger.info(
          { repoUrl: pods[0].poolKey, stsName, pods: pods.length },
          "Released repo pods whose tasks wait (StatefulSet deleted, claims kept)",
        );
        released += pods.length;
      }
    } catch (err) {
      logger.warn({ err, stsName }, "Failed to release repo pods whose tasks wait");
    }
  }
  return released;
}

/**
 * List all repo pods.
 */
export async function listRepoPods(): Promise<RepoPod[]> {
  return podPool.listPods("repo");
}

/**
 * List all repo pods for a specific repo URL.
 */
export async function listRepoPodsForRepo(repoUrl: string): Promise<RepoPod[]> {
  return podPool.listPods("repo", repoUrl);
}

/**
 * Apply a restricted egress NetworkPolicy to a repo pod.
 * Allows cluster DNS, public HTTPS (unless the agent egress allowlist is on),
 * and the Optio API port. Standard
 * NetworkPolicy is IP/port based; it cannot restrict destinations by domain.
 */
async function applyRestrictedNetworkPolicy(podName: string): Promise<void> {
  const namespace = process.env.OPTIO_NAMESPACE ?? "optio";
  const policyName = `optio-egress-${podName}`;

  const manifest = restrictedAgentNetworkPolicy(
    podName,
    namespace,
    Number.parseInt(process.env.API_PORT ?? "4000", 10),
    JSON.parse(process.env.OPTIO_AGENT_DENIED_EGRESS_CIDRS ?? "[]"),
    // The agent egress allowlist replaces public HTTPS (docs/agent-policy.md).
    { publicHttps: !agentEgressAllowlistOn() },
  );

  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const manifestJson = JSON.stringify(manifest);
  await execFileAsync("bash", [
    "-c",
    `echo ${JSON.stringify(manifestJson)} | kubectl apply -f - -n ${namespace}`,
  ]);
  logger.info({ policyName, podName }, "Applied restricted egress NetworkPolicy");
}

/**
 * Delete the NetworkPolicy associated with a repo pod.
 */
export async function deleteNetworkPolicy(podName: string): Promise<void> {
  const namespace = process.env.OPTIO_NAMESPACE ?? "optio";
  const policyName = `optio-egress-${podName}`;

  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    await execFileAsync("kubectl", [
      "delete",
      "networkpolicy",
      policyName,
      "-n",
      namespace,
      "--ignore-not-found",
    ]);
    logger.info({ policyName, podName }, "Deleted NetworkPolicy");
  } catch (err) {
    logger.warn({ err, policyName }, "Failed to delete NetworkPolicy");
  }
}

/**
 * Create a K8s ConfigMap for the Envoy proxy configuration.
 */
async function createEnvoyConfigMap(name: string, envoyYaml: string): Promise<void> {
  const namespace = process.env.OPTIO_NAMESPACE ?? "optio";

  const manifest = {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: {
      name,
      namespace,
      labels: {
        "managed-by": "optio",
        "optio.type": "envoy-config",
      },
    },
    data: {
      "envoy.yaml": envoyYaml,
    },
  };

  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const manifestJson = JSON.stringify(manifest);
  await execFileAsync("bash", [
    "-c",
    `echo ${JSON.stringify(manifestJson)} | kubectl apply -f - -n ${namespace}`,
  ]);
  logger.info({ configMapName: name }, "Created Envoy ConfigMap");
}

/**
 * Delete the Envoy ConfigMap associated with a repo pod.
 */
export async function deleteEnvoyConfigMap(podName: string): Promise<void> {
  const namespace = process.env.OPTIO_NAMESPACE ?? "optio";
  const configMapName = `envoy-config-${podName}`;

  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    await execFileAsync("kubectl", [
      "delete",
      "configmap",
      configMapName,
      "-n",
      namespace,
      "--ignore-not-found",
    ]);
    logger.info({ configMapName, podName }, "Deleted Envoy ConfigMap");
  } catch (err) {
    logger.warn({ err, configMapName }, "Failed to delete Envoy ConfigMap");
  }
}

/**
 * Best-effort kill of orphaned agent processes inside a repo pod and worktree cleanup.
 *
 * Used before stale-task re-queue and during startup reconciliation to prevent
 * duplicate agents running in the same worktree. Identifies processes by the
 * OPTIO_TASK_ID env var that the exec script exports.
 *
 * Returns true if processes were found and killed, false otherwise.
 */
export async function killOrphanedAgentInPod(podId: string, taskId: string): Promise<boolean> {
  const pod = await podPool.getPod(podId);
  if (!pod || !pod.podName || pod.state !== "ready") return false;

  const rt = getRuntime();
  const handle: ContainerHandle = { id: pod.podId ?? pod.podName, name: pod.podName };

  try {
    // Check pod is actually reachable
    const status = await rt.status(handle);
    if (status.state !== "running") return false;
  } catch {
    return false;
  }

  let killed = false;
  try {
    // Kill any processes whose environment contains OPTIO_TASK_ID=<taskId>.
    // pgrep -f matches against the full command line; we also grep /proc/*/environ
    // as a fallback since env vars aren't always visible in cmdline.
    const killScript = [
      `pids=$(grep -rl "OPTIO_TASK_ID=${taskId}" /proc/*/environ 2>/dev/null | cut -d/ -f3 | sort -u || true)`,
      `if [ -n "$pids" ]; then`,
      `  kill -TERM $pids 2>/dev/null || true`,
      `  sleep 2`,
      `  kill -9 $pids 2>/dev/null || true`,
      `  echo "killed"`,
      `else`,
      `  echo "none"`,
      `fi`,
    ].join("\n");

    const killSession = await rt.exec(handle, ["bash", "-c", killScript], { tty: false });
    let output = "";
    for await (const chunk of killSession.stdout as AsyncIterable<Buffer>) {
      output += chunk.toString();
    }
    killSession.close();
    killed = output.includes("killed");

    if (killed) {
      logger.info({ podId, taskId, podName: pod.podName }, "Killed orphaned agent processes");
    }
  } catch (err) {
    logger.warn({ err, podId, taskId }, "Failed to kill orphaned agent processes");
  }

  // Retain the checkout: cancellation and worker recovery must not discard
  // uncommitted changes. The normal retention policy can clean it later.
  return killed;
}

/**
 * The task's pushed branches in a repo pod: remote-tracking refs and local
 * branches with an upstream under `optio/task-<id>` (its own branch and any
 * extra `optio/task-<id>-<slug>` / `optio/task-<id>/<slug>` ones). Used after
 * a run to find PRs the agent opened from branches other than its own.
 * Best-effort: [] when the pod can't be reached.
 */
export async function listTaskBranchesInPod(podId: string, taskId: string): Promise<string[]> {
  if (!/^[A-Za-z0-9-]+$/.test(taskId)) return [];
  const pod = await podPool.getPod(podId);
  if (!pod || !pod.podName) return [];
  const rt = getRuntime();
  const handle = podPool.podHandle(pod);
  const prefix = `optio/task-${taskId}`;
  const script = [
    `cd /workspace/repo 2>/dev/null || exit 0`,
    `git for-each-ref --format='%(refname:lstrip=3)' 'refs/remotes/origin/${prefix}*' 2>/dev/null`,
    `git for-each-ref --format='%(refname:lstrip=2) %(upstream)' 'refs/heads/${prefix}*' 2>/dev/null | awk '$2 != "" { print $1 }'`,
  ].join("\n");
  try {
    const session = await rt.exec(handle, ["bash", "-c", script], { tty: false });
    let output = "";
    for await (const chunk of session.stdout as AsyncIterable<Buffer>) {
      output += chunk.toString();
      if (output.length > 64 * 1024) break;
    }
    session.close();
    const branches = output
      .split("\n")
      .map((l) => l.trim())
      .filter((b) => b === prefix || b.startsWith(`${prefix}-`) || b.startsWith(`${prefix}/`));
    return [...new Set(branches)].slice(0, 20);
  } catch (err) {
    logger.debug({ err, podId, taskId }, "Failed to list task branches in pod");
    return [];
  }
}

/**
 * The pod of each task that is past `running` while an instance still
 * streams its agent, unless that agent is stalled: `assessStall` under the
 * task's own repo's threshold, the rule and the numbers the reconciler holds
 * its PR by (`agent_still_running`). One entry per task.
 */
async function podsOfActiveAttachedTasks(): Promise<string[]> {
  const attached = await db
    .select({
      podId: tasks.lastPodId,
      repoUrl: tasks.repoUrl,
      workspaceId: tasks.workspaceId,
      lastActivityAt: tasks.lastActivityAt,
      lastProgressAt: tasks.lastProgressAt,
    })
    .from(tasks)
    .where(
      sql`${tasks.lastPodId} IS NOT NULL
        AND ${tasks.state} NOT IN ('running', 'provisioning')
        AND ${tasks.attachLeaseUntil} > now()
        AND ${tasks.lastActivityAt} IS NOT NULL`,
    );
  if (attached.length === 0) return [];
  const { loadStallLimits } = await import("./reconcile-snapshot.js");
  const now = new Date();
  // One policy read per repo and workspace. A failed one cannot say which
  // threshold applies, so its tasks keep their pods until the next sweep.
  const limits = new Map<string, Promise<StallLimits | null>>();
  const pods: string[] = [];
  for (const task of attached) {
    const key = JSON.stringify([task.workspaceId, task.repoUrl]);
    let read = limits.get(key);
    if (!read) {
      read = loadStallLimits(task.repoUrl, task.workspaceId).catch((err) => {
        logger.warn({ err, repoUrl: task.repoUrl }, "Could not read a repo's stall threshold");
        return null;
      });
      limits.set(key, read);
    }
    const repoLimits = await read;
    if (!repoLimits || !assessStall(task, now, repoLimits).isStale) pods.push(task.podId!);
  }
  return pods;
}

/**
 * Reconcile each repo pod's active count (`agent_pods.active_count`) to match
 * the tasks and reviews whose agents are using it.
 *
 * The stored counter can drift if the worker process is killed before the finally
 * block decrements it. This function resets each pod's counter to the real count
 * of tasks that reference that pod via lastPodId and are running/provisioning
 * or still have an instance streaming an agent that is active (a PR-state task
 * can). The lease renews on a timer, so activity is what lets a hung agent's
 * pod be reaped: its output, or its processes working through a silent
 * command, judged as the reconciler judges it (`podsOfActiveAttachedTasks`).
 */
export async function reconcileActiveTaskCounts(): Promise<number> {
  const rows = await db
    .select({ podId: tasks.lastPodId, n: sql<number>`count(*)::int` })
    .from(tasks)
    .where(sql`${tasks.lastPodId} IS NOT NULL AND ${tasks.state} IN ('running', 'provisioning')`)
    .groupBy(tasks.lastPodId);
  const reviews = await db
    .select({ podId: prReviewRuns.podId, n: sql<number>`count(*)::int` })
    .from(prReviewRuns)
    .where(
      sql`${prReviewRuns.state} IN ('running', 'provisioning') AND ${prReviewRuns.podId} IS NOT NULL`,
    )
    .groupBy(prReviewRuns.podId);
  const counts = new Map(rows.map((r) => [r.podId as string, r.n]));
  for (const podId of await podsOfActiveAttachedTasks()) {
    counts.set(podId, (counts.get(podId) ?? 0) + 1);
  }
  for (const review of reviews) {
    const podId = review.podId as string;
    counts.set(podId, (counts.get(podId) ?? 0) + review.n);
  }
  return podPool.reconcileActiveCounts("repo", counts);
}
