/**
 * The privileged Docker-in-Docker pod (uid 0, SYS_ADMIN, SYS_PTRACE,
 * NET_ADMIN, Unconfined seccomp / AppArmor) is safe only in a pod user
 * namespace. These pin the three checks that keep it there on the
 * StatefulSet path: the spec is refused without `hostUsers: false`, the
 * stored StatefulSet is read back before any pod of it exists (and deleted
 * if the API server dropped the field), and the pod's guard init container
 * refuses to start it in the node's user namespace.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { USER_NAMESPACE_GUARD_COMMAND, type ContainerSpec } from "@optio/shared";
import { K8sWorkloadManager, podSecurityShape } from "./k8s-workload-service.js";
import { dindPodFields, dindRepoPodFields, userNamespaceGuardContainer } from "./dind-pod.js";

function baseSpec(overrides: Partial<ContainerSpec> = {}): ContainerSpec {
  return {
    image: "optio-agent-dind:latest",
    command: ["/opt/optio/repo-init.sh"],
    env: {},
    workDir: "/workspace",
    labels: { "optio.type": "repo-pod" },
    ...overrides,
  };
}

const privilegedSpec = () => baseSpec(dindRepoPodFields("optio-agent-dind:latest", "Never", true));
const baseDindSpec = () => baseSpec(dindRepoPodFields("optio-agent-dind:latest", "Never", false));

function buildTemplate(spec: ContainerSpec) {
  const manager = Object.create(K8sWorkloadManager.prototype) as {
    buildPodTemplate: (spec: ContainerSpec, name: string, policy: "Always" | "Never") => any;
  };
  return manager.buildPodTemplate(spec, "repo-abc", "Always");
}

const notFound = () => Object.assign(new Error("not found"), { statusCode: 404 });

/** A manager whose StatefulSet API answers with what `stored` makes of the body. */
function managerWith(opts: {
  existing?: (body?: unknown) => unknown;
  stored: (body: any) => unknown;
}) {
  const apps = {
    readNamespacedStatefulSet: vi.fn(async () => {
      if (!opts.existing) throw notFound();
      return opts.existing();
    }),
    createNamespacedStatefulSet: vi.fn(async ({ body }: { body: any }) => opts.stored(body)),
    replaceNamespacedStatefulSet: vi.fn(async ({ body }: { body: any }) => opts.stored(body)),
    deleteNamespacedStatefulSet: vi.fn(async () => ({})),
  };
  const core = {
    readNamespacedService: vi.fn(async () => ({})),
    deleteNamespacedService: vi.fn(async () => ({})),
    readNamespacedPersistentVolumeClaim: vi.fn(async () => {
      throw notFound();
    }),
  };
  const manager = Object.create(K8sWorkloadManager.prototype) as K8sWorkloadManager;
  Object.assign(manager, { namespace: "optio", appsApi: apps, coreApi: core });
  return { manager, apps };
}

/** The API server without user namespaces: hostUsers is dropped on write. */
const dropHostUsers = (body: any) => {
  const copy = structuredClone(body);
  delete copy.spec.template.spec.hostUsers;
  return copy;
};
const keep = (body: any) => structuredClone(body);

describe("privileged DinD spec: refused without a user namespace", () => {
  it("buildPodTemplate refuses the privileged fields without hostUsers: false", () => {
    const fields = dindPodFields(true);
    expect(() => buildTemplate(baseSpec({ ...fields, hostUsers: undefined }))).toThrow(
      /without a user namespace/,
    );
    expect(() => buildTemplate(baseSpec({ capabilities: ["SYS_ADMIN"] }))).toThrow(
      "asks for SYS_ADMIN without a user namespace",
    );
    expect(() => buildTemplate(baseSpec({ runAsUser: 0 }))).toThrow(/runAsUser 0/);
  });

  it("puts the guard init container in the privileged template, and only there", () => {
    const privileged = buildTemplate(privilegedSpec());
    expect(privileged.spec.hostUsers).toBe(false);
    const names = privileged.spec.initContainers.map((c: { name: string }) => c.name);
    expect(names).toContain("userns-guard");
    const guard = privileged.spec.initContainers.find(
      (c: { name: string }) => c.name === "userns-guard",
    );
    expect(guard.image).toBe("optio-agent-dind:latest");
    expect(guard.securityContext).toMatchObject({
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
    });

    const base = buildTemplate(baseDindSpec());
    expect(base.spec.initContainers.map((c: { name: string }) => c.name)).not.toContain(
      "userns-guard",
    );
    expect(base.spec.containers[0].securityContext.capabilities.add).toEqual(["SYS_CHROOT"]);
  });

  it("the base and privileged templates differ in security shape", () => {
    expect(podSecurityShape(buildTemplate(privilegedSpec()))).not.toBe(
      podSecurityShape(buildTemplate(baseDindSpec())),
    );
    expect(podSecurityShape(buildTemplate(baseDindSpec()))).toBe(
      podSecurityShape(buildTemplate(baseDindSpec())),
    );
  });
});

describe("privileged DinD StatefulSet: read back before any pod exists", () => {
  it("creates it at zero replicas and returns once hostUsers: false was kept", async () => {
    const { manager, apps } = managerWith({ stored: keep });

    const result = await manager.ensureStatefulSet({
      name: "optio-repo-x",
      spec: privilegedSpec(),
    });

    const body = apps.createNamespacedStatefulSet.mock.calls[0][0].body;
    expect(body.spec.replicas).toBe(0);
    expect(result.replicas).toBe(0); // the caller scales it up afterwards
    expect(apps.deleteNamespacedStatefulSet).not.toHaveBeenCalled();
  });

  it("deletes it and fails when the API server dropped hostUsers", async () => {
    const { manager, apps } = managerWith({ stored: dropHostUsers });

    await expect(
      manager.ensureStatefulSet({ name: "optio-repo-x", spec: privilegedSpec() }),
    ).rejects.toThrow("does not honour pod user namespaces");

    expect(apps.createNamespacedStatefulSet.mock.calls[0][0].body.spec.replicas).toBe(0);
    expect(apps.deleteNamespacedStatefulSet).toHaveBeenCalledWith(
      expect.objectContaining({ name: "optio-repo-x" }),
    );
  });

  it("deletes it and fails when hostUsers came back true", async () => {
    const { manager, apps } = managerWith({
      stored: (body) => {
        const copy = structuredClone(body);
        copy.spec.template.spec.hostUsers = true;
        return copy;
      },
    });

    await expect(
      manager.ensureStatefulSet({ name: "optio-repo-x", spec: privilegedSpec() }),
    ).rejects.toThrow("got true");
    expect(apps.deleteNamespacedStatefulSet).toHaveBeenCalled();
  });

  it("rewrites an existing base-DinD StatefulSet and checks what was stored", async () => {
    let current: any;
    const seed = managerWith({ stored: (b) => (current = keep(b)) });
    await seed.manager.ensureStatefulSet({ name: "optio-repo-x", spec: baseDindSpec() });

    const { manager, apps } = managerWith({
      existing: () => structuredClone(current),
      stored: dropHostUsers,
    });

    await expect(
      manager.ensureStatefulSet({ name: "optio-repo-x", spec: privilegedSpec() }),
    ).rejects.toThrow("does not honour pod user namespaces");
    expect(apps.replaceNamespacedStatefulSet).toHaveBeenCalled();
    expect(apps.deleteNamespacedStatefulSet).toHaveBeenCalled();
  });

  it("rewrites a privileged StatefulSet back to the base spec when the gate goes off", async () => {
    let current: any;
    const seed = managerWith({ stored: (b) => (current = keep(b)) });
    await seed.manager.ensureStatefulSet({ name: "optio-repo-x", spec: privilegedSpec() });

    const { manager, apps } = managerWith({
      existing: () => structuredClone(current),
      stored: keep,
    });
    await manager.ensureStatefulSet({ name: "optio-repo-x", spec: baseDindSpec() });

    const replaced = apps.replaceNamespacedStatefulSet.mock.calls[0][0].body;
    const container = replaced.spec.template.spec.containers[0];
    expect(container.securityContext.capabilities.add).toEqual(["SYS_CHROOT"]);
    expect(container.securityContext.runAsUser).toBeUndefined();
  });

  it("leaves the base DinD StatefulSet as before: one replica, no read-back", async () => {
    const { manager, apps } = managerWith({ stored: dropHostUsers });

    const result = await manager.ensureStatefulSet({ name: "optio-repo-x", spec: baseDindSpec() });

    expect(result.replicas).toBe(1);
    expect(apps.deleteNamespacedStatefulSet).not.toHaveBeenCalled();
  });
});

describe("userns-guard init container", () => {
  const guard = userNamespaceGuardContainer("img");

  function runGuard(uidMap: string): number {
    const dir = mkdtempSync(join(tmpdir(), "userns-guard-"));
    try {
      const map = join(dir, "uid_map");
      writeFileSync(map, uidMap);
      const script = guard.command[2].replace("/proc/self/uid_map", map);
      try {
        execFileSync("/bin/sh", ["-c", script], { stdio: "pipe" });
        return 0;
      } catch (err) {
        return (err as { status: number }).status;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("is the shared guard command", () => {
    expect(guard.command).toEqual(USER_NAMESPACE_GUARD_COMMAND);
    expect(guard.command[2]).toContain("/proc/self/uid_map");
  });

  it("refuses the host user namespace (uid 0 is the node's uid 0)", () => {
    expect(runGuard("         0          0 4294967295\n")).toBe(1);
  });

  it("passes inside a pod user namespace", () => {
    expect(runGuard("         0 1879048192      65536\n")).toBe(0);
  });

  it("refuses when the map cannot be read", () => {
    expect(runGuard("")).toBe(1);
  });
});
