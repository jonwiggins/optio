import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods, persistentAgents } from "../db/schema.js";

const runtime = vi.hoisted(() => {
  const running = new Set<string>();
  return {
    running,
    create: vi.fn(),
    status: vi.fn(),
    destroy: vi.fn(),
  };
});

vi.mock("./container-service.js", () => ({
  getRuntime: () => runtime,
}));

vi.mock("../logger.js", () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { acquirePodForAgent, markPodIdle } from "./persistent-agent-pool-service.js";
import { podIsolationKey, workCredentialProfile } from "./pod-isolation.js";

let seq = 0;

beforeEach(() => {
  vi.clearAllMocks();
  runtime.running.clear();
  runtime.status.mockImplementation(async (h: { name: string }) => {
    if (!runtime.running.has(h.name)) {
      throw Object.assign(new Error("pods not found"), { code: 404 });
    }
    return { state: "running" };
  });
  runtime.create.mockImplementation(async (spec: { name: string }) => {
    runtime.running.add(spec.name);
    return { id: spec.name, name: spec.name };
  });
  runtime.destroy.mockResolvedValue(undefined);
});

describe("persistent agent recovery is wired through the pod pool", () => {
  it("heals a running error row instead of deleting and recreating the pod", async () => {
    const [agent] = await db
      .insert(persistentAgents)
      .values({
        slug: `pa-recover-${++seq}-${Date.now()}`,
        name: "recover-agent",
        initialPrompt: "hello",
        podLifecycle: "sticky",
      })
      .returning();
    const isolationKey = podIsolationKey({
      workspaceId: null,
      ownerUserId: null,
      credentialProfile: workCredentialProfile(agent),
    });
    const [row] = await db
      .insert(agentPods)
      .values({
        pool: "persistent-agent",
        poolKey: agent.id,
        isolationKey,
        state: "error",
        managedBy: "bare-pod",
        podName: "pa-pod-running",
        podId: "pa-pod-running",
        errorMessage: "crashed",
        activeCount: 0,
      })
      .returning();
    runtime.running.add("pa-pod-running");

    const handle = await acquirePodForAgent(agent.id);

    expect(handle).toMatchObject({
      id: row.id,
      podName: "pa-pod-running",
      state: "ready",
    });
    expect(runtime.create).not.toHaveBeenCalled();
    const rows = await db
      .select()
      .from(agentPods)
      .where(and(eq(agentPods.pool, "persistent-agent"), eq(agentPods.poolKey, agent.id)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: row.id, state: "ready", errorMessage: null });
  });

  it("creates a pod through pickPod and returns a complete handle", async () => {
    const [agent] = await db
      .insert(persistentAgents)
      .values({
        slug: `pa-create-${++seq}-${Date.now()}`,
        name: "create-agent",
        initialPrompt: "hello",
        podLifecycle: "sticky",
      })
      .returning();

    const handle = await acquirePodForAgent(agent.id);

    expect(handle).toMatchObject({
      agentId: agent.id,
      state: "ready",
    });
    expect(handle.podName).toMatch(/^optio-pa-/);
    expect(runtime.create).toHaveBeenCalledTimes(1);
  });
});

describe("persistent pod idle window", () => {
  it("does not set a warm window on a pod that left ready", async () => {
    const [agent] = await db
      .insert(persistentAgents)
      .values({
        slug: `pa-idle-${++seq}-${Date.now()}`,
        name: "idle-agent",
        initialPrompt: "hello",
        podLifecycle: "sticky",
      })
      .returning();
    const old = new Date(Date.now() - 60_000);
    const [row] = await db
      .insert(agentPods)
      .values({
        pool: "persistent-agent",
        poolKey: agent.id,
        isolationKey: "boundary",
        state: "terminating",
        managedBy: "bare-pod",
        podName: "pa-pod-terminating",
        podId: "pa-pod-terminating",
        keepWarmUntil: null,
        lastUsedAt: old,
        updatedAt: old,
      })
      .returning();

    await markPodIdle(agent.id);

    const [after] = await db.select().from(agentPods).where(eq(agentPods.id, row.id));
    expect(after).toMatchObject({
      state: "terminating",
      keepWarmUntil: null,
      lastUsedAt: old,
      updatedAt: old,
    });
  });
});
