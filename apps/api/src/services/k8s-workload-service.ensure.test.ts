import { describe, expect, it } from "vitest";
import type { ContainerSpec } from "@optio/shared";
import { K8sWorkloadManager } from "./k8s-workload-service.js";

function spec(overrides: Partial<ContainerSpec> = {}): ContainerSpec {
  return {
    image: "optio-agent:latest",
    command: ["/opt/optio/repo-init.sh"],
    env: { A: "1" },
    workDir: "/workspace",
    labels: { "optio.type": "repo-pod", "optio.instance-index": "0" },
    ...overrides,
  };
}

const status = (code: number, message: string) => Object.assign(new Error(message), { code });

function fakeCluster() {
  const state = {
    sts: null as any,
    readNotFoundOnce: false,
    replaces: [] as any[],
    creates: [] as any[],
    beforeReplace: null as null | (() => Promise<void>),
  };
  const appsApi = {
    readNamespacedStatefulSet: async () => {
      if (state.readNotFoundOnce) {
        state.readNotFoundOnce = false;
        throw status(404, "statefulsets not found");
      }
      if (!state.sts) throw status(404, "statefulsets not found");
      return structuredClone(state.sts);
    },
    createNamespacedStatefulSet: async ({ body }: { body: any }) => {
      if (state.sts) throw status(409, "statefulsets already exists");
      const stored = structuredClone(body);
      stored.metadata ??= {};
      stored.metadata.resourceVersion ??= "1";
      state.sts = stored;
      state.creates.push(structuredClone(stored));
      return structuredClone(stored);
    },
    replaceNamespacedStatefulSet: async ({ body }: { body: any }) => {
      if (state.beforeReplace) {
        const hook = state.beforeReplace;
        state.beforeReplace = null;
        await hook();
      }
      if (!state.sts) throw status(404, "statefulsets not found");
      if (body.metadata?.resourceVersion !== state.sts.metadata.resourceVersion) {
        throw status(409, "optimistic concurrency conflict");
      }
      const stored = structuredClone(body);
      stored.metadata.resourceVersion = String(
        Number(state.sts.metadata.resourceVersion ?? "1") + 1,
      );
      state.sts = stored;
      state.replaces.push(structuredClone(body));
      return structuredClone(stored);
    },
    deleteNamespacedStatefulSet: async () => {
      state.sts = null;
    },
  };
  const coreApi = {
    readNamespacedService: async () => ({ metadata: { name: "svc" } }),
    createNamespacedService: async () => ({}),
    deleteNamespacedService: async () => ({}),
  };
  const manager = Object.create(K8sWorkloadManager.prototype) as K8sWorkloadManager;
  Object.assign(manager, { namespace: "optio", appsApi, coreApi });
  return { state, manager };
}

describe("K8sWorkloadManager.ensureStatefulSet reconciliation", () => {
  it("does not replace a shared StatefulSet just because the row annotation or ordinal label differs", async () => {
    const cluster = fakeCluster();
    await cluster.manager.ensureStatefulSet({
      name: "optio-repo-shared",
      spec: spec({ annotations: { "optio.row-id": "row-a" } }),
    });
    expect(cluster.state.replaces).toHaveLength(0);

    const result = await cluster.manager.ensureStatefulSet({
      name: "optio-repo-shared",
      spec: spec({
        annotations: { "optio.row-id": "row-b" },
        labels: { "optio.type": "repo-pod", "optio.instance-index": "1" },
      }),
    });

    expect(result.replicas).toBe(1);
    expect(cluster.state.replaces).toHaveLength(0);
    expect(cluster.state.sts.spec.template.metadata.annotations).toEqual({
      "optio.row-id": "row-a",
    });
  });

  it("retries a replace conflict against the latest resourceVersion and keeps a concurrent scale", async () => {
    const cluster = fakeCluster();
    await cluster.manager.ensureStatefulSet({ name: "optio-repo-env", spec: spec() });
    cluster.state.beforeReplace = async () => {
      // Another writer scaled the StatefulSet between our read and replace.
      cluster.state.sts.spec.replicas = 3;
      cluster.state.sts.metadata.resourceVersion = "2";
    };

    const result = await cluster.manager.ensureStatefulSet({
      name: "optio-repo-env",
      spec: spec({ env: { A: "2" } }),
    });

    expect(result.replicas).toBe(3);
    expect(cluster.state.sts.spec.replicas).toBe(3);
    expect(cluster.state.replaces).toHaveLength(1);
    expect(cluster.state.replaces[0].metadata.resourceVersion).toBe("2");
    expect(
      cluster.state.sts.spec.template.spec.containers[0].env.find(
        (e: { name: string; value: string }) => e.name === "A",
      )?.value,
    ).toBe("2");
  });

  it("signals workloadEnsured when a create error happened after the StatefulSet was stored", async () => {
    const cluster = fakeCluster();
    const apps = (
      cluster.manager as unknown as {
        appsApi: { createNamespacedStatefulSet: (args: { body: any }) => Promise<any> };
      }
    ).appsApi;
    const originalCreate = apps.createNamespacedStatefulSet;
    apps.createNamespacedStatefulSet = async (args) => {
      await originalCreate(args);
      throw new Error("connection reset after apply");
    };

    let caught: unknown;
    try {
      await cluster.manager.ensureStatefulSet({ name: "optio-repo-saved", spec: spec() });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("connection reset after apply");
    expect((caught as { workloadEnsured?: boolean }).workloadEnsured).toBe(true);
  });

  it("keeps the original create error when it cannot carry workloadEnsured", async () => {
    const cluster = fakeCluster();
    const apps = (
      cluster.manager as unknown as {
        appsApi: { createNamespacedStatefulSet: (args: { body: any }) => Promise<any> };
      }
    ).appsApi;
    const originalCreate = apps.createNamespacedStatefulSet;
    const locked = new Error("connection reset after apply");
    Object.defineProperty(locked, "workloadEnsured", { value: false, writable: false });
    apps.createNamespacedStatefulSet = async (args) => {
      await originalCreate(args);
      throw locked;
    };

    let caught: unknown;
    try {
      await cluster.manager.ensureStatefulSet({ name: "optio-repo-saved-locked", spec: spec() });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(locked);
    expect((caught as { workloadEnsured?: boolean }).workloadEnsured).toBe(false);
  });

  it("does not mark workloadEnsured when the read-back shows a stale template", async () => {
    const cluster = fakeCluster();
    const apps = (
      cluster.manager as unknown as {
        appsApi: { createNamespacedStatefulSet: (args: { body: any }) => Promise<any> };
      }
    ).appsApi;
    const originalCreate = apps.createNamespacedStatefulSet;
    apps.createNamespacedStatefulSet = async (args) => {
      await originalCreate(args);
      cluster.state.sts.spec.template.spec.containers[0].env = [{ name: "A", value: "stale" }];
      throw new Error("connection reset after apply");
    };

    let caught: unknown;
    try {
      await cluster.manager.ensureStatefulSet({ name: "optio-repo-stale", spec: spec() });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("connection reset after apply");
    expect((caught as { workloadEnsured?: boolean }).workloadEnsured).not.toBe(true);
  });

  it("stops retrying a replace conflict after the retry limit", async () => {
    const cluster = fakeCluster();
    await cluster.manager.ensureStatefulSet({ name: "optio-repo-conflict", spec: spec() });
    const apps = (
      cluster.manager as unknown as {
        appsApi: {
          replaceNamespacedStatefulSet: (args: { body: any }) => Promise<any>;
        };
      }
    ).appsApi;
    let replaces = 0;
    apps.replaceNamespacedStatefulSet = async () => {
      replaces++;
      throw status(409, "optimistic concurrency conflict");
    };

    let caught: unknown;
    try {
      await cluster.manager.ensureStatefulSet({
        name: "optio-repo-conflict",
        spec: spec({ env: { A: "new" } }),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: number }).code).toBe(409);
    expect(replaces).toBe(5);
  });

  it("reconciles the pod template on the create-conflict (409) path too", async () => {
    const cluster = fakeCluster();
    await cluster.manager.ensureStatefulSet({ name: "optio-repo-race", spec: spec() });
    cluster.state.sts.spec.replicas = 2;
    cluster.state.readNotFoundOnce = true;

    const result = await cluster.manager.ensureStatefulSet({
      name: "optio-repo-race",
      spec: spec({ env: { A: "new" }, serviceAccountName: "optio" }),
    });

    expect(result.replicas).toBe(2);
    expect(cluster.state.replaces).toHaveLength(1);
    expect(cluster.state.sts.spec.template.spec.serviceAccountName).toBe("optio");
    expect(
      cluster.state.sts.spec.template.spec.containers[0].env.find(
        (e: { name: string; value: string }) => e.name === "A",
      )?.value,
    ).toBe("new");
  });
});
