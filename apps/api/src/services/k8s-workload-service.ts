/**
 * K8s workload manager for StatefulSets (repo pods) and Jobs (workflow pods).
 *
 * Provides the controller-managed wrappers that Karpenter (and other node
 * autoscalers) require to provision nodes for agent workloads. The existing
 * ContainerRuntime interface is unchanged — exec/status/logs/destroy still
 * operate on individual pods via the runtime.
 */
import {
  KubeConfig,
  AppsV1Api,
  BatchV1Api,
  CoreV1Api,
  V1StatefulSet,
  V1Job,
  V1ObjectMeta,
  V1Service,
  V1ServiceSpec,
  V1ServicePort,
  type V1PodTemplateSpec,
  V1PodSpec,
  V1Container,
  V1EnvVar,
  V1ResourceRequirements,
  V1Volume,
  V1VolumeMount,
  V1SecurityContext,
  V1PodSecurityContext,
  V1Capabilities,
  V1EmptyDirVolumeSource,
  V1PersistentVolumeClaim,
  V1PersistentVolumeClaimSpec,
  V1VolumeResourceRequirements,
  KubernetesObjectApi,
  PatchStrategy,
} from "@kubernetes/client-node";
import type { ContainerSpec } from "@optio/shared";
import {
  assertStoredUserNamespace,
  assertUserNamespaceForPrivileges,
  parseIntEnv,
} from "@optio/shared";
import { logger } from "../logger.js";

const NAMESPACE = process.env.OPTIO_NAMESPACE ?? "optio";

/**
 * Rootless mode (issue #532): for clusters that forbid root containers
 * (restricted PodSecurity, OpenShift, rootless container runtimes), skip the
 * root-running home-perm-fix initContainer and rely on fsGroup +
 * fsGroupChangePolicy=OnRootMismatch for PVC ownership instead. Requires a
 * CSI driver that honors fsGroup. Pods also declare runAsNonRoot.
 */
function isRootlessEnabled(): boolean {
  return process.env.OPTIO_ROOTLESS === "true";
}

/**
 * Where a repo pod keeps /home/agent and /workspace: a claim each, or two
 * directories on one claim (`agent.pvc.singleVolume`), for clusters whose
 * nodes can attach few disks.
 */
type AgentVolumeLayout = "separate" | "single";
const SINGLE_VOLUME_NAME = "agent-data";

function configuredVolumeLayout(): AgentVolumeLayout {
  return process.env.OPTIO_AGENT_SINGLE_VOLUME === "true" ? "single" : "separate";
}

/**
 * The layout a StatefulSet was created with. Its claim templates can't change,
 * so its pod template must keep matching them after the setting is switched.
 */
function storedVolumeLayout(sts: V1StatefulSet): AgentVolumeLayout {
  const claims = sts.spec?.volumeClaimTemplates ?? [];
  return claims.some((c) => c.metadata?.name === SINGLE_VOLUME_NAME) ? "single" : "separate";
}

function agentVolumeMounts(layout: AgentVolumeLayout): V1VolumeMount[] {
  return layout === "single"
    ? [
        { name: SINGLE_VOLUME_NAME, mountPath: "/home/agent", subPath: "home" },
        { name: SINGLE_VOLUME_NAME, mountPath: "/workspace", subPath: "workspace" },
      ]
    : [
        { name: "home", mountPath: "/home/agent" },
        { name: "workspace", mountPath: "/workspace" },
      ];
}

const TERMINATION_GRACE_PERIOD = parseIntEnv("OPTIO_TERMINATION_GRACE_PERIOD_SECONDS", 300);
const POD_READY_TIMEOUT_MS = parseIntEnv("OPTIO_POD_READY_TIMEOUT_MS", 300000);
const POD_READY_POLL_MS = 1_000;

export const WORKLOAD_ALLOWED_CAPABILITIES = new Set([
  "AUDIT_WRITE",
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "FSETID",
  "KILL",
  "MKNOD",
  "NET_ADMIN",
  "NET_BIND_SERVICE",
  "NET_RAW",
  "SETFCAP",
  "SETGID",
  "SETPCAP",
  "SETUID",
  "SYS_ADMIN",
  "SYS_CHROOT",
  "SYS_PTRACE",
]);

export function validateWorkloadCapabilities(capabilities: string[]): void {
  const disallowed = capabilities.filter((cap) => !WORKLOAD_ALLOWED_CAPABILITIES.has(cap));
  if (disallowed.length > 0) {
    throw new Error(
      `Disallowed container capabilities requested: ${disallowed.join(", ")}. ` +
        `Allowed capabilities: ${[...WORKLOAD_ALLOWED_CAPABILITIES].join(", ")}`,
    );
  }
}

export class K8sWorkloadManager {
  private kubeConfig: KubeConfig;
  private appsApi: AppsV1Api;
  private batchApi: BatchV1Api;
  private coreApi: CoreV1Api;
  private objectApi: KubernetesObjectApi;
  private namespace: string;

  constructor(namespace: string = NAMESPACE) {
    this.namespace = namespace;
    this.kubeConfig = new KubeConfig();
    this.kubeConfig.loadFromDefault();
    this.appsApi = this.kubeConfig.makeApiClient(AppsV1Api);
    this.batchApi = this.kubeConfig.makeApiClient(BatchV1Api);
    this.coreApi = this.kubeConfig.makeApiClient(CoreV1Api);
    this.objectApi = KubernetesObjectApi.makeApiClient(this.kubeConfig);
  }

  // ── StatefulSet methods (repo pods) ─────────────────────────────────────────

  /**
   * Ensure a StatefulSet and its headless Service exist for the given repo.
   * Idempotent — creates if missing, returns current state if already present.
   */
  async ensureStatefulSet(opts: {
    name: string;
    spec: ContainerSpec;
    homePvcSize?: string;
    homePvcStorageClass?: string;
    /**
     * Delete the home / workspace PVCs when the StatefulSet is deleted or
     * scaled down (`persistentVolumeClaimRetentionPolicy`), instead of
     * keeping them for the next pod — for a pod that serves one run.
     */
    deleteVolumesWithPods?: boolean;
  }): Promise<{ name: string; replicas: number }> {
    const { name, spec, homePvcSize, homePvcStorageClass } = opts;
    // A spec with user-namespace-only privileges (the privileged DinD pod)
    // must carry hostUsers: false, and the stored StatefulSet must still say
    // so before any pod of it is allowed to exist (checkStoredUserNamespace).
    const needsUserNamespace = assertUserNamespaceForPrivileges(spec);
    // Check what the API actually stored. A cluster without PVC retention
    // support can silently drop the policy on an otherwise valid request.
    const checkStored = async (stored: V1StatefulSet, justCreated = false) => {
      if (needsUserNamespace) await this.checkStoredUserNamespace(name, stored);
      if (!opts.deleteVolumesWithPods) return;
      const policy = stored.spec?.persistentVolumeClaimRetentionPolicy;
      if (policy?.whenDeleted === "Delete" && policy.whenScaled === "Delete") return;
      // Remove only our own empty set. An existing one might have data.
      if (justCreated && stored.spec?.replicas === 0) await this.deleteStatefulSet(name);
      throw new Error("Pod scope run requires StatefulSet PVC retention policy support");
    };

    logger.info({ name, serviceAccountName: spec.serviceAccountName }, "ensureStatefulSet called");

    // Ensure the headless Service exists
    await this.ensureHeadlessService(name, spec.labels);
    logger.info({ name }, "Headless service ensured");

    // Check if StatefulSet already exists
    let existingSts: V1StatefulSet | null = null;
    try {
      existingSts = await this.appsApi.readNamespacedStatefulSet({
        name,
        namespace: this.namespace,
      });
      logger.info({ name, replicas: existingSts.spec?.replicas }, "StatefulSet already exists");

      // Build desired pod template to compare with existing
      const desiredPodTemplate = this.buildPodTemplate(
        spec,
        name,
        "Always",
        storedVolumeLayout(existingSts),
      );

      // Check if pod template needs updating (environment variables might have changed)
      const currentEnv = existingSts.spec?.template?.spec?.containers?.[0]?.env ?? [];
      const desiredEnv = desiredPodTemplate.spec?.containers?.[0]?.env ?? [];
      const currentServiceAccount = existingSts.spec?.template?.spec?.serviceAccountName;
      const desiredServiceAccount = desiredPodTemplate.spec?.serviceAccountName;

      const envChanged = JSON.stringify(currentEnv) !== JSON.stringify(desiredEnv);
      const serviceAccountChanged = currentServiceAccount !== desiredServiceAccount;
      // A template made with the privileged DinD spec must not keep it once
      // the deployment gate is off (or the other way round).
      const securityChanged =
        podSecurityShape(existingSts.spec?.template) !== podSecurityShape(desiredPodTemplate);

      let stored: V1StatefulSet = existingSts;
      if (envChanged || serviceAccountChanged || securityChanged) {
        logger.info(
          { name, envChanged, serviceAccountChanged, securityChanged },
          "StatefulSet pod template needs update",
        );

        // Update the StatefulSet's pod template
        existingSts.spec!.template = desiredPodTemplate;

        stored = await this.appsApi.replaceNamespacedStatefulSet({
          name,
          namespace: this.namespace,
          body: existingSts,
        });
        logger.info({ name }, "StatefulSet pod template updated");
      }
      await checkStored(stored);

      return {
        name,
        replicas: existingSts.spec?.replicas ?? 0,
      };
    } catch (err: unknown) {
      if (!this.isNotFoundError(err)) {
        logger.error({ err, name }, "Error checking StatefulSet existence");
        throw err;
      }
      logger.info({ name }, "StatefulSet does not exist, will create");
    }

    // Build the StatefulSet
    logger.info({ name }, "Building pod template");
    const layout =
      (!opts.deleteVolumesWithPods && (await this.keptVolumeLayout(name))) ||
      configuredVolumeLayout();
    const podTemplate = this.buildPodTemplate(spec, name, "Always", layout);
    logger.info(
      { name, serviceAccountName: podTemplate.spec?.serviceAccountName },
      "Pod template built",
    );
    const matchLabels: Record<string, string> = {
      "app.kubernetes.io/instance": name,
    };

    const sts = new V1StatefulSet();
    sts.apiVersion = "apps/v1";
    sts.kind = "StatefulSet";
    sts.metadata = new V1ObjectMeta();
    sts.metadata.name = name;
    sts.metadata.namespace = this.namespace;
    sts.metadata.labels = {
      "managed-by": "optio",
      "optio.type": "repo-statefulset",
    };

    // Start at zero when a safety or retention setting must be checked
    // before the first pod and its claims are created. The caller scales up.
    const initialReplicas = needsUserNamespace || opts.deleteVolumesWithPods ? 0 : 1;
    sts.spec = {
      serviceName: name,
      replicas: initialReplicas,
      podManagementPolicy: "Parallel",
      updateStrategy: { type: "OnDelete" },
      selector: { matchLabels },
      template: podTemplate,
      volumeClaimTemplates: this.buildVolumeClaimTemplates(
        homePvcSize,
        homePvcStorageClass,
        layout,
      ),
      ...(opts.deleteVolumesWithPods
        ? { persistentVolumeClaimRetentionPolicy: { whenDeleted: "Delete", whenScaled: "Delete" } }
        : {}),
    };

    logger.info(
      {
        name,
        namespace: this.namespace,
        serviceAccountName: sts.spec?.template.spec?.serviceAccountName,
      },
      "Creating StatefulSet",
    );
    try {
      const created = await this.appsApi.createNamespacedStatefulSet({
        namespace: this.namespace,
        body: sts,
      });
      logger.info({ name }, "StatefulSet created successfully");
      await checkStored(created, true);
    } catch (err: unknown) {
      logger.error({ err, name, namespace: this.namespace }, "Error creating StatefulSet");
      // Another API replica may have created it concurrently (409 Conflict)
      if (this.isConflictError(err)) {
        logger.info({ name }, "StatefulSet already exists (conflict), reading existing");
        const existing = await this.appsApi.readNamespacedStatefulSet({
          name,
          namespace: this.namespace,
        });
        await checkStored(existing);
        return { name, replicas: existing.spec?.replicas ?? 0 };
      }
      throw err;
    }

    return { name, replicas: initialReplicas };
  }

  /**
   * The StatefulSet as the API server stored it must still say
   * `hostUsers: false`; one that lost the field (user namespaces not enabled
   * on the API server) is deleted before it runs a pod, and the create fails.
   */
  private async checkStoredUserNamespace(name: string, stored: V1StatefulSet): Promise<void> {
    try {
      assertStoredUserNamespace(stored.spec?.template?.spec, `StatefulSet "${name}"`);
    } catch (err) {
      logger.error({ name }, "StatefulSet lost hostUsers: false; deleting it");
      await this.deleteStatefulSet(name).catch((deleteErr: unknown) =>
        logger.warn({ err: deleteErr, name }, "Could not delete the refused StatefulSet"),
      );
      throw err;
    }
  }

  /**
   * Scale a StatefulSet to the target replica count.
   */
  async scale(name: string, replicas: number): Promise<void> {
    const currentScale = await this.appsApi.readNamespacedStatefulSetScale({
      name,
      namespace: this.namespace,
    });
    currentScale.spec = { ...currentScale.spec, replicas };
    await this.appsApi.replaceNamespacedStatefulSetScale({
      name,
      namespace: this.namespace,
      body: currentScale,
    });
    logger.info({ name, replicas }, "StatefulSet scaled");
  }

  /**
   * Get the current replica count and ready count for a StatefulSet.
   */
  async getScale(name: string): Promise<{ replicas: number; ready: number }> {
    const sts = await this.appsApi.readNamespacedStatefulSet({ name, namespace: this.namespace });
    return {
      replicas: sts.spec?.replicas ?? 0,
      ready: sts.status?.readyReplicas ?? 0,
    };
  }

  /**
   * Whether a StatefulSet definitively no longer exists: true only when the
   * cluster answers 404 for it. False when it is there (whatever state its
   * pods are in); any other failure — an outage, a timeout, a refusal — is
   * thrown, because it says nothing about the object.
   */
  async statefulSetGone(name: string): Promise<boolean> {
    try {
      await this.appsApi.readNamespacedStatefulSet({ name, namespace: this.namespace });
      return false;
    } catch (err: unknown) {
      if (this.isNotFoundError(err)) return true;
      throw err;
    }
  }

  /**
   * The layout of the claims a deleted StatefulSet of this name left behind (a
   * released pod, or one deleted out of band). Made again with the other layout,
   * its pod would start on new, empty claims and leave the worktrees behind.
   * Null when ordinal 0 kept none.
   */
  private async keptVolumeLayout(name: string): Promise<AgentVolumeLayout | null> {
    const kept = async (claim: string) => {
      try {
        await this.coreApi.readNamespacedPersistentVolumeClaim({
          name: `${claim}-${name}-0`,
          namespace: this.namespace,
        });
        return true;
      } catch (err: unknown) {
        if (this.isNotFoundError(err)) return false;
        throw err;
      }
    };
    if (await kept("workspace")) return "separate";
    if (await kept(SINGLE_VOLUME_NAME)) return "single";
    return null;
  }

  /**
   * Whether deleting the StatefulSet keeps its volume claims: false for a run's
   * own pod (`persistentVolumeClaimRetentionPolicy.whenDeleted: Delete`), whose
   * claims would go with it. True once it no longer exists (nothing left to
   * lose); throws when the cluster can't be asked.
   */
  async statefulSetKeepsClaims(name: string): Promise<boolean> {
    try {
      const sts = await this.appsApi.readNamespacedStatefulSet({ name, namespace: this.namespace });
      return sts.spec?.persistentVolumeClaimRetentionPolicy?.whenDeleted !== "Delete";
    } catch (err: unknown) {
      if (this.isNotFoundError(err)) return true;
      throw err;
    }
  }

  /**
   * Get the pod name for a specific ordinal in a StatefulSet.
   */
  static podNameForOrdinal(statefulSetName: string, ordinal: number): string {
    return `${statefulSetName}-${ordinal}`;
  }

  /**
   * Delete a StatefulSet and its headless Service.
   * Shared PVCs persist for reuse. Run-scoped PVCs follow their deletion policy.
   */
  async deleteStatefulSet(name: string): Promise<void> {
    try {
      await this.appsApi.deleteNamespacedStatefulSet({
        name,
        namespace: this.namespace,
        propagationPolicy: "Foreground",
      });
      logger.info({ name }, "StatefulSet deleted");
    } catch (err: unknown) {
      if (!this.isNotFoundError(err)) throw err;
    }

    try {
      await this.coreApi.deleteNamespacedService({ name, namespace: this.namespace });
      logger.info({ name }, "Headless Service deleted");
    } catch (err: unknown) {
      if (!this.isNotFoundError(err)) throw err;
    }
  }

  // ── Job methods (workflow pods) ─────────────────────────────────────────────

  /**
   * Create a K8s Job for a workflow run. Returns the Job name and pod name
   * once the pod is running.
   */
  async createJob(opts: {
    name: string;
    spec: ContainerSpec;
  }): Promise<{ jobName: string; podName: string; podId: string }> {
    const { name, spec } = opts;
    const podTemplate = this.buildPodTemplate(spec, name, "Never");
    const matchLabels: Record<string, string> = {
      "app.kubernetes.io/instance": name,
    };

    const job = new V1Job();
    job.apiVersion = "batch/v1";
    job.kind = "Job";
    job.metadata = new V1ObjectMeta();
    job.metadata.name = name;
    job.metadata.namespace = this.namespace;
    job.metadata.labels = {
      "managed-by": "optio",
      "optio.type": "workflow-job",
    };

    job.spec = {
      backoffLimit: 0,
      ttlSecondsAfterFinished: 300,
      selector: { matchLabels },
      manualSelector: true,
      template: podTemplate,
    };

    try {
      await this.batchApi.createNamespacedJob({
        namespace: this.namespace,
        body: job,
      });
      logger.info({ name }, "Job created");
    } catch (err: unknown) {
      if (this.isConflictError(err)) {
        logger.info({ name }, "Job already exists (concurrent creation)");
      } else {
        throw err;
      }
    }

    // Wait for the Job's pod to appear and be running
    const podName = await this.waitForJobPod(name);
    const pod = await this.coreApi.readNamespacedPod({ name: podName, namespace: this.namespace });
    const podId = pod.metadata?.uid ?? podName;

    return { jobName: name, podName, podId };
  }

  /**
   * Delete a Job (cascades to its pod).
   */
  async deleteJob(jobName: string): Promise<void> {
    try {
      await this.batchApi.deleteNamespacedJob({
        name: jobName,
        namespace: this.namespace,
        propagationPolicy: "Foreground",
      });
      logger.info({ jobName }, "Job deleted");
    } catch (err: unknown) {
      if (!this.isNotFoundError(err)) throw err;
    }
  }

  /**
   * Look up the pod name for a Job.
   */
  async getJobPodName(jobName: string): Promise<string | null> {
    const pods = await this.coreApi.listNamespacedPod({
      namespace: this.namespace,
      labelSelector: `job-name=${jobName}`,
    });
    return pods.items?.[0]?.metadata?.name ?? null;
  }

  // ── Shared: annotation patching ─────────────────────────────────────────────

  /**
   * Patch annotations on a specific pod. Pass null as value to remove a key.
   */
  async patchPodAnnotations(
    podName: string,
    annotations: Record<string, string | null>,
  ): Promise<void> {
    const patch: Record<string, string | null> = {};
    for (const [key, value] of Object.entries(annotations)) {
      patch[key] = value;
    }

    try {
      await this.objectApi.patch(
        {
          apiVersion: "v1",
          kind: "Pod",
          metadata: {
            name: podName,
            namespace: this.namespace,
            annotations: patch,
          },
        } as any,
        undefined,
        undefined,
        undefined,
        undefined,
        PatchStrategy.MergePatch,
      );
    } catch (err: unknown) {
      if (!this.isNotFoundError(err)) {
        logger.warn({ err, podName }, "Failed to patch pod annotations");
      }
    }
  }

  /**
   * Wait for a specific pod to reach Running state.
   */
  async waitForPodRunning(podName: string, timeoutMs = POD_READY_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    logger.info({ podName, timeoutMs }, "Waiting for pod to reach Running state");

    let lastPhase: string | undefined;
    while (Date.now() < deadline) {
      try {
        const pod = await this.coreApi.readNamespacedPodStatus({
          name: podName,
          namespace: this.namespace,
        });
        const phase = pod.status?.phase;
        if (phase !== lastPhase) {
          logger.info({ podName, phase, conditions: pod.status?.conditions }, "Pod phase changed");
          lastPhase = phase;
        }
        if (phase === "Running") {
          logger.info({ podName }, "Pod is Running");
          return;
        }
        if (phase === "Succeeded" || phase === "Failed") {
          logger.info({ podName, phase }, "Pod reached terminal state");
          return;
        }
      } catch (err: unknown) {
        // Pod may not exist yet (StatefulSet scaling up)
        if (!this.isNotFoundError(err)) {
          logger.error({ err, podName }, "Error reading pod status");
          throw err;
        }
        if (lastPhase !== "NotFound") {
          logger.info({ podName }, "Pod not found yet");
          lastPhase = "NotFound";
        }
      }

      await this.sleep(POD_READY_POLL_MS);
    }

    logger.error({ podName, timeoutMs }, "Timed out waiting for pod");
    throw new Error(
      `Timed out waiting for pod "${podName}" to reach Running state after ${timeoutMs / 1000}s`,
    );
  }

  // ── Private helpers ─────────────────────────────────────────────────────────

  private async ensureHeadlessService(
    name: string,
    _podLabels: Record<string, string>,
  ): Promise<void> {
    try {
      await this.coreApi.readNamespacedService({ name, namespace: this.namespace });
      return; // Already exists
    } catch (err: unknown) {
      if (!this.isNotFoundError(err)) throw err;
    }

    const svc = new V1Service();
    svc.apiVersion = "v1";
    svc.kind = "Service";
    svc.metadata = new V1ObjectMeta();
    svc.metadata.name = name;
    svc.metadata.namespace = this.namespace;
    svc.metadata.labels = {
      "managed-by": "optio",
      "optio.type": "repo-headless-svc",
    };

    const port = new V1ServicePort();
    port.port = 80;
    port.name = "http";

    const spec = new V1ServiceSpec();
    spec.clusterIP = "None";
    spec.selector = { "app.kubernetes.io/instance": name };
    spec.ports = [port];
    svc.spec = spec;

    try {
      await this.coreApi.createNamespacedService({ namespace: this.namespace, body: svc });
      logger.info({ name }, "Headless Service created");
    } catch (err: unknown) {
      // Another replica may have created it
      if (!this.isConflictError(err)) throw err;
    }
  }

  private buildPodTemplate(
    spec: ContainerSpec,
    instanceName: string,
    restartPolicy: "Always" | "Never",
    volumeLayout: AgentVolumeLayout = "separate",
  ): V1PodTemplateSpec {
    // Build container env
    const env: V1EnvVar[] = Object.entries(spec.env).map(([name, value]) => {
      const envVar = new V1EnvVar();
      envVar.name = name;
      envVar.value = value;
      return envVar;
    });

    // Build resources
    const resources = new V1ResourceRequirements();
    const limits: Record<string, string> = {};
    const requests: Record<string, string> = {};
    if (spec.cpuLimit) limits["cpu"] = spec.cpuLimit;
    if (spec.cpuRequest) requests["cpu"] = spec.cpuRequest;
    else if (spec.cpuLimit) requests["cpu"] = spec.cpuLimit;
    if (spec.memoryLimit) limits["memory"] = spec.memoryLimit;
    if (spec.memoryRequest) requests["memory"] = spec.memoryRequest;
    else if (spec.memoryLimit) requests["memory"] = spec.memoryLimit;
    if (Object.keys(limits).length) resources.limits = limits;
    if (Object.keys(requests).length) resources.requests = requests;

    // Build main container
    const container = new V1Container();
    container.name = "main";
    container.image = spec.image;
    container.imagePullPolicy = spec.imagePullPolicy ?? "IfNotPresent";
    container.command = spec.command;
    container.env = env;
    container.workingDir = spec.workDir;
    container.resources = resources;
    container.stdin = true;
    container.tty = true;
    if (spec.preStop?.length) {
      container.lifecycle = { preStop: { exec: { command: spec.preStop } } };
    }

    // Security context. Privileges that are only safe in a user namespace
    // are refused here for every caller (StatefulSets and Jobs alike).
    assertUserNamespaceForPrivileges(spec);
    const secCtx = new V1SecurityContext();
    const caps = new V1Capabilities();
    caps.drop = ["ALL"];
    if (spec.capabilities && spec.capabilities.length > 0) {
      validateWorkloadCapabilities(spec.capabilities);
      caps.add = spec.capabilities;
    }
    secCtx.capabilities = caps;
    secCtx.allowPrivilegeEscalation = false;
    if (spec.seccompProfile) {
      secCtx.seccompProfile = { type: spec.seccompProfile };
    } else {
      secCtx.seccompProfile = { type: "RuntimeDefault" };
    }
    if (spec.runAsUser !== undefined) {
      secCtx.runAsUser = spec.runAsUser;
    }
    if (spec.appArmorProfile) {
      secCtx.appArmorProfile = { type: spec.appArmorProfile };
    }
    container.securityContext = secCtx;

    // Build volumes and mounts
    const volumes: V1Volume[] = [];
    const volumeMounts: V1VolumeMount[] = [];

    if (spec.volumes) {
      for (let i = 0; i < spec.volumes.length; i++) {
        const v = spec.volumes[i];
        const volumeName = `vol-${i}`;
        const volume = new V1Volume();
        volume.name = volumeName;
        if (v.persistentVolumeClaim) {
          volume.persistentVolumeClaim = { claimName: v.persistentVolumeClaim };
        }
        volumes.push(volume);

        const mount = new V1VolumeMount();
        mount.name = volumeName;
        mount.mountPath = v.mountPath;
        mount.readOnly = v.readOnly ?? false;
        volumeMounts.push(mount);
      }
    }

    // Tmpfs mounts
    if (spec.tmpfsMounts) {
      for (let i = 0; i < spec.tmpfsMounts.length; i++) {
        const t = spec.tmpfsMounts[i];
        const volumeName = `tmpfs-${i}`;
        const volume = new V1Volume();
        volume.name = volumeName;
        const emptyDir = new V1EmptyDirVolumeSource();
        emptyDir.medium = "Memory";
        if (t.sizeLimit) emptyDir.sizeLimit = t.sizeLimit;
        volume.emptyDir = emptyDir;
        volumes.push(volume);

        const mount = new V1VolumeMount();
        mount.name = volumeName;
        mount.mountPath = t.mountPath;
        volumeMounts.push(mount);
      }
    }

    // Extra volume mounts for main container
    if (spec.extraVolumeMounts) {
      for (const evm of spec.extraVolumeMounts) {
        const mount = new V1VolumeMount();
        mount.name = evm.name;
        mount.mountPath = evm.mountPath;
        mount.subPath = evm.subPath;
        mount.readOnly = evm.readOnly ?? false;
        volumeMounts.push(mount);
      }
    }

    // For StatefulSets, mount the claims made from the volumeClaimTemplates
    if (restartPolicy === "Always") volumeMounts.push(...agentVolumeMounts(volumeLayout));

    container.volumeMounts = volumeMounts.length > 0 ? volumeMounts : undefined;

    // Extra volumes (emptyDir, configMap, etc.)
    if (spec.extraVolumes) {
      for (const ev of spec.extraVolumes) {
        volumes.push(ev.raw as V1Volume);
      }
    }

    // Build pod spec
    const podSpec = new V1PodSpec();
    podSpec.containers = [container];
    podSpec.restartPolicy = restartPolicy;
    podSpec.terminationGracePeriodSeconds =
      spec.terminationGracePeriodSeconds ?? TERMINATION_GRACE_PERIOD;
    podSpec.volumes = volumes.length > 0 ? volumes : undefined;

    if (spec.hostUsers === false) {
      podSpec.hostUsers = false;
    }
    if (spec.nodeSelector && Object.keys(spec.nodeSelector).length > 0) {
      podSpec.nodeSelector = spec.nodeSelector;
    }
    if (spec.tolerations && spec.tolerations.length > 0) {
      podSpec.tolerations = spec.tolerations as V1PodSpec["tolerations"];
    }
    // A sandboxed runtime such as gVisor or Kata (docs/agent-policy.md).
    if (spec.runtimeClassName) podSpec.runtimeClassName = spec.runtimeClassName;
    if (spec.serviceAccountName) {
      podSpec.serviceAccountName = spec.serviceAccountName;
    }

    // Never mount a Kubernetes API token into an agent pod. Agent pods may
    // run under the API's own ServiceAccount (OPTIO_SERVICE_ACCOUNT_NAME),
    // whose Role can read Secrets and exec into pods; an auto-mounted token
    // would hand that to untrusted agent code. serviceAccountName is kept so
    // cloud workload identity still works: GKE serves credentials from the
    // metadata server and EKS IRSA injects its own projected web-identity
    // token, neither of which depends on this automount.
    podSpec.automountServiceAccountToken = false;

    // Pod-level security context for StatefulSets — ensures PVC mounts are
    // writable by the agent user (UID/GID 1001). fsGroup sets the group owner
    // of all files in mounted volumes. UID 1001 matches the `agent` user
    // created in images/base.Dockerfile and owns /workspace in the image.
    if (restartPolicy === "Always") {
      const podSecCtx = new V1PodSecurityContext();
      podSecCtx.fsGroup = 1001;
      podSecCtx.runAsUser = spec.runAsUser ?? 1001;
      podSecCtx.runAsGroup = 1001;
      if (isRootlessEnabled() && spec.runAsUser === undefined) {
        podSecCtx.runAsNonRoot = true;
        // Let the kubelet/CSI driver fix volume ownership instead of the
        // root chown initContainer (which rootless clusters can't run).
        podSecCtx.fsGroupChangePolicy = "OnRootMismatch";
        podSecCtx.seccompProfile = { type: "RuntimeDefault" };
      }
      if (spec.seccompProfile) {
        podSecCtx.seccompProfile = { type: spec.seccompProfile };
      }
      podSpec.securityContext = podSecCtx;
    }

    // Sidecar containers
    if (spec.sidecarContainers && spec.sidecarContainers.length > 0) {
      for (const sc of spec.sidecarContainers) {
        podSpec.containers.push(sc.raw as V1Container);
      }
    }

    // Init containers
    const initContainers: V1Container[] = [];

    // For StatefulSets, prepend an initContainer that chowns the home PVC
    // mount to UID 1001 (the `agent` user in images/base.Dockerfile). This
    // is necessary because some storage classes (docker-desktop's hostpath,
    // GKE default) don't honor the pod's fsGroup setting, leaving the mount
    // root-owned and unwritable by the main container. Running chown as
    // root (UID 0) here is safe — it only touches the volume mount before
    // the main container starts.
    // Skipped in rootless mode: the chown requires root, and fsGroup +
    // OnRootMismatch (set above) handles PVC ownership there instead.
    if (restartPolicy === "Always" && !isRootlessEnabled()) {
      const permInit = new V1Container();
      permInit.name = "home-perm-fix";
      permInit.image = spec.image;
      permInit.imagePullPolicy = spec.imagePullPolicy ?? "IfNotPresent";
      permInit.command = [
        "sh",
        "-c",
        "chown -R 1001:1001 /home/agent /workspace && chmod 755 /home/agent /workspace",
      ];
      const initSec = new V1SecurityContext();
      initSec.runAsUser = 0;
      initSec.runAsGroup = 0;
      initSec.capabilities = new V1Capabilities();
      initSec.capabilities.drop = ["ALL"];
      initSec.capabilities.add = ["CHOWN", "FOWNER", "DAC_OVERRIDE"];
      permInit.securityContext = initSec;
      permInit.volumeMounts = agentVolumeMounts(volumeLayout);
      initContainers.push(permInit);
    }

    if (spec.initContainers && spec.initContainers.length > 0) {
      for (const ic of spec.initContainers) {
        initContainers.push(ic.raw as V1Container);
      }
    }
    if (initContainers.length > 0) {
      podSpec.initContainers = initContainers;
    }

    // Build labels for the template
    const templateLabels: Record<string, string> = {
      ...spec.labels,
      "app.kubernetes.io/managed-by": "optio",
      "app.kubernetes.io/instance": instanceName,
    };

    const template: V1PodTemplateSpec = {
      metadata: {
        labels: templateLabels,
        ...(spec.annotations && Object.keys(spec.annotations).length > 0
          ? { annotations: spec.annotations }
          : {}),
      },
      spec: podSpec,
    };

    return template;
  }

  private buildVolumeClaimTemplates(
    sizeGi?: string,
    storageClass?: string,
    layout: AgentVolumeLayout = "separate",
  ): V1PersistentVolumeClaim[] {
    const pvc = new V1PersistentVolumeClaim();
    pvc.metadata = new V1ObjectMeta();
    pvc.metadata.name = "home";
    pvc.metadata.labels = {
      "managed-by": "optio",
      "optio.type": "home-pvc",
    };

    const pvcSpec = new V1PersistentVolumeClaimSpec();
    pvcSpec.accessModes = ["ReadWriteOnce"];

    const resources = new V1VolumeResourceRequirements();
    resources.requests = { storage: sizeGi ?? "10Gi" };
    pvcSpec.resources = resources;

    if (storageClass) {
      pvcSpec.storageClassName = storageClass;
    }

    pvc.spec = pvcSpec;
    if (layout === "single") {
      pvc.metadata.name = SINGLE_VOLUME_NAME;
      pvc.metadata.labels["optio.type"] = "agent-data-pvc";
      return [pvc];
    }
    const workspace = structuredClone(pvc);
    workspace.metadata!.name = "workspace";
    workspace.metadata!.labels!["optio.type"] = "workspace-pvc";
    return [pvc, workspace];
  }

  private async waitForJobPod(jobName: string, timeoutMs = POD_READY_TIMEOUT_MS): Promise<string> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      // Workflow pods are labeled with `app.kubernetes.io/instance=${jobName}`
      // (set by our pod template builder). The standard K8s `job-name` label
      // isn't reliably added by the Job controller here, so we use the more
      // specific instance label we control.
      const pods = await this.coreApi.listNamespacedPod({
        namespace: this.namespace,
        labelSelector: `app.kubernetes.io/instance=${jobName}`,
      });

      if (pods.items && pods.items.length > 0) {
        const pod = pods.items[0];
        const podName = pod.metadata?.name;
        const phase = pod.status?.phase;

        if (podName && (phase === "Running" || phase === "Succeeded" || phase === "Failed")) {
          return podName;
        }
        if (podName && phase === "Pending") {
          // Pod exists but not ready yet, keep waiting
        }
      }

      await this.sleep(POD_READY_POLL_MS);
    }

    throw new Error(
      `Timed out waiting for Job "${jobName}" pod to be Running after ${timeoutMs / 1000}s`,
    );
  }

  private isNotFoundError(err: unknown): boolean {
    if (err && typeof err === "object") {
      if ("statusCode" in err && (err as { statusCode: number }).statusCode === 404) return true;
      if ("code" in err && (err as { code: number }).code === 404) return true;
      if (
        "response" in err &&
        err.response &&
        typeof err.response === "object" &&
        "httpStatusCode" in err.response &&
        (err.response as { httpStatusCode: number }).httpStatusCode === 404
      ) {
        return true;
      }
    }
    return false;
  }

  private isConflictError(err: unknown): boolean {
    if (err && typeof err === "object") {
      if ("statusCode" in err && (err as { statusCode: number }).statusCode === 409) return true;
      if ("code" in err && (err as { code: number }).code === 409) return true;
      if (
        "response" in err &&
        err.response &&
        typeof err.response === "object" &&
        "httpStatusCode" in err.response &&
        (err.response as { httpStatusCode: number }).httpStatusCode === 409
      ) {
        return true;
      }
    }
    return false;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/** Singleton instance, lazily initialized. */
let _manager: K8sWorkloadManager | null = null;

export function getWorkloadManager(): K8sWorkloadManager {
  if (!_manager) {
    _manager = new K8sWorkloadManager();
  }
  return _manager;
}

/** Whether the StatefulSet/Job workload mode is enabled. */
export function isStatefulSetEnabled(): boolean {
  return process.env.OPTIO_STATEFULSET_ENABLED !== "false";
}

/**
 * The parts of a pod template that decide what its pods may do: the user
 * namespace, the main container's security context, pod-level seccomp and
 * the init containers. Two templates with the same shape grant the same; a
 * StatefulSet whose shape differs from the desired one is rewritten.
 */
export function podSecurityShape(template: V1PodTemplateSpec | undefined): string {
  const podSpec = template?.spec;
  const sc = podSpec?.containers?.[0]?.securityContext;
  return JSON.stringify({
    hostUsers: podSpec?.hostUsers ?? null,
    runAsUser: sc?.runAsUser ?? null,
    caps: [...(sc?.capabilities?.add ?? [])].sort(),
    seccomp: sc?.seccompProfile?.type ?? null,
    appArmor: sc?.appArmorProfile?.type ?? null,
    podRunAsUser: podSpec?.securityContext?.runAsUser ?? null,
    podSeccomp: podSpec?.securityContext?.seccompProfile?.type ?? null,
    init: (podSpec?.initContainers ?? []).map((c) => c.name),
  });
}
