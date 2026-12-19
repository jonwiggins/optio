import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods } from "../db/schema.js";

const ctl = vi.hoisted(() => ({
  statefulSets: false,
  repoUrl: "",
  raceState: null as null | "error" | "terminating",
  pvcName: "optio-cache-test",
}));

vi.mock("./shared-directory-service.js", () => ({
  getSharedDirectoriesForRepo: vi.fn(async () => [{ id: "dir-1", mountPath: "/cache" }]),
  ensureCachePvcForPod: vi.fn(async () => {
    if (ctl.raceState && ctl.repoUrl) {
      await db
        .update(agentPods)
        .set({ state: ctl.raceState, updatedAt: new Date() })
        .where(eq(agentPods.poolKey, ctl.repoUrl));
    }
    return {
      pvcName: ctl.pvcName,
      volumeMounts: [{ mountPath: "/home/agent/.cache", subPath: "cache" }],
    };
  }),
}));

vi.mock("./container-service.js", () => ({
  getRuntime: () => ({
    create: async (spec: { name: string }) => ({ id: spec.name, name: spec.name }),
    status: async () => ({ state: "running" }),
    destroy: async () => {},
  }),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn((_bin: string, _args: string[], cb: (err: Error | null) => void) => cb(null)),
}));

vi.mock("./k8s-workload-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./k8s-workload-service.js")>();
  const fake = {
    ensureStatefulSet: async ({ name }: { name: string }) => ({ name, replicas: 1 }),
    scale: async () => {},
    waitForPodRunning: async () => {},
    statefulSetGone: async () => false,
    deleteStatefulSet: async () => {},
  };
  return {
    ...original,
    isStatefulSetEnabled: () => ctl.statefulSets,
    getWorkloadManager: () => fake,
  };
});

import { getOrCreateRepoPod, listRepoPodsForRepo } from "./repo-pool-service.js";

let n = 0;
const nextRepo = () => `https://github.com/acme/cache-race-${++n}-${Date.now()}`;

function pick(repoUrl: string) {
  return getOrCreateRepoPod(repoUrl, "main", {}, undefined, {
    maxAgentsPerPod: 2,
    maxPodInstances: 1,
  });
}

async function onlyRow(repoUrl: string) {
  const rows = await listRepoPodsForRepo(repoUrl);
  expect(rows).toHaveLength(1);
  return rows[0];
}

beforeEach(() => {
  ctl.statefulSets = false;
  ctl.repoUrl = "";
  ctl.raceState = null;
  ctl.pvcName = `optio-cache-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
});

describe("cache PVC binding", () => {
  it.each([false, true])(
    "records the bound cache PVC while the row is provisioning (statefulset=%s)",
    async (statefulSets) => {
      ctl.statefulSets = statefulSets;
      const repoUrl = nextRepo();
      ctl.repoUrl = repoUrl;

      const ready = await pick(repoUrl);

      expect(ready).toMatchObject({
        state: "ready",
        cachePvcName: ctl.pvcName,
        cachePvcState: "bound",
      });
    },
  );

  it.each<[boolean, "error" | "terminating"]>([
    [false, "error"],
    [false, "terminating"],
    [true, "error"],
    [true, "terminating"],
  ])(
    "does not write cache PVC metadata after the row moved out of provisioning (statefulset=%s, state=%s)",
    async (statefulSets, raceState) => {
      ctl.statefulSets = statefulSets;
      ctl.raceState = raceState;
      const repoUrl = nextRepo();
      ctl.repoUrl = repoUrl;

      await expect(pick(repoUrl)).rejects.toThrow();

      const row = await onlyRow(repoUrl);
      expect(row).toMatchObject({
        state: raceState,
        cachePvcName: null,
        cachePvcState: null,
      });
    },
  );
});
