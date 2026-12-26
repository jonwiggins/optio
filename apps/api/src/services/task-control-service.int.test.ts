/**
 * Integration tests for controlTask's resume / restart / retry paths against
 * this file's private Postgres database: each of them starts a fresh run of a
 * task whose previous run already opened a PR. The primary PR must stay on the
 * row (a PR attached from the inbox on a non-task branch would otherwise lose
 * its tracking), but it is marked inherited so reconcile's RUNNING promotion
 * (pr_url_set_while_running) cannot misread the OLD PR as just detected.
 *
 * The marker is written with the queued transition itself, so a concurrent
 * retry reads the same row the HTTP response reports. A new detection clears
 * it and the new PR becomes primary.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { PR_INHERITED_METADATA_KEY, TaskState, isPrInherited } from "@optio/shared";
import { getTask, updateTaskPr } from "./task-service.js";
import { adoptTaskPrs } from "./task-pr-service.js";
import { controlTask } from "./task-control-service.js";
import { db } from "../db/client.js";
import { taskPrs } from "../db/schema.js";
import { insertTask } from "../test-utils/integration/fixtures.js";

const PR_URL = "https://github.com/it-org/it-repo/pull/42";

beforeAll(async () => {
  // The queue workers must be loaded before their singletons spin up.
  await import("../workers/task-worker.js");
});

afterAll(async () => {
  const { taskQueue } = await import("../workers/task-worker.js");
  await taskQueue.close();
});

/** A task shaped like one that came out of a previous successful PR run. */
async function insertPriorPrTask(state: "failed" | "pr_opened") {
  return insertTask({
    state,
    sessionId: "prior-session",
    containerId: "pod-old",
    startedAt: new Date(),
    prUrl: PR_URL,
    prNumber: 42,
    prState: "open",
    prChecksStatus: "failing",
    prReviewStatus: "changes_requested",
    prReviewComments: "please fix X",
  });
}

describe("controlTask marks the primary PR inherited when queueing a fresh run", () => {
  it.each([
    ["resume", "failed"],
    ["restart", "pr_opened"],
    ["retry", "failed"],
  ] as const)(
    "action=%s keeps the primary and the returned row matches storage",
    async (action, state) => {
      const task = await insertPriorPrTask(state);

      const returned = await controlTask(task.id, action, { prompt: `continue: ${action}` });
      const stored = await getTask(task.id);

      expect(stored?.state).toBe(TaskState.QUEUED);
      expect(stored?.prUrl).toBe(PR_URL);
      expect(stored?.prNumber).toBe(42);
      expect(isPrInherited(stored?.metadata)).toBe(true);
      // The transition and the inheritance marker commit together: a retry's
      // response cannot report the pre-reset row.
      expect(returned).toMatchObject({
        state: TaskState.QUEUED,
        prUrl: PR_URL,
        metadata: expect.objectContaining({ [PR_INHERITED_METADATA_KEY]: true }),
      });
    },
  );
});

describe("a PR attached from the inbox keeps its primary across a fresh run", () => {
  it("re-adopting the attached PR leaves the primary and its inherited marker intact", async () => {
    const task = await insertPriorPrTask("pr_opened");
    await db.insert(taskPrs).values({
      taskId: task.id,
      repoUrl: task.repoUrl,
      number: 42,
      url: PR_URL,
      headBranch: "feature/foo",
      source: "attached",
    });

    await controlTask(task.id, "restart");

    const adoption = await adoptTaskPrs(task.id, [
      {
        url: PR_URL,
        number: 42,
        headBranch: "feature/foo",
        headRepo: null,
        baseBranch: "main",
        state: "open",
        source: "attached",
      },
    ]);
    expect(adoption.primaryUrl).toBe(PR_URL);
    const stored = await getTask(task.id);
    expect(stored?.prUrl).toBe(PR_URL);
    expect(isPrInherited(stored?.metadata)).toBe(true);
  });

  it("marks a PR attached while the requeue waits for the row lock as inherited", async () => {
    const task = await insertTask({ state: "failed" });
    let attempt!: Promise<unknown>;
    await db.transaction(async (tx) => {
      // The attachment's write (as adoptTaskPrs issues it), held uncommitted:
      // the requeue's unlocked read still sees a failed task without a PR and
      // only blocks when resetRunAttempt takes the row lock.
      const [marker] = await tx.execute(sql`
        UPDATE tasks
        SET pr_url = ${PR_URL}, pr_number = 42,
            metadata = COALESCE(metadata, '{}'::jsonb) - ${PR_INHERITED_METADATA_KEY}::text
        WHERE id = ${task.id}
        RETURNING pg_backend_pid() AS pid`);
      attempt = controlTask(task.id, "retry").then(
        () => null,
        (err: unknown) => err,
      );
      await vi.waitFor(
        async () => {
          const blocked = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND ${marker.pid}::int = ANY(pg_blocking_pids(pid))`);
          expect(blocked).toHaveLength(1);
        },
        { timeout: 5000 },
      );
    });
    expect(await attempt).toBeNull();

    const stored = await getTask(task.id);
    expect(stored?.state).toBe(TaskState.QUEUED);
    expect(stored?.prUrl).toBe(PR_URL);
    expect(isPrInherited(stored?.metadata)).toBe(true);
  });

  it("keeps metadata written while the requeue waits for the row lock", async () => {
    const task = await insertPriorPrTask("failed");
    let attempt!: Promise<unknown>;
    await db.transaction(async (tx) => {
      // A concurrent metadata write (as rememberRunContext issues it), held
      // uncommitted while the requeue reads the row and waits for its lock.
      const [marker] = await tx.execute(sql`
        UPDATE tasks
        SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"run":{"isReviewTask":false}}'::jsonb
        WHERE id = ${task.id}
        RETURNING pg_backend_pid() AS pid`);
      attempt = controlTask(task.id, "retry").then(
        () => null,
        (err: unknown) => err,
      );
      await vi.waitFor(
        async () => {
          const blocked = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND ${marker.pid}::int = ANY(pg_blocking_pids(pid))`);
          expect(blocked).toHaveLength(1);
        },
        { timeout: 5000 },
      );
    });
    expect(await attempt).toBeNull();

    const stored = await getTask(task.id);
    expect(stored?.state).toBe(TaskState.QUEUED);
    expect(isPrInherited(stored?.metadata)).toBe(true);
    expect(stored?.metadata).toMatchObject({ run: { isReviewTask: false } });
  });

  it("a newly detected PR clears the marker so reconcile can promote it", async () => {
    const task = await insertPriorPrTask("failed");
    await controlTask(task.id, "retry");
    expect(isPrInherited((await getTask(task.id))?.metadata)).toBe(true);

    await updateTaskPr(task.id, "https://github.com/it-org/it-repo/pull/43");

    const stored = await getTask(task.id);
    expect(stored?.prUrl).toBe("https://github.com/it-org/it-repo/pull/43");
    expect(isPrInherited(stored?.metadata)).toBe(false);
  });

  it("a queued transition without a PR clears a stale marker and keeps other metadata", async () => {
    const task = await insertTask({
      state: "failed",
      metadata: { [PR_INHERITED_METADATA_KEY]: true, keep: "yes" },
    });

    const returned = await controlTask(task.id, "retry");

    const stored = await getTask(task.id);
    expect(stored?.state).toBe(TaskState.QUEUED);
    expect(isPrInherited(stored?.metadata)).toBe(false);
    expect(stored?.metadata).toMatchObject({ keep: "yes" });
    expect(returned).toMatchObject({ state: TaskState.QUEUED, metadata: { keep: "yes" } });
    expect(isPrInherited((returned as { metadata?: Record<string, unknown> }).metadata)).toBe(
      false,
    );
  });

  it("a newly detected PR preserves metadata written while updateTaskPr waits for the row lock", async () => {
    const task = await insertTask({
      state: "failed",
      prUrl: PR_URL,
      prNumber: 42,
      metadata: { [PR_INHERITED_METADATA_KEY]: true },
    });
    let detection!: Promise<unknown>;
    await db.transaction(async (tx) => {
      // Another metadata writer (as rememberRunContext issues it), held
      // uncommitted while the detection waits on the row's lock.
      const [marker] = await tx.execute(sql`
        UPDATE tasks
        SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"keep":true}'::jsonb
        WHERE id = ${task.id}
        RETURNING pg_backend_pid() AS pid`);
      detection = updateTaskPr(task.id, "https://github.com/it-org/it-repo/pull/43");
      await vi.waitFor(
        async () => {
          const blocked = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND ${marker.pid}::int = ANY(pg_blocking_pids(pid))`);
          expect(blocked).toHaveLength(1);
        },
        { timeout: 5000 },
      );
    });
    await detection;

    const stored = await getTask(task.id);
    expect(stored?.prUrl).toBe("https://github.com/it-org/it-repo/pull/43");
    expect(isPrInherited(stored?.metadata)).toBe(false);
    expect(stored?.metadata).toMatchObject({ keep: true });
  });
});
