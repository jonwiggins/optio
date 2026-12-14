import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import type { ContainerRuntime, RunKillInput } from "@optio/container-runtime";
import { db } from "../db/client.js";
import { prReviewRuns, prReviews, workRuns } from "../db/schema.js";
import { insertTask } from "../test-utils/integration/fixtures.js";
import { parseClaudeEvent } from "./agent-event-parser.js";
import { startHold, streamRun } from "./run-attachment.js";
import { listLogs } from "./run-log-service.js";
import { RunOutputDigest } from "./run-output-digest.js";

const result =
  '{"type":"result","subtype":"success","session_id":"chat","is_error":false,"result":"Done"}\n';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function run(delay?: string, outputText = result, watch = true, review = false) {
  vi.stubEnv("OPTIO_CLAUDE_RESULT_STOP_MS", delay);
  const agent = { podId: randomUUID(), pid: 401 };
  const attempt = {
    state: "running" as const,
    execState: "started" as const,
    execPid: agent.pid,
    attachedBy: "owner",
    attachLeaseUntil: new Date(Date.now() + 120_000),
  };
  const parent = randomUUID();
  const id = randomUUID();
  if (review) {
    await db.insert(prReviews).values({
      id: parent,
      prUrl: "https://github.com/org/repo/pull/1",
      prNumber: 1,
      repoOwner: "org",
      repoName: "repo",
      repoUrl: "https://github.com/org/repo",
      headSha: "abc",
      state: "reviewing",
    });
    await db.insert(prReviewRuns).values({
      ...attempt,
      id,
      prReviewId: parent,
      podId: agent.podId,
      metadata: { agentType: "claude-code" },
    });
  } else
    await insertTask({
      ...attempt,
      id,
      lastPodId: agent.podId,
      metadata: { run: { isPlanningRun: false } },
    });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const ref = { kind: review ? ("review-run" as const) : ("work-run" as const), id };
  const hold = startHold(ref, "owner", { agent, origin: "start" });
  const output = new PassThrough();
  let resolveExit!: (code: number) => void;
  const exit = new Promise<{ kind: "exited"; code: number }>((resolve) => {
    resolveExit = (code) => resolve({ kind: "exited", code });
  });
  const digest = new RunOutputDigest("claude-code");
  const signal = vi.fn(async (_handle: unknown, _request: RunKillInput) => true);
  const publish = vi.fn(async () => {});
  const onChunk = vi.fn(async () => {});
  const stream = streamRun({
    runtime: {
      attachRun: async () => ({ output, exit, close: () => output.end() }),
      deliverStdin: async () => {},
      killRun: signal,
    } as unknown as ContainerRuntime,
    handle: { id: "container", name: "pod" },
    ref,
    hold,
    runDir: "/run",
    consumedBytes: 0,
    watchClaudeExit: watch,
    derive: (line) => digest.push(line),
    parse: (line) => parseClaudeEvent(line, id),
    publish,
    onChunk,
  });
  output.write(outputText);
  await vi.waitFor(() => expect(onChunk).toHaveBeenCalled());
  async function finish(code = 0) {
    output.end();
    resolveExit(code);
    const { outcome } = await stream;
    await hold.end();
    expect(outcome).toEqual({ kind: "exited", code });
    expect(digest.finish(code, { inferExitCode: true }).result.success).toBe(true);
  }
  return { signal, id, parent, publish, finish, output, onChunk };
}

async function warn(id: string) {
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(async () =>
    expect(await listLogs({ taskId: id })).toContainEqual(
      expect.objectContaining({
        logType: "system",
        content: expect.stringContaining("background command"),
      }),
    ),
  );
}

it.each([undefined, "60000", "120000ms", "999999999999"])(
  "warns without stopping for %s",
  async (delay) => {
    const { id, signal, finish } = await run(delay);
    await warn(id);
    await vi.advanceTimersByTimeAsync(1_000_000);
    await finish();
    expect(signal).not.toHaveBeenCalled();
  },
);

it("warns first and preserves the successful result after an opted-in TERM", async () => {
  const { id, signal, finish } = await run("120000");
  await warn(id);
  expect(signal).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(61_000);
  await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(1));
  const request = signal.mock.calls[0][1];
  expect(request).toMatchObject({
    runId: id,
    pid: 401,
    signal: "TERM",
    afterResult: { outputBytes: Buffer.byteLength(result) },
  });
  expect(await request.afterResult!.confirm()).toBe(true);
  await finish(143);
  expect(await request.afterResult!.confirm()).toBe(false);
});

it("rechecks the review and leaves a pending cancellation alone", async () => {
  const { id, parent, signal, publish, finish } = await run("120000", result, true, true);
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() =>
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        prReviewRunId: id,
        logType: "system",
      }),
    ),
  );
  await vi.advanceTimersByTimeAsync(61_000);
  await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(1));
  const guard = signal.mock.calls[0][1].afterResult!;
  expect(await guard.confirm()).toBe(true);
  await db.update(prReviews).set({ controlIntent: "cancel" }).where(eq(prReviews.id, parent));
  expect(await guard.confirm()).toBe(false);
  await finish();
});

it("drops the pending stop even on a partial line after the warning", async () => {
  const { id, signal, finish, output, onChunk } = await run("120000");
  await warn(id);
  output.write("unfinished line");
  await vi.waitFor(() => expect(onChunk).toHaveBeenCalledTimes(2));
  await vi.advanceTimersByTimeAsync(180_000);
  await finish();
  expect(signal).not.toHaveBeenCalled();
});

it.each(["output", "exit", "takeover", "finished"])(
  "disarms on %s before a delayed exec confirms",
  async (event) => {
    const { id, signal, finish, output, onChunk } = await run("120000");
    await warn(id);
    await vi.advanceTimersByTimeAsync(61_000);
    await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(1));
    if (event === "output") {
      output.write("unfinished line");
      await vi.waitFor(() => expect(onChunk).toHaveBeenCalledTimes(2));
    } else if (event === "exit") await finish();
    else
      await db
        .update(workRuns)
        .set(event === "takeover" ? { attachedBy: "other" } : { state: "completed" })
        .where(eq(workRuns.id, id));
    expect(await signal.mock.calls[0][1].afterResult!.confirm()).toBe(false);
    if (event !== "exit") await finish();
  },
);

it("leaves subsequent bytes and excluded runs alone", async () => {
  for (const [line, watch] of [
    [result + "x", true],
    [result, false],
  ] as const) {
    const { id, signal, finish } = await run("120000", line, watch);
    await vi.advanceTimersByTimeAsync(180_000);
    await finish();
    expect(signal).not.toHaveBeenCalled();
    expect((await listLogs({ taskId: id })).some((row) => row.logType === "system")).toBe(false);
    vi.useRealTimers();
  }
});
