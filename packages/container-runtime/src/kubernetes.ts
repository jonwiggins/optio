import { stripTrailingSlashes } from "@optio/shared";
import {
  KubeConfig,
  CoreV1Api,
  Exec,
  Log,
  V1Pod,
  V1Namespace,
  V1ObjectMeta,
  V1PodSpec,
  V1Container,
  V1EnvVar,
  V1ResourceRequirements,
  V1Volume,
  V1VolumeMount as K8sVolumeMount,
  V1HostPathVolumeSource,
  V1PersistentVolumeClaimVolumeSource,
  V1SecurityContext,
  V1Capabilities,
  V1EmptyDirVolumeSource,
} from "@kubernetes/client-node";
import { Writable, PassThrough } from "node:stream";
import {
  assertStoredUserNamespace,
  assertUserNamespaceForPrivileges,
  describeError,
  parseIntEnv,
  type ContainerSpec,
  type ContainerHandle,
  type ContainerStatus,
  type ExecSession,
} from "@optio/shared";
import type {
  ContainerRuntime,
  LogOptions,
  ExecOptions,
  RunAttachInput,
  RunAttachment,
  RunKillInput,
  RunProbe,
  RunProbeInput,
  RunStartInput,
  RunStartResult,
  RunStdinInput,
} from "./types.js";
import { execRunProtocol } from "./run-protocol.js";

const CONTAINER_NAME = "main";
/**
 * How long a new pod may take to reach Running (scheduling, a node coming up,
 * the image pull). Same setting and default as the API's workload service
 * (`k8s-workload-service.ts`), read per call so a changed env applies.
 */
function podReadyTimeoutMs(): number {
  return parseIntEnv("OPTIO_POD_READY_TIMEOUT_MS", 300_000);
}
const POD_READY_POLL_MS = 1_000;

/**
 * Capabilities that are permitted to be added to container security contexts.
 * Any capability not in this set will be rejected during pod creation.
 * SYS_ADMIN and SYS_PTRACE (the privileged Docker-in-Docker pod's) are
 * accepted only in a pod with its own user namespace (`hostUsers: false`):
 * `assertUserNamespaceForPrivileges` refuses them anywhere else.
 */
export const ALLOWED_CAPABILITIES = new Set([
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

/**
 * Host path prefixes that are permitted for volume mounts.
 * Paths must start with one of these prefixes to be allowed.
 * An empty set means all host path mounts are rejected.
 */
export const ALLOWED_HOST_PATH_PREFIXES: readonly string[] = [];

export class KubernetesContainerRuntime implements ContainerRuntime {
  private kubeConfig: KubeConfig;
  private coreApi: CoreV1Api;
  private namespace: string;
  private namespaceEnsured = false;

  constructor(namespace: string = "optio") {
    this.namespace = namespace;
    this.kubeConfig = new KubeConfig();
    this.kubeConfig.loadFromDefault();
    this.coreApi = this.kubeConfig.makeApiClient(CoreV1Api);
  }

  async create(spec: ContainerSpec): Promise<ContainerHandle> {
    // uid 0, SYS_ADMIN / SYS_PTRACE and Unconfined profiles only ever go into
    // a pod with its own user namespace, and only if the API server keeps it.
    const needsUserNamespace = assertUserNamespaceForPrivileges(spec);
    await this.ensureNamespace();

    const podName =
      spec.name ??
      `optio-task-${spec.labels["taskId"] ?? spec.labels["task-id"] ?? crypto.randomUUID()}`;

    const env: V1EnvVar[] = Object.entries(spec.env).map(([name, value]) => {
      const envVar = new V1EnvVar();
      envVar.name = name;
      envVar.value = value;
      return envVar;
    });

    const resources = new V1ResourceRequirements();
    if (spec.cpuLimit || spec.memoryLimit || spec.cpuRequest || spec.memoryRequest) {
      const limits: Record<string, string> = {};
      const requests: Record<string, string> = {};
      if (spec.cpuLimit) {
        limits["cpu"] = spec.cpuLimit;
      }
      if (spec.cpuRequest) {
        requests["cpu"] = spec.cpuRequest;
      } else if (spec.cpuLimit) {
        requests["cpu"] = spec.cpuLimit;
      }
      if (spec.memoryLimit) {
        limits["memory"] = spec.memoryLimit;
      }
      if (spec.memoryRequest) {
        requests["memory"] = spec.memoryRequest;
      } else if (spec.memoryLimit) {
        requests["memory"] = spec.memoryLimit;
      }
      if (Object.keys(limits).length) resources.limits = limits;
      if (Object.keys(requests).length) resources.requests = requests;
    }

    const container = new V1Container();
    container.name = CONTAINER_NAME;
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

    // Build volumes and volume mounts
    const volumes: V1Volume[] = [];
    const volumeMounts: K8sVolumeMount[] = [];

    if (spec.volumes) {
      for (let i = 0; i < spec.volumes.length; i++) {
        const v = spec.volumes[i];
        const volumeName = `vol-${i}`;

        const volume = new V1Volume();
        volume.name = volumeName;

        if (v.hostPath) {
          this.validateHostPath(v.hostPath);
          const hostPath = new V1HostPathVolumeSource();
          hostPath.path = v.hostPath;
          volume.hostPath = hostPath;
        } else if (v.persistentVolumeClaim) {
          const pvc = new V1PersistentVolumeClaimVolumeSource();
          pvc.claimName = v.persistentVolumeClaim;
          volume.persistentVolumeClaim = pvc;
        }

        volumes.push(volume);

        const mount = new K8sVolumeMount();
        mount.name = volumeName;
        mount.mountPath = v.mountPath;
        mount.readOnly = v.readOnly ?? false;
        volumeMounts.push(mount);
      }
    }

    // Add tmpfs mounts (e.g. for Docker-in-Docker storage)
    if (spec.tmpfsMounts) {
      for (let i = 0; i < spec.tmpfsMounts.length; i++) {
        const t = spec.tmpfsMounts[i];
        const volumeName = `tmpfs-${i}`;

        const volume = new V1Volume();
        volume.name = volumeName;
        const emptyDir = new V1EmptyDirVolumeSource();
        emptyDir.medium = "Memory";
        if (t.sizeLimit) {
          emptyDir.sizeLimit = t.sizeLimit;
        }
        volume.emptyDir = emptyDir;
        volumes.push(volume);

        const mount = new K8sVolumeMount();
        mount.name = volumeName;
        mount.mountPath = t.mountPath;
        volumeMounts.push(mount);
      }
    }

    // Add extra volume mounts for the main container (e.g., CA certs from sidecar)
    if (spec.extraVolumeMounts) {
      for (const evm of spec.extraVolumeMounts) {
        const mount = new K8sVolumeMount();
        mount.name = evm.name;
        mount.mountPath = evm.mountPath;
        mount.subPath = evm.subPath;
        mount.readOnly = evm.readOnly ?? false;
        volumeMounts.push(mount);
      }
    }

    // Set security context — always drop ALL capabilities, then selectively add
    // only those that pass the allowlist check.
    {
      const secCtx = new V1SecurityContext();
      const caps = new V1Capabilities();
      caps.drop = ["ALL"];

      if (spec.capabilities && spec.capabilities.length > 0) {
        this.validateCapabilities(spec.capabilities);
        caps.add = spec.capabilities;
      }

      secCtx.capabilities = caps;
      secCtx.allowPrivilegeEscalation = false;
      secCtx.seccompProfile = { type: spec.seccompProfile ?? "RuntimeDefault" };
      if (spec.runAsUser !== undefined) {
        secCtx.runAsUser = spec.runAsUser;
      }
      if (spec.appArmorProfile) {
        secCtx.appArmorProfile = { type: spec.appArmorProfile };
      }
      container.securityContext = secCtx;
    }

    container.volumeMounts = volumeMounts.length > 0 ? volumeMounts : undefined;

    // Add extra volumes (emptyDir, configMap, etc.)
    if (spec.extraVolumes) {
      for (const ev of spec.extraVolumes) {
        volumes.push(ev.raw as V1Volume);
      }
    }

    const podSpec = new V1PodSpec();
    podSpec.containers = [container];

    // Add sidecar containers
    if (spec.sidecarContainers && spec.sidecarContainers.length > 0) {
      for (const sc of spec.sidecarContainers) {
        podSpec.containers.push(sc.raw as V1Container);
      }
    }

    // Add init containers
    if (spec.initContainers && spec.initContainers.length > 0) {
      podSpec.initContainers = spec.initContainers.map((ic) => ic.raw as V1Container);
    }

    podSpec.restartPolicy = "Never";
    podSpec.volumes = volumes.length > 0 ? volumes : undefined;

    // Never mount a Kubernetes API token into an agent pod. Agent pods may
    // run under the API's own ServiceAccount (OPTIO_SERVICE_ACCOUNT_NAME),
    // whose Role can read Secrets and exec into pods; an auto-mounted token
    // would hand that to untrusted agent code. serviceAccountName is kept so
    // cloud workload identity still works: GKE serves credentials from the
    // metadata server and EKS IRSA injects its own projected web-identity
    // token, neither of which depends on this automount.
    podSpec.automountServiceAccountToken = false;

    if (spec.terminationGracePeriodSeconds !== undefined) {
      podSpec.terminationGracePeriodSeconds = spec.terminationGracePeriodSeconds;
    }

    // User namespace isolation (K8s 1.33+)
    if (spec.hostUsers === false) {
      podSpec.hostUsers = false;
    }

    // Node scheduling constraints (e.g. pin agent pods to a dedicated node pool)
    if (spec.nodeSelector && Object.keys(spec.nodeSelector).length > 0) {
      podSpec.nodeSelector = spec.nodeSelector;
    }
    if (spec.tolerations && spec.tolerations.length > 0) {
      podSpec.tolerations = spec.tolerations as V1PodSpec["tolerations"];
    }
    // A sandboxed runtime such as gVisor or Kata (docs/agent-policy.md).
    if (spec.runtimeClassName) podSpec.runtimeClassName = spec.runtimeClassName;
    // Workload identity (GKE / EKS IRSA). The token itself is never mounted.
    if (spec.serviceAccountName) {
      podSpec.serviceAccountName = spec.serviceAccountName;
    }

    const metadata = new V1ObjectMeta();
    metadata.name = podName;
    metadata.namespace = this.namespace;
    metadata.labels = {
      ...spec.labels,
      "app.kubernetes.io/managed-by": "optio",
    };
    if (spec.annotations && Object.keys(spec.annotations).length > 0) {
      metadata.annotations = spec.annotations;
    }

    const pod = new V1Pod();
    pod.apiVersion = "v1";
    pod.kind = "Pod";
    pod.metadata = metadata;
    pod.spec = podSpec;

    const created = await this.coreApi.createNamespacedPod({
      namespace: this.namespace,
      body: pod,
    });

    const uid = created.metadata?.uid ?? podName;

    // The create response is the object as stored. An API server without
    // user namespaces drops hostUsers silently; such a pod would run its
    // privileges as root on the node, so it is deleted before it is used.
    // (Its userns-guard init container keeps the main container from
    // starting meanwhile, and catches a kubelet that ignores the field.)
    if (needsUserNamespace) {
      try {
        assertStoredUserNamespace(created.spec, `Pod "${podName}"`);
      } catch (err) {
        await this.destroy({ id: uid, name: podName }).catch(() => {});
        throw err;
      }
    }

    // Wait for the pod to reach Running state
    await this.waitForPodRunning(podName);

    return {
      id: uid,
      name: podName,
    };
  }

  async status(handle: ContainerHandle): Promise<ContainerStatus> {
    const pod = await this.coreApi.readNamespacedPodStatus({
      name: handle.name,
      namespace: this.namespace,
    });

    const phase = pod.status?.phase ?? "Unknown";
    const containerStatus =
      pod.status?.containerStatuses?.find((c) => c.name === CONTAINER_NAME) ??
      pod.status?.containerStatuses?.[0];
    const state = containerStatus?.state;

    let mappedState: ContainerStatus["state"];
    switch (phase) {
      case "Pending":
        mappedState = "pending";
        break;
      case "Running":
        mappedState = "running";
        break;
      case "Succeeded":
        mappedState = "succeeded";
        break;
      case "Failed":
        mappedState = "failed";
        break;
      default:
        mappedState = "unknown";
        break;
    }
    if (phase === "Running" && containerStatus) {
      if (state?.running) {
        mappedState = "running";
      } else if (state?.terminated) {
        mappedState = state.terminated.exitCode === 0 ? "succeeded" : "failed";
      } else {
        mappedState = "pending";
      }
    }

    let exitCode: number | undefined;
    let startedAt: Date | undefined;
    let finishedAt: Date | undefined;
    let reason: string | undefined;

    if (state?.terminated) {
      exitCode = state.terminated.exitCode;
      startedAt = state.terminated.startedAt ? new Date(state.terminated.startedAt) : undefined;
      finishedAt = state.terminated.finishedAt ? new Date(state.terminated.finishedAt) : undefined;
      reason = state.terminated.reason ?? state.terminated.message ?? undefined;
    } else if (state?.running) {
      startedAt = state.running.startedAt ? new Date(state.running.startedAt) : undefined;
    } else if (state?.waiting) {
      reason = state.waiting.reason ?? state.waiting.message ?? undefined;
    }

    // Also check pod-level start time as fallback
    if (!startedAt && pod.status?.startTime) {
      startedAt = new Date(pod.status.startTime);
    }

    // Also check pod-level reason/message as fallback
    if (!reason) {
      reason = pod.status?.reason ?? pod.status?.message ?? undefined;
    }

    return {
      state: mappedState,
      exitCode,
      startedAt,
      finishedAt,
      reason,
    };
  }

  async *logs(handle: ContainerHandle, opts?: LogOptions): AsyncIterable<string> {
    if (opts?.follow) {
      yield* this.followLogs(handle, opts);
    } else {
      const sinceSeconds = opts?.since
        ? Math.max(1, Math.floor((Date.now() - opts.since.getTime()) / 1000))
        : undefined;

      const text = await this.coreApi.readNamespacedPodLog({
        name: handle.name,
        namespace: this.namespace,
        container: CONTAINER_NAME,
        follow: false,
        sinceSeconds,
        tailLines: opts?.tail,
        timestamps: true,
      });

      for (const line of text.split("\n")) {
        if (line.trim()) yield line;
      }
    }
  }

  async exec(handle: ContainerHandle, command: string[], opts?: ExecOptions): Promise<ExecSession> {
    const k8sExec = new Exec(this.kubeConfig);
    const tty = opts?.tty ?? true;

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdinStream = new PassThrough();

    let ws: Awaited<ReturnType<Exec["exec"]>>;
    try {
      ws = await k8sExec.exec(
        this.namespace,
        handle.name,
        CONTAINER_NAME,
        command,
        stdout,
        stderr,
        stdinStream,
        tty,
      );
    } catch (err: unknown) {
      // The client rejects with the WebSocket's ErrorEvent, not an Error,
      // which stringifies to "[object Object]". Say which pod and why: a
      // 500 here usually means the container is not running (crash loop).
      throw new Error(`exec into pod "${handle.name}" failed: ${describeError(err)}`);
    }

    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        stdinStream.write(chunk, callback);
      },
      // Propagate `.end()` to the underlying k8s exec stdin stream so that
      // callers can signal EOF to the in-container process (e.g. claude with
      // --input-format stream-json exits cleanly only after stdin closes).
      final(callback) {
        stdinStream.end();
        callback();
      },
    });

    return {
      stdin,
      stdout,
      stderr,
      resize(cols: number, rows: number) {
        // Send a resize message on channel 4 (RESIZE channel in K8s exec protocol).
        // The resize message format is JSON: {"Width": cols, "Height": rows}
        const resizeMsg = JSON.stringify({ Width: cols, Height: rows });
        const buf = Buffer.alloc(1 + Buffer.byteLength(resizeMsg));
        buf.writeUInt8(4, 0); // channel 4 = resize
        buf.write(resizeMsg, 1);
        try {
          ws.send(buf);
        } catch {
          // WebSocket may already be closed
        }
      },
      close() {
        try {
          stdinStream.end();
          ws.close();
        } catch {
          // Ignore errors on close
        }
        stdout.end();
        stderr.end();
      },
    };
  }

  // The run protocol (run-protocol.ts), as short execs into the pod.

  startRun(handle: ContainerHandle, input: RunStartInput): Promise<RunStartResult> {
    return execRunProtocol.startRun(this, handle, input);
  }

  attachRun(handle: ContainerHandle, input: RunAttachInput): Promise<RunAttachment> {
    return execRunProtocol.attachRun(this, handle, input);
  }

  deliverStdin(handle: ContainerHandle, input: RunStdinInput): Promise<void> {
    return execRunProtocol.deliverStdin(this, handle, input);
  }

  killRun(handle: ContainerHandle, input: RunKillInput): Promise<boolean> {
    return execRunProtocol.killRun(this, handle, input);
  }

  probeRun(handle: ContainerHandle, input: RunProbeInput): Promise<RunProbe | null> {
    return execRunProtocol.probeRun(this, handle, input);
  }

  async destroy(handle: ContainerHandle): Promise<void> {
    try {
      await this.coreApi.deleteNamespacedPod({
        name: handle.name,
        namespace: this.namespace,
        gracePeriodSeconds: 10,
      });
    } catch (err: unknown) {
      // If the pod is already gone (404), that is fine
      if (!this.isNotFoundError(err)) {
        throw err;
      }
    }
  }

  async ping(): Promise<boolean> {
    try {
      await this.coreApi.listNamespacedPod({ namespace: this.namespace, limit: 1 });
      return true;
    } catch (err: unknown) {
      // 403 Forbidden means the K8s API is reachable but we lack permission
      // (e.g. no ClusterRole). The runtime is still available.
      if (this.isForbiddenError(err)) {
        return true;
      }
      return false;
    }
  }

  // ---- Private helpers ----

  /**
   * Validate that all requested capabilities are in the allowlist.
   * Throws if any capability is not permitted.
   */
  private validateCapabilities(capabilities: string[]): void {
    const disallowed = capabilities.filter((cap) => !ALLOWED_CAPABILITIES.has(cap));
    if (disallowed.length > 0) {
      throw new Error(
        `Disallowed container capabilities requested: ${disallowed.join(", ")}. ` +
          `Allowed capabilities: ${[...ALLOWED_CAPABILITIES].join(", ")}`,
      );
    }
  }

  /**
   * Validate that a host path is permitted by the allowlist.
   * Throws if the path is not under any allowed prefix.
   */
  private validateHostPath(path: string): void {
    const normalizedPath = stripTrailingSlashes(path);
    const allowed = ALLOWED_HOST_PATH_PREFIXES.some(
      (prefix) => normalizedPath === prefix || normalizedPath.startsWith(prefix + "/"),
    );
    if (!allowed) {
      throw new Error(
        `Host path volume mount "${path}" is not permitted. ` +
          (ALLOWED_HOST_PATH_PREFIXES.length > 0
            ? `Allowed host path prefixes: ${ALLOWED_HOST_PATH_PREFIXES.join(", ")}`
            : `Host path mounts are disabled. Use persistentVolumeClaim volumes instead.`),
      );
    }
  }

  private async ensureNamespace(): Promise<void> {
    if (this.namespaceEnsured) return;

    try {
      await this.coreApi.readNamespace({ name: this.namespace });
      this.namespaceEnsured = true;
      return;
    } catch (err: unknown) {
      // 403 Forbidden means we lack cluster-level namespace read permission
      // (no ClusterRole). Since the pod is already running in this namespace,
      // it must exist — skip namespace creation and cache the result.
      if (this.isForbiddenError(err)) {
        this.namespaceEnsured = true;
        return;
      }
      if (!this.isNotFoundError(err)) {
        throw err;
      }
    }

    // Namespace doesn't exist — create it
    const ns = new V1Namespace();
    ns.apiVersion = "v1";
    ns.kind = "Namespace";
    const metadata = new V1ObjectMeta();
    metadata.name = this.namespace;
    metadata.labels = { "app.kubernetes.io/managed-by": "optio" };
    ns.metadata = metadata;

    try {
      await this.coreApi.createNamespace({ body: ns });
    } catch (err: unknown) {
      // Another process may have created it concurrently (409 Conflict)
      if (!this.isConflictError(err)) {
        throw err;
      }
    }

    this.namespaceEnsured = true;
  }

  /**
   * Reasons that indicate the pod will never start successfully.
   * When detected, we fail immediately instead of waiting for the full timeout.
   */
  private static readonly TERMINAL_CONTAINER_REASONS = new Set([
    "ErrImageNeverPull",
    "InvalidImageName",
  ]);

  private async waitForPodRunning(podName: string): Promise<void> {
    const timeoutMs = podReadyTimeoutMs();
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const pod = await this.coreApi.readNamespacedPodStatus({
        name: podName,
        namespace: this.namespace,
      });

      const phase = pod.status?.phase;

      if (phase === "Running") {
        return;
      }

      if (phase === "Succeeded" || phase === "Failed") {
        // Pod already terminated — still return; the caller can check status
        return;
      }

      // Check container statuses for unrecoverable errors (e.g. image not
      // available locally with imagePullPolicy=Never). Waiting for the full
      // timeout is pointless — these will never self-resolve.
      const terminalReason = this.getTerminalContainerReason(pod);
      if (terminalReason) {
        throw new Error(`Pod "${podName}" failed with unrecoverable error: ${terminalReason}`);
      }

      await this.sleep(POD_READY_POLL_MS);
    }

    throw new Error(
      `Timed out waiting for pod "${podName}" to reach Running state after ${timeoutMs / 1000}s`,
    );
  }

  /**
   * Inspect all container statuses (init + regular) for a waiting reason that
   * is known to be unrecoverable. Returns the reason string if found, or
   * undefined if the pod might still recover.
   */
  private getTerminalContainerReason(pod: V1Pod): string | undefined {
    const allStatuses = [
      ...(pod.status?.containerStatuses ?? []),
      ...(pod.status?.initContainerStatuses ?? []),
    ];
    for (const cs of allStatuses) {
      const reason = cs.state?.waiting?.reason;
      if (reason && KubernetesContainerRuntime.TERMINAL_CONTAINER_REASONS.has(reason)) {
        const message = cs.state?.waiting?.message;
        return message ? `${reason}: ${message}` : reason;
      }
    }
    return undefined;
  }

  private async *followLogs(handle: ContainerHandle, opts?: LogOptions): AsyncGenerator<string> {
    const log = new Log(this.kubeConfig);
    const lineStream = new PassThrough({ encoding: "utf-8" });

    const sinceSeconds = opts?.since
      ? Math.max(1, Math.floor((Date.now() - opts.since.getTime()) / 1000))
      : undefined;

    const abortController = await log.log(this.namespace, handle.name, CONTAINER_NAME, lineStream, {
      follow: true,
      sinceSeconds,
      tailLines: opts?.tail,
      timestamps: true,
    });

    try {
      let buffer = "";
      for await (const chunk of lineStream) {
        buffer += typeof chunk === "string" ? chunk : (chunk as Buffer).toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) yield line;
        }
      }
      if (buffer.trim()) yield buffer;
    } finally {
      abortController.abort();
    }
  }

  private isNotFoundError(err: unknown): boolean {
    if (err && typeof err === "object") {
      // The generated client throws HttpError with statusCode or response.httpStatusCode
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

  private isForbiddenError(err: unknown): boolean {
    if (err && typeof err === "object") {
      if ("statusCode" in err && (err as { statusCode: number }).statusCode === 403) return true;
      if ("code" in err && (err as { code: number }).code === 403) return true;
      if (
        "response" in err &&
        err.response &&
        typeof err.response === "object" &&
        "httpStatusCode" in err.response &&
        (err.response as { httpStatusCode: number }).httpStatusCode === 403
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
