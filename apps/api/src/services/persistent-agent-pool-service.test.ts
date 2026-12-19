import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  destroy: vi.fn(),
  status: vi.fn(),
  pickPod: vi.fn(),
  listPods: vi.fn(),
  insertPod: vi.fn(),
  markPodReady: vi.fn(),
  markPodError: vi.fn(),
  deletePod: vi.fn(),
  podHandle: (pod: { podId: string | null; podName: string }) => ({
    id: pod.podId ?? pod.podName,
    name: pod.podName,
  }),
  where: vi.fn(),
}));
vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: mocks.where,
    delete: vi.fn().mockReturnThis(),
    update: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
  },
}));
vi.mock("./container-service.js", () => ({ getRuntime: () => mocks }));
vi.mock("./agent-pod-pool.js", () => mocks);
vi.mock("./repo-pool-service.js", () => ({ resolveImage: () => "optio-agent:latest" }));
vi.mock("../logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("./pod-isolation.js", () => ({
  podIsolationKey: () => "boundary",
  workCredentialProfile: () => null,
}));

import { acquirePodForAgent } from "./persistent-agent-pool-service.js";

describe("persistent agent node placement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.where.mockResolvedValue([
      { id: "agent-1", slug: "agent", podLifecycle: "on-demand", agentRuntime: "claude-code" },
    ]);
    mocks.listPods.mockResolvedValue([]);
    mocks.pickPod.mockImplementation(
      (_pool: string, _key: string, opts: { create: () => Promise<unknown> }) => opts.create(),
    );
    mocks.insertPod.mockResolvedValue({ id: "pod-1" });
    mocks.create.mockResolvedValue({ id: "runtime-id", name: "agent-pod" });
    mocks.markPodReady.mockResolvedValue({
      id: "pod-1",
      poolKey: "agent-1",
      podName: "agent-pod",
      state: "ready",
    });
    vi.stubEnv("OPTIO_AGENT_NODE_SELECTOR", JSON.stringify({ workload: "agent" }));
    vi.stubEnv(
      "OPTIO_AGENT_TOLERATIONS",
      JSON.stringify([{ key: "agent", operator: "Exists", effect: "NoSchedule" }]),
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  it("passes placement to the pod spec", async () => {
    await acquirePodForAgent("agent-1");
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeSelector: { workload: "agent" },
        tolerations: [{ key: "agent", operator: "Exists", effect: "NoSchedule" }],
      }),
    );
  });

  it("omits placement when unset", async () => {
    vi.stubEnv("OPTIO_AGENT_NODE_SELECTOR", undefined);
    vi.stubEnv("OPTIO_AGENT_TOLERATIONS", undefined);
    await acquirePodForAgent("agent-1");
    expect(mocks.create.mock.calls[0][0]).not.toHaveProperty("nodeSelector");
    expect(mocks.create.mock.calls[0][0]).not.toHaveProperty("tolerations");
  });

  it.each(["OPTIO_AGENT_NODE_SELECTOR", "OPTIO_AGENT_TOLERATIONS"])(
    "rejects malformed %s before creating a pod",
    async (name) => {
      vi.stubEnv(name, "{invalid");
      await expect(acquirePodForAgent("agent-1")).rejects.toThrow(`Invalid JSON in ${name}`);
      expect(mocks.create).not.toHaveBeenCalled();
      expect(mocks.markPodError).toHaveBeenCalledWith("pod-1", expect.any(Error));
    },
  );
});

describe("persistent agent pod selection goes through pickPod", () => {
  const agent = {
    id: "agent-1",
    slug: "agent",
    podLifecycle: "sticky",
    agentRuntime: "claude-code",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.where.mockResolvedValue([agent]);
    mocks.listPods.mockResolvedValue([]);
  });

  it("hands sticky agents to the shared pool and returns its pod", async () => {
    mocks.pickPod.mockResolvedValueOnce({
      id: "pod-1",
      poolKey: "agent-1",
      podName: "agent-pod",
      podId: "rt",
      state: "ready",
    });

    const handle = await acquirePodForAgent("agent-1");

    expect(mocks.pickPod).toHaveBeenCalledWith("persistent-agent", "agent-1", {
      isolationKey: "boundary",
      maxAgentsPerPod: 1,
      maxPodInstances: 1,
      create: expect.any(Function),
    });
    expect(handle).toMatchObject({ id: "pod-1", podName: "agent-pod", state: "ready" });
    expect(mocks.deletePod).not.toHaveBeenCalled();
  });

  it("removes leftover rows for on-demand agents before picking", async () => {
    mocks.where.mockResolvedValue([{ ...agent, podLifecycle: "on-demand" }]);
    mocks.listPods.mockResolvedValueOnce([{ id: "old-pod" }]);
    mocks.pickPod.mockImplementationOnce(
      (_pool: string, _key: string, opts: { create: () => Promise<unknown> }) => opts.create(),
    );
    mocks.insertPod.mockResolvedValue({ id: "pod-1" });
    mocks.create.mockResolvedValue({ id: "rt", name: "agent-pod" });
    mocks.markPodReady.mockResolvedValue({
      id: "pod-1",
      poolKey: "agent-1",
      podName: "agent-pod",
      podId: "rt",
      state: "ready",
    });

    await acquirePodForAgent("agent-1");

    expect(mocks.deletePod).toHaveBeenCalledWith("old-pod");
    expect(mocks.pickPod).toHaveBeenCalledWith(
      "persistent-agent",
      "agent-1",
      expect.objectContaining({ create: expect.any(Function) }),
    );
  });
});
