/**
 * Stall detection against real Postgres (issue #1014): what the snapshot
 * reads off a run row and its repo, and what the decision functions make of
 * it. Time is the rows' own timestamps: nothing here waits.
 *
 *  - a repo's own stall threshold reaches the reconciler (only the
 *    deployment's used to), and a deployment's shorter one does not cut it;
 *  - a run silent past its threshold is healthy while its processes were
 *    seen working, stalled once they stopped, and stalled at the quiet-work
 *    limit however busy they are;
 *  - quiet work belongs to one attempt: only the hold that streams it
 *    records it, and a new attempt starts without it.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { TaskState, reconcileRepo, reconcileStandalone } from "@optio/shared";
import { db } from "../db/client.js";
import { tasks } from "../db/schema.js";
import {
  insertRepo,
  insertTask,
  insertWorkflow,
  insertWorkflowRun,
} from "../test-utils/integration/fixtures.js";
import { buildWorldSnapshot, loadStallLimits } from "./reconcile-snapshot.js";
import { getRedisClient } from "./event-bus.js";
import { reconcileQueue } from "./reconcile-queue.js";
import { recordTaskProgress, transitionTask } from "./task-service.js";

// The PR of a task that has one: open, with CI that cannot be read, or
// answered with another repository's PR.
const github = vi.hoisted(() => ({ ciFails: false }));
vi.mock("./git-token-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./git-token-service.js")>()),
  getGitPlatformForRepo: async () => ({
    ri: { platform: "github", host: "github.com", owner: "it-org", repo: "it-repo" },
    platform: {
      type: "github",
      getPullRequest: async () => ({
        number: 7,
        url: "https://github.com/other/repo/pull/7",
        state: "open",
        merged: false,
        headSha: "a".repeat(40),
      }),
      getCIChecks: async () => {
        if (github.ciFails) throw new Error("502 Bad Gateway");
        return [];
      },
      getReviews: async () => [],
      getInlineComments: async () => [],
    },
  }),
}));

const ago = (ms: number) => new Date(Date.now() - ms);
const MINUTE = 60_000;

/** A task whose agent runs in its pod with an instance streaming it. */
const streamed = {
  state: "running",
  execState: "started",
  execPid: 4242,
  attachedBy: "api-1/hold-a",
  attachLeaseUntil: new Date(Date.now() + MINUTE),
} as const;

async function pass(taskId: string) {
  const snapshot = await buildWorldSnapshot({ kind: "repo", id: taskId });
  if (!snapshot) throw new Error("missing task");
  return { snapshot, action: reconcileRepo(snapshot) };
}

afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await reconcileQueue.close();
  await getRedisClient().quit();
});

describe("a repo's stall threshold reaches the reconciler", () => {
  it("a task silent for 572s is failed under the default, and left alone under its repo's 20 minutes", async () => {
    const plain = await insertRepo();
    const patient = await insertRepo({ stallThresholdMs: 20 * MINUTE });
    const silent = { ...streamed, lastActivityAt: ago(572_000) };
    const failed = await insertTask({ ...silent, repoUrl: plain.repoUrl });
    const kept = await insertTask({ ...silent, repoUrl: patient.repoUrl });

    const stalled = await pass(failed.id);
    expect(stalled.snapshot.settings.stallThresholdMs).toBe(300_000);
    expect(stalled.action).toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
      trigger: "stall_detected",
      statusPatch: {
        errorMessage: expect.stringMatching(/^Agent stalled: no activity for 57\ds$/),
      },
    });

    const healthy = await pass(kept.id);
    expect(healthy.snapshot.settings.stallThresholdMs).toBe(20 * MINUTE);
    expect(healthy.snapshot.heartbeat.isStale).toBe(false);
    expect(healthy.action).toEqual({ kind: "noop", reason: "running_healthy" });
    expect(await loadStallLimits(patient.repoUrl, null)).toMatchObject({
      thresholdMs: 20 * MINUTE,
    });
  });

  it("the repo's threshold wins over the deployment's in both directions", async () => {
    vi.stubEnv("OPTIO_STALL_THRESHOLD_MS", String(60 * MINUTE));
    const strict = await insertRepo({ stallThresholdMs: 2 * MINUTE });
    const task = await insertTask({
      ...streamed,
      repoUrl: strict.repoUrl,
      lastActivityAt: ago(3 * MINUTE),
    });
    const { snapshot, action } = await pass(task.id);
    expect(snapshot.settings.stallThresholdMs).toBe(2 * MINUTE);
    expect(action).toMatchObject({ kind: "transition", to: TaskState.FAILED });

    // An unregistered repo follows the deployment.
    const other = await insertTask({ ...streamed, lastActivityAt: ago(30 * MINUTE) });
    expect((await pass(other.id)).action).toEqual({ kind: "noop", reason: "running_healthy" });
  });
});

describe("quiet work", () => {
  it("a silent task is healthy while its processes work, and stalled once they stop", async () => {
    const working = await insertTask({
      ...streamed,
      lastActivityAt: ago(572_000),
      lastProgressAt: ago(20_000),
    });
    const { snapshot, action } = await pass(working.id);
    expect(snapshot.heartbeat).toMatchObject({ isStale: false, lastProgressAt: expect.any(Date) });
    expect(snapshot.heartbeat.silentForMs).toBeGreaterThanOrEqual(572_000);
    expect(action).toEqual({ kind: "noop", reason: "running_healthy" });

    const stopped = await insertTask({
      ...streamed,
      lastActivityAt: ago(15 * MINUTE),
      lastProgressAt: ago(6 * MINUTE),
    });
    expect((await pass(stopped.id)).action).toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
      reason: "heartbeat_stale",
    });
  });

  it("processes that stay busy without output are failed at the quiet-work limit", async () => {
    const spinning = await insertTask({
      ...streamed,
      lastActivityAt: ago(31 * MINUTE),
      lastProgressAt: ago(5_000),
    });
    const { snapshot, action } = await pass(spinning.id);
    expect(snapshot.settings.stallQuietWorkLimitMs).toBe(30 * MINUTE);
    expect(action).toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
      trigger: "stall_detected",
      reason: "quiet_work_limit_reached",
      statusPatch: { errorMessage: expect.stringContaining("past the quiet-work limit of 1800s") },
    });

    // The deployment's own limit; 0 counts output only.
    vi.stubEnv("OPTIO_STALL_QUIET_WORK_LIMIT_MS", String(60 * MINUTE));
    expect((await pass(spinning.id)).action).toEqual({ kind: "noop", reason: "running_healthy" });
    vi.stubEnv("OPTIO_STALL_QUIET_WORK_LIMIT_MS", "0");
    expect((await pass(spinning.id)).action).toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
      reason: "heartbeat_stale",
    });
  });

  it("the previous attempt's work says nothing about a retry that went silent", async () => {
    // The last attempt was seen working a minute before this one was claimed.
    const retried = await insertTask({
      ...streamed,
      lastActivityAt: ago(6 * MINUTE),
      lastProgressAt: ago(7 * MINUTE),
    });
    expect((await pass(retried.id)).action).toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
      reason: "heartbeat_stale",
    });
  });

  it("a cancel still ends a run that was working quietly", async () => {
    const cancelled = await insertTask({
      ...streamed,
      lastActivityAt: ago(572_000),
      lastProgressAt: ago(20_000),
      controlIntent: "cancel",
    });
    expect((await pass(cancelled.id)).action).toMatchObject({
      kind: "transition",
      to: TaskState.CANCELLED,
    });
  });

  it("a Job run's agent is judged the same way", async () => {
    const job = await insertWorkflow();
    const quiet = {
      state: "running",
      startedAt: ago(20 * MINUTE),
      lastActivityAt: ago(572_000),
    } as const;
    const working = await insertWorkflowRun(job.id, {
      ...quiet,
      execState: "started",
      execPid: 4242,
      attachedBy: "api-1/hold-a",
      attachLeaseUntil: new Date(Date.now() + MINUTE),
      lastProgressAt: ago(20_000),
    });
    const snapshot = await buildWorldSnapshot({ kind: "standalone", id: working.id });
    expect(snapshot!.heartbeat.isStale).toBe(false);
    expect(reconcileStandalone(snapshot!)).toEqual({ kind: "noop", reason: "running_healthy" });

    const stuck = await insertWorkflowRun(job.id, quiet);
    const stale = await buildWorldSnapshot({ kind: "standalone", id: stuck.id });
    expect(stale!.heartbeat).toMatchObject({ isStale: true, staleReason: "silent" });
  });
});

describe("a hung agent whose PR gives no answer", () => {
  it.each([
    { name: "CI cannot be read", ciFails: true, otherwise: "world_read_failed:pr" },
    { name: "the PR is another repository's", ciFails: false, otherwise: "pr_target_mismatch" },
  ])("is failed as stalled when $name", async ({ ciFails, otherwise }) => {
    github.ciFails = ciFails;
    const withPr = { ...streamed, prUrl: "https://github.com/it-org/it-repo/pull/7" };
    const hung = await insertTask({ ...withPr, lastActivityAt: ago(20 * MINUTE) });
    expect((await pass(hung.id)).action).toMatchObject({
      kind: "transition",
      to: TaskState.FAILED,
      trigger: "stall_detected",
    });

    // Its repo's longer threshold still protects one that is only quiet.
    const patient = await insertRepo({ stallThresholdMs: 60 * MINUTE });
    const quiet = await insertTask({
      ...withPr,
      repoUrl: patient.repoUrl,
      lastActivityAt: ago(20 * MINUTE),
    });
    expect((await pass(quiet.id)).action.reason).toBe(otherwise);
  });
});

describe("quiet work belongs to one attempt", () => {
  const row = async (id: string) => (await db.select().from(tasks).where(eq(tasks.id, id)))[0];

  it("only the hold streaming the run records it", async () => {
    const before = ago(20 * MINUTE);
    const task = await insertTask({ ...streamed, lastActivityAt: ago(572_000), updatedAt: before });
    const at = new Date();

    // A hold that lost the run (queued again, taken by another instance).
    await recordTaskProgress(task.id, "api-1/hold-old", at);
    expect(await row(task.id)).toMatchObject({ lastProgressAt: null, updatedAt: before });

    await recordTaskProgress(task.id, streamed.attachedBy, at);
    // The stale sweep reads `updated_at`: working is reporting.
    expect(await row(task.id)).toMatchObject({ lastProgressAt: at, updatedAt: at });
  });

  it("a new attempt starts without the last one's", async () => {
    const task = await insertTask({ state: "provisioning", lastProgressAt: ago(MINUTE) });
    await transitionTask(task.id, TaskState.RUNNING, "test_attempt_started");
    const running = await row(task.id);
    expect(running.lastProgressAt).toBeNull();
    expect(running.lastActivityAt).toBeInstanceOf(Date);
  });
});
