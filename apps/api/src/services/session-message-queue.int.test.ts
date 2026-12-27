import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSession, endSession } from "./interactive-session-service.js";
import {
  enqueueSessionMessage,
  queuedSessionMessages,
  claimQueuedSessionTurn,
  cancelQueuedSessionMessage,
  finishSessionTurn,
  latestSessionTurn,
} from "./session-turn-service.js";

const session = () => createSession({ title: "Queue test", agentRuntime: "codex" });
describe("Durable session message queue", () => {
  it("starts a saved repo prompt once across tabs and refuses a stale Start after other work", async () => {
    const opts = {
      repoUrl: "https://github.com/test/repo",
      agentRuntime: "codex",
      initialPrompt: "  inspect tests  ",
    };
    const s = await createSession(opts);
    const start = () => enqueueSessionMessage(s.id, s.id, "inspect tests", { origin: "person" });
    await Promise.all([start(), start()]);
    expect(await queuedSessionMessages(s.id)).toEqual([
      { requestId: s.id, content: "inspect tests", origin: "person" },
    ]);
    const turn = await claimQueuedSessionTurn(s.id);
    expect(turn?.requestId).toBe(s.id);
    await finishSessionTurn(turn!.id, false);
    await start();
    expect(await queuedSessionMessages(s.id)).toEqual([]);

    const other = await createSession(opts);
    await enqueueSessionMessage(other.id, randomUUID(), "Do something else", { origin: "person" });
    await expect(
      enqueueSessionMessage(other.id, other.id, "inspect tests", { origin: "person" }),
    ).rejects.toThrow("no longer available");
    expect(await queuedSessionMessages(other.id)).toHaveLength(1);
  });

  it("serializes consumers, keeps FIFO order, cancels only waiting messages and deduplicates receipts", async () => {
    const s = await session();
    const first = randomUUID(),
      second = randomUUID(),
      third = randomUUID();
    await enqueueSessionMessage(s.id, first, "First", { origin: "person" });
    await enqueueSessionMessage(s.id, second, "Second", { origin: "person" });
    await enqueueSessionMessage(s.id, third, "Third", { origin: "person" });
    await enqueueSessionMessage(s.id, second, "Second", { origin: "person" });
    await expect(
      enqueueSessionMessage(s.id, second, "Changed", { origin: "person" }),
    ).rejects.toThrow("different prompt");
    expect((await queuedSessionMessages(s.id)).map((m) => m.content)).toEqual([
      "First",
      "Second",
      "Third",
    ]);
    const claims = await Promise.all([claimQueuedSessionTurn(s.id), claimQueuedSessionTurn(s.id)]);
    const claimed = claims.filter(Boolean);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.requestId).toBe(first);
    try {
      expect(await cancelQueuedSessionMessage(s.id, first)).toBe(false);
      expect(await cancelQueuedSessionMessage(s.id, third)).toBe(true);
      expect((await latestSessionTurn(s.id))?.state).toBe("running");
      expect(await claimQueuedSessionTurn(s.id)).toBeNull();
    } finally {
      await finishSessionTurn(claimed[0]!.id, true);
    }
    const next = await claimQueuedSessionTurn(s.id);
    expect(next?.requestId).toBe(second);
    await finishSessionTurn(next!.id, true);
    await enqueueSessionMessage(s.id, first, "First", { origin: "person" });
    expect(await queuedSessionMessages(s.id)).toEqual([]);
    expect(await claimQueuedSessionTurn(s.id)).toBeNull();
  });
  it("bounds the queue and never starts or accepts work in an ended session", async () => {
    const s = await session();
    for (let n = 0; n < 20; n++)
      await enqueueSessionMessage(s.id, randomUUID(), String(n), { origin: "person" });
    await expect(
      enqueueSessionMessage(s.id, randomUUID(), "Overflow", { origin: "person" }),
    ).rejects.toThrow("queue is full");
    await endSession(s.id);
    expect(await queuedSessionMessages(s.id)).toEqual([]);
    expect(await claimQueuedSessionTurn(s.id)).toBeNull();
    await expect(
      enqueueSessionMessage(s.id, randomUUID(), "Ended", { origin: "person" }),
    ).rejects.toThrow("not active");
  });
});
