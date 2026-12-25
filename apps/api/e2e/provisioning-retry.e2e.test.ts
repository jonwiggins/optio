/**
 * E2E: a run whose pod can't be created is tried again after a wait, five
 * times, whoever wakes it. A Repo Task and a Job run each go through: one
 * start and then the wait, the same after an API restart, a start from the
 * resync alone when the queue lost the retry's job, the cap, and a person's
 * Retry, which starts at once and has every retry again.
 */
import { Queue } from "bullmq";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getBullMQOptions } from "../src/services/redis-config.js";
import { startApiServer, waitFor, type ApiServerHandle } from "../src/test-utils/e2e/api-server.js";

const REPO = "https://github.com/e2e-org/no-quota";
const NO_PODS = { OPTIO_FAKE_CREATE_ERROR: "HTTP-Code: 403 pods is forbidden: exceeded quota" };
const sql = postgres(process.env.DATABASE_URL!, { max: 2, onnotice: () => {} });
const reconcile = new Queue("reconcile", getBullMQOptions());
let server: ApiServerHandle;

async function post(path: string, body: unknown = {}) {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.ok, `${path}: ${text}`).toBe(true);
  return JSON.parse(text);
}

const get = async (path: string) => (await fetch(`${server.baseUrl}${path}`)).json();
const settle = () => new Promise((r) => setTimeout(r, 5_000));

async function restart(env: Record<string, string>) {
  await server?.stop();
  server = await startApiServer({ env });
}

/** How often the run was started, and what its row says now. */
async function read(id: string) {
  const [{ starts }] = await sql`SELECT count(*)::int AS starts FROM starts WHERE run = ${id}`;
  const [row] = await sql`
    SELECT state::text AS state, provisioning_retries AS retries,
      extract(epoch FROM reconcile_backoff_until - now())::float AS wait
    FROM tasks WHERE id = ${id}`;
  return { starts, state: row.state, retries: row.retries, wait: row.wait };
}

const startsReach = (id: string, starts: number, state: string) =>
  waitFor(
    async () => {
      const now = await read(id);
      return now.starts >= starts && now.state === state ? now : null;
    },
    { label: `${starts} starts, then ${state}` },
  );

beforeAll(async () => {
  await restart(NO_PODS);
  for (const name of ["ANTHROPIC_API_KEY", "GITHUB_TOKEN"])
    await post("/api/secrets", { name, value: `e2e-dummy-${name}`, scope: "global" });
  await post("/api/repos", { repoUrl: REPO, fullName: "e2e-org/no-quota", defaultBranch: "main" });
  // A task is claimed into `provisioning`, a Job run into `running`.
  await sql.unsafe(`
    CREATE TABLE starts (run uuid);
    CREATE FUNCTION note_start() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO starts VALUES (NEW.id); RETURN NULL; END $$;
    CREATE TRIGGER note_start AFTER UPDATE ON tasks FOR EACH ROW
      WHEN (OLD.state::text = 'queued' AND NEW.state::text IN ('provisioning', 'running'))
      EXECUTE FUNCTION note_start();`);
}, 150_000);

afterAll(async () => {
  await server?.stop();
  await reconcile.close();
  await sql.end({ timeout: 5 });
});

const kinds = [
  {
    kind: "repo",
    queue: "tasks",
    start: async () =>
      (
        await post("/api/tasks", {
          title: "t",
          prompt: "p",
          repoUrl: REPO,
          agentType: "claude-code",
        })
      ).task.id as string,
    retry: (id: string) => post(`/api/tasks/${id}/retry`),
    cancel: (id: string) => post(`/api/tasks/${id}/cancel`),
    reason: async (id: string) => (await get(`/api/tasks/${id}`)).pendingReason,
    cancelled: "cancelled",
    // Its agent ran and opened no PR.
    ended: "needs_attention",
  },
  {
    kind: "standalone",
    queue: "workflow-runs",
    start: async () => {
      const job = { name: "j", promptTemplate: "p", agentRuntime: "claude-code", maxRetries: 0 };
      const { workflow } = await post("/api/jobs", job);
      return (await post(`/api/jobs/${workflow.id}/runs`)).run.id as string;
    },
    retry: (id: string) => post(`/api/workflow-runs/${id}/retry`),
    cancel: (id: string) => post(`/api/workflow-runs/${id}/cancel`),
    reason: async (id: string) => (await get(`/api/workflow-runs/${id}`)).run.errorMessage,
    cancelled: "failed",
    ended: "completed",
  },
];

it.each(kinds)(
  "waits between the retries of a $kind run, and stops after five",
  async ({ kind, queue, start, retry, reason, ended }) => {
    await restart(NO_PODS);
    const id = await start();
    await startsReach(id, 1, "queued");
    await settle();
    const waiting = await read(id);
    expect(waiting).toMatchObject({ starts: 1, state: "queued", retries: 1 });
    expect(waiting.wait).toBeGreaterThan(15);
    expect(waiting.wait).toBeLessThan(35);
    expect(await reason(id)).toMatch(
      /^Couldn't start: .*exceeded quota\. Trying again at \d\d:\d\d UTC \(retry 1 of 5\)\.$/,
    );

    // Another API instance finds it queued: it waits all the same.
    await restart(NO_PODS);
    await settle();
    expect(await read(id)).toMatchObject({ starts: 1, retries: 1 });

    // The wait is over and the queue lost the retry: the boot's resync starts it, once.
    await server.stop();
    const jobs = new Queue(queue, getBullMQOptions());
    await jobs.obliterate({ force: true });
    await jobs.close();
    await sql`UPDATE tasks SET reconcile_backoff_until = now() WHERE id = ${id}`;
    await restart(NO_PODS);
    await startsReach(id, 2, "queued");
    await settle();
    expect(await read(id)).toMatchObject({ starts: 2, retries: 2 });

    // Each wait is longer than the last; after the fifth retry it fails.
    for (const [starts, minutes] of [
      [3, 2],
      [4, 5],
      [5, 10],
      [6, null],
    ] as const) {
      await sql`UPDATE tasks SET reconcile_backoff_until = now() WHERE id = ${id}`;
      await reconcile.add("reconcile", { ref: { kind, id }, reason: "test" });
      const { wait } = await startsReach(id, starts, minutes ? "queued" : "failed");
      if (minutes) expect(Math.floor(wait / 60 + 0.1)).toBe(minutes);
    }
    await settle();
    expect(await read(id)).toMatchObject({ starts: 6, state: "failed" });

    // A person's Retry: at once, and with its retries again.
    await retry(id);
    await waitFor(async () => (await read(id)).starts === 7, { timeoutMs: 5_000 });
    await settle();
    expect(await read(id)).toMatchObject({ starts: 7, state: "queued", retries: 1 });

    // Pods can be created again: the agent starts, and the count with it.
    await restart({});
    await sql`UPDATE tasks SET reconcile_backoff_until = now() WHERE id = ${id}`;
    await reconcile.add("reconcile", { ref: { kind, id }, reason: "test" });
    await startsReach(id, 8, ended);
    expect(await read(id)).toMatchObject({ starts: 8, retries: 0, wait: null });
  },
  240_000,
);

it.each(kinds)("cancels a waiting $kind run at once", async ({ start, cancel, cancelled }) => {
  await restart(NO_PODS);
  const id = await start();
  await startsReach(id, 1, "queued");
  await cancel(id);
  await sql`UPDATE tasks SET reconcile_backoff_until = now() WHERE id = ${id}`;
  await settle();
  expect(await read(id)).toMatchObject({ starts: 1, state: cancelled });
});

it("starts a waiting task at once when a person asks for it now", async () => {
  await restart(NO_PODS);
  const id = await kinds[0].start();
  await startsReach(id, 1, "queued");
  await post(`/api/tasks/${id}/run-now`);
  await waitFor(async () => (await read(id)).starts === 2, { timeoutMs: 5_000 });
});

it.each(kinds)("fails a $kind run at once when waiting can't help", async ({ start }) => {
  await restart({ OPTIO_FAKE_CREATE_ERROR: "ErrImageNeverPull: the image is not on the node" });
  const id = await start();
  await startsReach(id, 1, "failed");
  await settle();
  expect(await read(id)).toMatchObject({ starts: 1, state: "failed", retries: 0 });
});
