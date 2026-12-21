// Run with the API integration config and disposable PostgreSQL and Redis.
import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import { localHosts, localTerminals, taskMessages, tasks, users } from "../db/schema.js";
import { forceRedoTask, getTask, updateTaskSession } from "../services/task-service.js";
import * as terminals from "../services/local-terminal-service.js";
import * as hosts from "../services/local-host-service.js";
import { dispatchLocalTask } from "../services/local-run-service.js";
import { eq } from "drizzle-orm";
import { TaskState } from "@optio/shared";
import * as bus from "../services/event-bus.js";
import * as runLog from "../services/run-log-service.js";
import * as messages from "../services/task-message-service.js";
import { getTaskEvents, transitionTask } from "../services/task-service.js";
import { getRedisClient } from "../services/event-bus.js";
import { reconcileQueue } from "../services/reconcile-queue.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { insertRepo, insertTask, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { startTaskWorker, taskQueue, reconcileOrphanedTasks } from "../workers/task-worker.js";
import { startReconcileWorker } from "../workers/reconcile-worker.js";
import { messageRoutes } from "./messages.js";

vi.mock("../services/git-token-service.js", () => ({ getGitPlatformForRepo: async () => null }));

afterAll(async () => {
  await taskQueue.close();
  await reconcileQueue.close();
  await getRedisClient().quit();
});
async function fixture(sessionId: string | null = randomUUID()) {
  const workspaceId = (await insertWorkspace()).id;
  const [owner] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: randomUUID(),
      email: randomUUID() + "@example.invalid",
      displayName: "Owner",
    })
    .returning();
  const repo = await insertRepo({
    workspaceId,
    autoResume: false,
    autoMerge: false,
    reviewEnabled: false,
  });
  const dir = "/tmp/example",
    content = "Correct the broken link. " + "A".repeat(300) + " final line.";
  const [host] = await db
    .insert(localHosts)
    .values({
      userId: owner.id,
      workspaceId,
      name: "offline",
      hostname: randomUUID(),
      platform: "linux",
      dirs: [{ path: dir, repoUrl: repo.repoUrl }],
    })
    .returning();
  const task = await insertTask({
    workspaceId,
    createdBy: owner.id,
    ownerUserId: owner.id,
    repoUrl: repo.repoUrl,
    repoBranch: "main",
    state: "pr_opened",
    prState: "open",
    prUrl: repo.repoUrl + "/pull/42",
    prNumber: 42,
    runTarget: "local",
    localHostId: host.id,
    localDir: dir,
    localSessionMode: "headless",
    sessionId,
  });
  const app = await buildRouteTestApp(messageRoutes, {
    user: { id: owner.id, workspaceId, workspaceRole: "member" },
  });
  async function parked() {
    const id = (await getTask(task.id))?.localTerminalId;
    return id ? terminals.getTerminal(id) : null;
  }

  const post = () =>
    app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/message`,
      payload: { content },
    });
  async function send() {
    try {
      return await post();
    } finally {
      await app.close();
    }
  }
  async function queue() {
    const res = await send();
    expect(res.statusCode).toBe(202);
    const job = (await taskQueue.getJobs(["waiting"])).find((j) => j.data.taskId === task.id)!;
    await job.remove();
    return {
      snapshot: await getTask(task.id),
      messageId: res.json().message.id,
      data: job.data,
    };
  }
  const rows = () => db.select().from(localTerminals).where(eq(localTerminals.taskId, task.id));
  const expected = {
    pendingReason: "host_offline",
    spec: {
      prompt: expect.stringContaining(content),
      ...(sessionId ? { resumeSessionId: sessionId } : {}),
    },
  };
  return { task, host, sessionId, content, post, send, queue, rows, parked, expected };
}

it.each([randomUUID(), null])(
  "restores the queued chat and original session (%s) on startup",
  async (session) => {
    const f = await fixture(session);
    await f.queue();
    await updateTaskSession(f.task.id, randomUUID());
    await db
      .insert(taskMessages)
      .values({ taskId: f.task.id, content: "Later unrelated message", mode: "soft" });
    await reconcileOrphanedTasks();
    const recovery = (await taskQueue.getJobs(["prioritized", "waiting"])).find(
      (j) => j.data.taskId === f.task.id,
    )!;
    expect(recovery.data).toEqual({ taskId: f.task.id });
    const worker = startTaskWorker();
    try {
      await vi.waitFor(async () => expect(await recovery.isCompleted()).toBe(true), {
        timeout: 5000,
      });
      const row = await f.parked();
      expect(row).toMatchObject(f.expected);
      if (!session) expect(row?.spec).not.toHaveProperty("resumeSessionId");
    } finally {
      await worker.close();
    }
  },
);

it.each(["chat", "reconcile"])(
  "keeps the same parked request when %s wins the terminal",
  async (first) => {
    const f = await fixture();
    const reconciler = startReconcileWorker();
    const add = taskQueue.add.bind(taskQueue);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const producers = new Map<string, string>();
    const order = vi.spyOn(taskQueue, "add").mockImplementation(async (name, data, opts) => {
      if (data.taskId === f.task.id && opts?.jobId) {
        const producer = opts.jobId.includes("-chat-") ? "chat" : "reconcile";
        producers.set(producer, opts.jobId);
        if (producer !== first) await gate;
      }
      return add(name, data, opts);
    });
    const request = f.send();
    let worker: ReturnType<typeof startTaskWorker> | undefined;
    async function completed(key: string) {
      const job = await taskQueue.getJob(producers.get(key)!);
      expect(await job?.isCompleted()).toBe(true);
    }
    try {
      await vi.waitFor(() => expect(producers.size).toBe(2), { timeout: 5000 });
      await updateTaskSession(f.task.id, randomUUID());
      worker = startTaskWorker();
      await vi.waitFor(() => completed(first), { timeout: 5000 });
      const winner = await f.parked();
      expect(winner).toMatchObject(f.expected);
      release();
      expect((await request).statusCode).toBe(202);
      await vi.waitFor(() => completed(first === "chat" ? "reconcile" : "chat"), { timeout: 5000 });
      expect(await f.rows()).toHaveLength(1);
      expect((await f.parked())?.id).toBe(winner?.id);
    } finally {
      release();
      await request;
      await reconciler.close();
      await worker?.close();
      order.mockRestore();
    }
  },
);

async function linkPrevious(f: Awaited<ReturnType<typeof fixture>>, state: "running" | "exited") {
  const [row] = await db
    .insert(localTerminals)
    .values({
      hostId: f.host.id,
      userId: f.host.userId,
      workspaceId: f.host.workspaceId,
      dir: f.task.localDir!,
      title: "Writer",
      state,
      spec: { kind: "agent", agent: "claude-code" },
      taskId: f.task.id,
      spawnedBy: "task",
    })
    .returning();
  await db.update(tasks).set({ localTerminalId: row.id }).where(eq(tasks.id, f.task.id));
  return row;
}

it("ignores late session reports from the previous terminal", async () => {
  const f = await fixture();
  const previous = await linkPrevious(f, "exited");
  await f.queue();
  await terminals.handleSession(f.host.id, previous.id, randomUUID());
  const current = await getTask(f.task.id);
  expect(current).toMatchObject({ sessionId: f.sessionId, state: "queued" });
  expect(await dispatchLocalTask(current)).toMatchObject(f.expected);
});

it("rejects a chat while the previous PR terminal is still running", async () => {
  const f = await fixture();
  await linkPrevious(f, "running");
  expect((await f.send()).statusCode).toBe(409);
  expect((await getTask(f.task.id))?.state).toBe("pr_opened");
  expect((await taskQueue.getJobs(["waiting"])).some((j) => j.data.taskId === f.task.id)).toBe(
    false,
  );
});

it("fails without launching when the selected chat has disappeared", async () => {
  const f = await fixture();
  const { snapshot, messageId } = await f.queue();
  await db.delete(taskMessages).where(eq(taskMessages.id, messageId));
  await dispatchLocalTask(snapshot);
  expect(await getTask(f.task.id)).toMatchObject({ state: "failed", localTerminalId: null });
});

it("rejects a delayed chat job on a redone task", async () => {
  const f = await fixture();
  const { data } = await f.queue();
  await forceRedoTask(f.task.id);
  const job = await taskQueue.add("process-task", data);
  const worker = startTaskWorker();
  try {
    await vi.waitFor(async () => expect(await job.isCompleted()).toBe(true), { timeout: 5000 });
    expect(await f.rows()).toHaveLength(0);
  } finally {
    await worker.close();
  }
});

it.each(["redo", "insert failure", "host failure", "sibling wins"])(
  "protects the current attempt during dispatch: %s",
  async (scenario) => {
    const f = await fixture();
    const { snapshot } = await f.queue();
    const original = terminals.createTerminal;
    const delayed =
      scenario === "host failure" || scenario === "sibling wins"
        ? vi.spyOn(hosts, "getHost").mockImplementationOnce(async () => {
            if (scenario === "sibling wins") await dispatchLocalTask(snapshot);
            else await forceRedoTask(f.task.id);
            return null;
          })
        : vi.spyOn(terminals, "createTerminal").mockImplementationOnce(async (input) => {
            if (scenario === "insert failure") throw new Error("insert failed");
            await forceRedoTask(f.task.id);
            return original(input);
          });
    try {
      await dispatchLocalTask(snapshot);
    } finally {
      delayed.mockRestore();
    }
    const current = await getTask(f.task.id);
    if (scenario === "insert failure")
      expect(current).toMatchObject({
        state: "failed",
        errorMessage: "insert failed",
        localTerminalId: null,
      });
    else expect(current).toMatchObject({ state: "queued", errorMessage: null });
    if (scenario === "sibling wins") expect(await f.parked()).toMatchObject(f.expected);
    else expect(await f.rows()).toHaveLength(0);
  },
);

it.each(["completion", "second message"])(
  "leaves no chat side effects when %s wins",
  async (winner) => {
    const f = await fixture();
    const publish = vi.spyOn(bus, "publishEvent");
    // Let a competing operation finish after the first request reads the stopped task.
    const check = vi.spyOn(messages, "canMessageTask").mockImplementationOnce(async () => {
      if (winner === "completion")
        await transitionTask(f.task.id, TaskState.COMPLETED, "pr_merged");
      else expect((await f.post()).statusCode).toBe(202);
      return true;
    });
    try {
      expect((await f.send()).statusCode).toBe(409);
      const count = winner === "completion" ? 0 : 1;
      expect(await messages.listMessages(f.task.id)).toHaveLength(count);
      const events = await getTaskEvents(f.task.id);
      for (const trigger of ["user_message", "user_message_resume"])
        expect(events.filter((e) => e.trigger === trigger)).toHaveLength(count);
      expect(
        publish.mock.calls.filter(([e]) => e.type === "task:message" && e.taskId === f.task.id),
      ).toHaveLength(count);
      const current = await getTask(f.task.id);
      if (!count) expect(current?.lastMessageAt).toEqual(f.task.lastMessageAt);
      else expect(current?.lastMessageAt).toBeInstanceOf(Date);
    } finally {
      check.mockRestore();
      publish.mockRestore();
      for (const job of await taskQueue.getJobs(["waiting"]))
        if (job.data.taskId === f.task.id) await job.remove();
    }
  },
);

it("rolls back the message and timeline when the queue transition fails", async () => {
  const f = await fixture();
  const publish = vi.spyOn(bus, "publishEvent");
  const reset = vi
    .spyOn(runLog, "resetRunAttempt")
    .mockRejectedValueOnce(new Error("queue transition failed"));
  try {
    expect((await f.send()).statusCode).toBe(500);
    expect(reset).toHaveBeenCalledOnce();
    expect(await messages.listMessages(f.task.id)).toHaveLength(0);
    expect(await getTaskEvents(f.task.id)).toHaveLength(0);
    expect(await getTask(f.task.id)).toMatchObject({
      state: "pr_opened",
      lastMessageAt: f.task.lastMessageAt,
    });
    expect(
      publish.mock.calls.some(([e]) => e.type === "task:message" && e.taskId === f.task.id),
    ).toBe(false);
  } finally {
    reset.mockRestore();
    publish.mockRestore();
  }
});

it.each(["returns no host", "throws"])(
  "preserves a newer chat when ordinary Local host lookup %s",
  async (failure) => {
    const f = await fixture();
    await transitionTask(f.task.id, TaskState.QUEUED, "retry");
    // Leave the new chat in the queue until the old job has finished its lookup.
    vi.stubEnv("OPTIO_MAX_CONCURRENT", "1");
    const worker = startTaskWorker();
    let messageId: string | undefined;
    const lookup = vi.spyOn(hosts, "getHost").mockImplementationOnce(async () => {
      await transitionTask(f.task.id, TaskState.CANCELLED, "user_cancel");
      messageId = (await f.queue()).messageId;
      if (failure === "throws") throw new Error("old lookup failed");
      return null;
    });
    try {
      const job = await taskQueue.add("process-task", { taskId: f.task.id });
      await vi.waitFor(async () => expect(await job.getState()).toMatch(/^(completed|failed)$/), {
        timeout: 5000,
      });
      expect(messageId).toBeTruthy();
      const current = await getTask(f.task.id);
      expect(current).toMatchObject({
        state: "queued",
        errorMessage: null,
        metadata: { localChatResume: { messageId, sessionId: f.sessionId } },
      });
      expect(await job.isCompleted()).toBe(true);
      expect(await dispatchLocalTask(current)).toMatchObject(f.expected);
    } finally {
      lookup.mockRestore();
      vi.unstubAllEnvs();
      await worker.close();
    }
  },
);
