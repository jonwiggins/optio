import { afterEach, describe, expect, it } from "vitest";
import type { ContainerSpec } from "@optio/shared";
import {
  K8sWorkloadManager,
  WORKLOAD_ALLOWED_CAPABILITIES,
  validateWorkloadCapabilities,
} from "./k8s-workload-service.js";

function baseSpec(overrides: Partial<ContainerSpec> = {}): ContainerSpec {
  return {
    image: "optio-agent:latest",
    command: ["/opt/optio/repo-init.sh"],
    env: {},
    workDir: "/workspace",
    labels: { "optio.type": "repo-pod" },
    ...overrides,
  };
}

function buildTemplate(spec: ContainerSpec, restartPolicy: "Always" | "Never" = "Always") {
  const manager = Object.create(K8sWorkloadManager.prototype) as {
    buildPodTemplate: (
      spec: ContainerSpec,
      instanceName: string,
      restartPolicy: "Always" | "Never",
    ) => unknown;
  };
  return manager.buildPodTemplate(spec, "repo-abc", restartPolicy) as any;
}

describe("K8sWorkloadManager security context", () => {
  it("drops capabilities and disables privilege escalation by default", () => {
    const template = buildTemplate(baseSpec());
    const container = template.spec.containers[0];

    expect(container.securityContext.capabilities).toEqual({ drop: ["ALL"] });
    expect(container.securityContext.allowPrivilegeEscalation).toBe(false);
    expect(container.securityContext.seccompProfile).toEqual({ type: "RuntimeDefault" });
  });

  it("allows only capabilities from the workload allowlist", () => {
    const template = buildTemplate(baseSpec({ capabilities: ["SYS_CHROOT"] }));
    const container = template.spec.containers[0];

    expect(container.securityContext.capabilities).toEqual({
      drop: ["ALL"],
      add: ["SYS_CHROOT"],
    });
  });

  it("rejects disallowed capabilities", () => {
    expect(() => buildTemplate(baseSpec({ capabilities: ["SYS_TIME"] }))).toThrow(
      "Disallowed container capabilities requested: SYS_TIME",
    );
  });

  it("keeps the workload allowlist aligned with Docker-in-Docker needs", () => {
    expect(WORKLOAD_ALLOWED_CAPABILITIES.has("SYS_CHROOT")).toBe(true);
    expect(WORKLOAD_ALLOWED_CAPABILITIES.has("SYS_ADMIN")).toBe(true);
    expect(WORKLOAD_ALLOWED_CAPABILITIES.has("SYS_PTRACE")).toBe(true);
    expect(() => validateWorkloadCapabilities(["SYS_CHROOT"])).not.toThrow();
    expect(() => validateWorkloadCapabilities(["SYS_ADMIN", "SYS_PTRACE"])).not.toThrow();
  });
});

describe("rootless mode (OPTIO_ROOTLESS, issue #532)", () => {
  afterEach(() => {
    delete process.env.OPTIO_ROOTLESS;
  });

  it("default mode keeps the root chown initContainer on StatefulSet pods", () => {
    const template = buildTemplate(baseSpec(), "Always");

    const initNames = (template.spec.initContainers ?? []).map((c: { name: string }) => c.name);
    expect(initNames).toContain("home-perm-fix");
    expect(template.spec.securityContext.runAsNonRoot).toBeUndefined();
    expect(template.spec.securityContext.fsGroupChangePolicy).toBeUndefined();
  });

  it("rootless mode omits the initContainer and hardens the pod security context", () => {
    process.env.OPTIO_ROOTLESS = "true";
    const template = buildTemplate(baseSpec(), "Always");

    const initNames = (template.spec.initContainers ?? []).map((c: { name: string }) => c.name);
    expect(initNames).not.toContain("home-perm-fix");
    expect(template.spec.securityContext).toMatchObject({
      fsGroup: 1001,
      runAsUser: 1001,
      runAsGroup: 1001,
      runAsNonRoot: true,
      fsGroupChangePolicy: "OnRootMismatch",
      seccompProfile: { type: "RuntimeDefault" },
    });
    // No root container remains anywhere in the pod
    for (const c of [...(template.spec.initContainers ?? []), ...template.spec.containers]) {
      expect(c.securityContext?.runAsUser).not.toBe(0);
    }
  });

  it("rootless mode still passes caller-supplied initContainers through", () => {
    process.env.OPTIO_ROOTLESS = "true";
    const template = buildTemplate(
      baseSpec({
        initContainers: [{ raw: { name: "custom-init", image: "busybox" } }],
      }),
      "Always",
    );
    const initNames = (template.spec.initContainers ?? []).map((c: { name: string }) => c.name);
    expect(initNames).toEqual(["custom-init"]);
  });
});

describe("service account token", () => {
  it("never auto-mounts the API token but keeps the ServiceAccount for workload identity", () => {
    const template = buildTemplate(baseSpec({ serviceAccountName: "optio" }));
    expect(template.spec.automountServiceAccountToken).toBe(false);
    expect(template.spec.serviceAccountName).toBe("optio");
  });

  it("disables the automount without a ServiceAccount too", () => {
    const template = buildTemplate(baseSpec(), "Never");
    expect(template.spec.automountServiceAccountToken).toBe(false);
  });
});

describe("statefulSetGone (issue #835)", () => {
  function managerReading(read: () => Promise<unknown>) {
    const manager = Object.create(K8sWorkloadManager.prototype) as K8sWorkloadManager;
    Object.assign(manager, {
      namespace: "optio",
      appsApi: { readNamespacedStatefulSet: read },
    });
    return manager;
  }
  const apiError = (fields: Record<string, unknown>) =>
    Object.assign(new Error("HTTP-Code: " + JSON.stringify(fields)), fields);

  it("is false while the StatefulSet exists, whatever its pods are doing", async () => {
    const manager = managerReading(async () => ({
      spec: { replicas: 1 },
      status: { readyReplicas: 0 },
    }));
    await expect(manager.statefulSetGone("optio-repo-abc")).resolves.toBe(false);
  });

  it("is true only for the cluster's 404, in each shape the client reports it", async () => {
    for (const notFound of [
      { code: 404 },
      { statusCode: 404 },
      { response: { httpStatusCode: 404 } },
    ]) {
      const manager = managerReading(async () => {
        throw apiError(notFound);
      });
      await expect(manager.statefulSetGone("optio-repo-abc")).resolves.toBe(true);
    }
  });

  it("throws on anything else: an outage or a refusal says nothing about the object", async () => {
    for (const other of [
      { code: 500 },
      { code: 503 },
      { code: 403 },
      { code: 401 },
      { code: 429 },
      { code: "ETIMEDOUT" },
      { code: "ECONNREFUSED" },
      {},
    ]) {
      const failure = apiError(other);
      const manager = managerReading(async () => {
        throw failure;
      });
      await expect(manager.statefulSetGone("optio-repo-abc")).rejects.toBe(failure);
    }
  });
});
