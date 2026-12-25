/**
 * E2E: a run whose pod can't be created is tried again after a wait, five
 * times, whoever wakes it. A Repo Task and a Job run each go through: one
 * start and then the wait, the same after an API restart, a start from the
 * resync alone when the queue lost the retry's job, the cap, and a person's
 * Retry, which starts at once and has every retry again. A run held for
 * another reason, or waiting for another run's pod, is not in that wait.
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

const send = (method: string, path: string, body: unknown = {}) =>
  fetch(`${server.baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function post(path: string, body: unknown = {}) {
  const res = await send("POST", path, body);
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
      extract(epoch FROM provisioning_retry_at - now())::float AS wait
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

const waitIsOver = (id: string) => sql`
  UPDATE tasks SET provisioning_retry_at = now(), reconcile_backoff_until = now() WHERE id = ${id}`;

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

const task = async () => {
  const body = { title: "t", prompt: "p", repoUrl: REPO, agentType: "claude-code" };
  return (await post("/api/tasks", body)).task.id as string;
};
const newJob = async () => {
  const job = { name: "j", promptTemplate: "p", agentRuntime: "claude-code", maxRetries: 0 };
  return (await post("/api/jobs", job)).workflow.id as string;
};
const jobRun = async (job: string) => (await post(`/api/jobs/${job}/runs`)).run.id as string;

const kinds = [
  {
    kind: "repo",
    queue: "tasks",
    start: task,
    startTwo: async () => [await task(), await task()],
    retry: (id: string) => send("POST", `/api/tasks/${id}/retry`),
    cancel: (id: string) => post(`/api/tasks/${id}/cancel`),
    read: async (id: string) => {
      const { task, pendingReason } = await get(`/api/tasks/${id}`);
      return { errorMessage: task.errorMessage, pendingReason };
    },
    cancelled: "cancelled",
    // Its agent ran and opened no PR.
    ended: "needs_attention",
  },
  {
    kind: "standalone",
    queue: "workflow-runs",
    start: async () => jobRun(await newJob()),
    startTwo: async () => {
      const job = await newJob();
      return [await jobRun(job), await jobRun(job)];
    },
    retry: (id: string) => send("POST", `/api/workflow-runs/${id}/retry`),
    cancel: (id: string) => post(`/api/workflow-runs/${id}/cancel`),
    read: async (id: string) => (await get(`/api/workflow-runs/${id}`)).run,
    cancelled: "failed",
    ended: "completed",
  },
];

it.each(kinds)(
  "waits between the retries of a $kind run, and stops after five",
  async ({ kind, queue, start, retry, read: show, ended }) => {
    await restart(NO_PODS);
    const id = await start();
    await startsReach(id, 1, "queued");
    await settle();
    const waiting = await read(id);
    expect(waiting).toMatchObject({ starts: 1, state: "queued", retries: 1 });
    expect(waiting.wait).toBeGreaterThan(15);
    expect(waiting.wait).toBeLessThan(35);
    // It says so as something it waits for, not as a failure.
    expect(await show(id)).toMatchObject({
      errorMessage: null,
      pendingReason: expect.stringMatching(
        /^Couldn't start: .*exceeded quota\. Trying again at \d\d:\d\d UTC \(retry 1 of 5\)\.$/,
      ),
    });

    // Another API instance finds it queued: it waits all the same.
    await restart(NO_PODS);
    await settle();
    expect(await read(id)).toMatchObject({ starts: 1, retries: 1 });

    // The wait is over and the queue lost the retry: the boot's resync starts it, once.
    await server.stop();
    const jobs = new Queue(queue, getBullMQOptions());
    await jobs.obliterate({ force: true });
    await jobs.close();
    await waitIsOver(id);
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
      await waitIsOver(id);
      await reconcile.add("reconcile", { ref: { kind, id }, reason: "test" });
      const { wait } = await startsReach(id, starts, minutes ? "queued" : "failed");
      if (minutes) expect(Math.floor(wait / 60 + 0.1)).toBe(minutes);
    }
    await settle();
    expect(await read(id)).toMatchObject({ starts: 6, state: "failed" });

    // A person's Retry: at once, and with its retries again.
    expect((await retry(id)).status).toBe(200);
    await waitFor(async () => (await read(id)).starts === 7, { timeoutMs: 5_000 });
    await settle();
    expect(await read(id)).toMatchObject({ starts: 7, state: "queued", retries: 1 });

    // Pods can be created again: the agent starts, and the count with it.
    await restart({});
    await waitIsOver(id);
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
  await waitIsOver(id);
  await settle();
  expect(await read(id)).toMatchObject({ starts: 1, state: cancelled });
});

it.each(kinds)("starts a waiting $kind run at once on Retry", async ({ start, retry }) => {
  await restart(NO_PODS);
  const id = await start();
  await startsReach(id, 1, "queued");
  expect((await retry(id)).status).toBe(200);
  await waitFor(async () => (await read(id)).starts === 2, { timeoutMs: 5_000 });
  await settle();
  // Its first retry again.
  expect(await read(id)).toMatchObject({ starts: 2, state: "queued", retries: 1 });
});

it.each(kinds)(
  "starts a $kind run as soon as a pause is lifted, whatever it waited for before",
  async ({ kind, start, retry, read: show }) => {
    await restart(NO_PODS);
    const id = await start();
    await startsReach(id, 1, "queued");
    expect(
      (await send("PUT", "/api/agent-work/pause", { paused: true, reason: "test" })).status,
    ).toBe(200);
    try {
      await waitIsOver(id);
      await reconcile.add("reconcile", { ref: { kind, id }, reason: "test" });
      const held = await waitFor(async () => {
        const now = await show(id);
        return now.errorMessage ? now : null;
      });
      expect(held.pendingReason ?? "").not.toContain("Trying again");
      // Refused like any start a person asks for meanwhile.
      expect((await retry(id)).status).toBe(409);
      expect((await read(id)).starts).toBe(1);
    } finally {
      expect((await send("PUT", "/api/agent-work/pause", { paused: false })).status).toBe(200);
    }
    await waitFor(async () => (await read(id)).starts === 2, { timeoutMs: 5_000 });
  },
);

it.each(kinds)("spends no retry of a $kind run on another run's pod", async ({ startTwo }) => {
  await restart({ ...NO_PODS, OPTIO_FAKE_CREATE_DELAY_MS: "6000" });
  // The runs of the tests before stay out of the way.
  await sql`
    UPDATE tasks SET provisioning_retry_at = now() + interval '1 hour',
      reconcile_backoff_until = now() + interval '1 hour' WHERE state = 'queued'`;
  const ids = await startTwo();
  // One makes the pod and the other waits for it. When that fails, the
  // other makes one itself, and only then has a failed start of its own.
  await waitFor(async () => (await Promise.all(ids.map(read))).every((r) => r.retries > 0), {
    label: "both had a failed start",
  });
  await settle();
  const runs = (await Promise.all(ids.map(read))).sort((a, b) => a.starts - b.starts);
  expect(runs).toMatchObject([
    { starts: 1, state: "queued", retries: 1 },
    { starts: 2, state: "queued", retries: 1 },
  ]);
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
