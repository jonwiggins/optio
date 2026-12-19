import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import { agentPods } from "../db/schema.js";

const { podStatuses, mockCoreApi } = vi.hoisted(() => ({
  podStatuses: new Map<string, unknown>(),
  mockCoreApi: {
    readNamespacedPodStatus: vi.fn(),
  },
}));

vi.mock("@kubernetes/client-node", () => ({
  KubeConfig: vi.fn(function () {
    return { loadFromDefault: vi.fn(), makeApiClient: vi.fn(() => mockCoreApi) };
  }),
  CoreV1Api: vi.fn(),
  Exec: vi.fn(),
  Log: vi.fn(),
  V1Pod: vi.fn(),
  V1Namespace: vi.fn(),
  V1ObjectMeta: vi.fn(),
  V1PodSpec: vi.fn(),
  V1Container: vi.fn(),
  V1EnvVar: vi.fn(),
  V1ResourceRequirements: vi.fn(),
  V1Volume: vi.fn(),
  V1VolumeMount: vi.fn(),
  V1HostPathVolumeSource: vi.fn(),
  V1PersistentVolumeClaimVolumeSource: vi.fn(),
  V1SecurityContext: vi.fn(),
  V1Capabilities: vi.fn(),
  V1EmptyDirVolumeSource: vi.fn(),
}));

process.env.OPTIO_RUNTIME = "kubernetes";

import * as podPool from "./agent-pod-pool.js";

let key = 0;
const nextKey = () => `crashloop-key-${++key}-${Date.now()}`;

async function errorRow(poolKey: string) {
  const podName = `pod-${poolKey}`;
  const [row] = await db
    .insert(agentPods)
    .values({
      isolationKey: "test-boundary",
      pool: "repo",
      poolKey,
      state: "error",
      managedBy: "statefulset",
      podName,
      statefulSetName: `sts-${poolKey}`,
      errorMessage: "Pod crashed: container died",
    })
    .returning();
  return row;
}

beforeEach(() => {
  podStatuses.clear();
  mockCoreApi.readNamespacedPodStatus.mockReset();
  mockCoreApi.readNamespacedPodStatus.mockImplementation(async ({ name }: { name: string }) => {
    const status = podStatuses.get(name);
    if (!status) throw Object.assign(new Error("pods not found"), { code: 404 });
    return { status };
  });
});

describe("healing a repo pod error row while the main container is restarting", () => {
  it("does not heal while main waits in CrashLoopBackOff, then dispatches once main starts", async () => {
    const k = nextKey();
    const row = await errorRow(k);
    podStatuses.set(row.podName!, {
      phase: "Running",
      containerStatuses: [
        {
          name: "main",
          state: {
            waiting: {
              reason: "CrashLoopBackOff",
              message: "back-off 10s restarting failed container=main",
            },
          },
        },
      ],
    });
    const created: number[] = [];
    const opts = {
      isolationKey: "test-boundary",
      maxAgentsPerPod: 2,
      maxPodInstances: 1,
      create: async (instanceIndex: number) => {
        created.push(instanceIndex);
        throw new Error("create must not run");
      },
      restore: {
        workloadGone: async () => false,
        recreate: async () => {
          throw new Error("recreate must not run");
        },
      },
    };

    await expect(podPool.pickPod("repo", k, opts)).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "error",
      errorMessage: row.errorMessage,
    });
    expect(created).toEqual([]);

    podStatuses.set(row.podName!, {
      phase: "Running",
      containerStatuses: [
        { name: "main", state: { running: { startedAt: new Date().toISOString() } } },
      ],
    });

    const picked = await podPool.pickPod("repo", k, opts);
    expect(picked.id).toBe(row.id);
    expect(picked.state).toBe("ready");
    expect(picked.errorMessage).toBeNull();
    expect(created).toEqual([]);
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "ready", errorMessage: null });
  });
});
