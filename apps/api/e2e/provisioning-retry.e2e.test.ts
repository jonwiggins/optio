/**
 * E2E: a run whose pod can't be created is tried again after a wait, five
 * times, whoever wakes it. A Repo Task and a Job run each go through: one
 * start and then the wait, the same after an API restart, a start from the
 * resync alone when the queue lost the retry's job, the cap, and a person's
 * Retry, which starts at once and has every retry again. A run held for
 * another reason, or waiting for another run's pod, is not in that wait; one
 * whose API instance went away, or whose pod nobody is making, is.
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
/** A dead instance's runs are found in seconds, not a minute. */
const FAST_SWEEP = { OPTIO_ATTACH_LEASE_MS: "3000", OPTIO_ATTACH_SWEEP_INTERVAL_MS: "1000" };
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
  if (server) {
    // Nobody waits for a pod the test before left half made, nor for the
    // health sweep of an instance it killed.
    await sql`DELETE FROM agent_pods`;
    await sql`DELETE FROM leases`;
  }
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

const startsReachAny = (id: string, starts: number) =>
  waitFor(async () => {
    const now = await read(id);
    return now.starts >= starts ? now : null;
  });

/** Makes the database refuse the writes to a run that `when` names. */
const refuseWrites = (when: string) =>
  sql.unsafe(`
    CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'could not extend file' USING ERRCODE = '53100'; END $$;
    CREATE TRIGGER refuse BEFORE UPDATE ON tasks FOR EACH ROW WHEN (${when})
      EXECUTE FUNCTION refuse();`);
const allowWrites = () => sql`DROP TRIGGER refuse ON tasks`;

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

/** The runs of the tests before stay out of the way. */
const othersWait = () => sql`
  UPDATE tasks SET provisioning_retry_at = now() + interval '1 hour',
    reconcile_backoff_until = now() + interval '1 hour' WHERE state = 'queued'`;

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
  await othersWait();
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

it.each(kinds)(
  "starts a $kind run again at once when its API goes away, then with waits, and not forever",
  async ({ kind, start }) => {
    const slow = { OPTIO_FAKE_CREATE_DELAY_MS: "60000" };
    await restart(slow);
    const id = await start();
    const state = (await startsReachAny(id, 1)).state;
    const crash = async () => {
      await server.kill("SIGKILL");
      server = await startApiServer({ env: slow });
      // As the attach sweep finds it, without the wait for the lease and the sweep.
      await sql`UPDATE tasks SET attach_lease_until = now() - interval '1 second' WHERE id = ${id}`;
      await reconcile.add("reconcile", { ref: { kind, id }, reason: "test" });
    };

    // One restart costs a healthy run nothing.
    await crash();
    expect(await startsReach(id, 2, state)).toMatchObject({ retries: 1, wait: null });

    await crash();
    const waiting = await startsReach(id, 2, "queued");
    expect(waiting.retries).toBe(2);
    expect(waiting.wait).toBeGreaterThan(15);
    await settle();
    expect((await read(id)).starts).toBe(2);

    // Its last retry, interrupted too.
    await sql`UPDATE tasks SET provisioning_retries = 5 WHERE id = ${id}`;
    await waitIsOver(id);
    await startsReach(id, 3, state);
    await crash();
    await startsReach(id, 3, "failed");
    await settle();
    expect(await read(id)).toMatchObject({ starts: 3, state: "failed" });
  },
  240_000,
);

it.each(kinds)("counts a failed start of a $kind run it couldn't write down", async ({ start }) => {
  await restart({ ...NO_PODS, ...FAST_SWEEP });
  await refuseWrites("NEW.provisioning_error LIKE '%quota%'");
  try {
    const id = await start();
    const { wait } = await waitFor(
      async () => {
        const now = await read(id);
        return now.retries === 2 && now.state === "queued" ? now : null;
      },
      { timeoutMs: 90_000 },
    );
    expect(wait).toBeGreaterThan(15);
    await settle();
    expect(await read(id)).toMatchObject({ starts: 2, retries: 2, state: "queued" });
  } finally {
    await allowWrites();
  }
});

it("leaves a task's new attempt alone when the one before a Redo fails", async () => {
  await othersWait();
  await restart({ ...NO_PODS, OPTIO_FAKE_CREATE_DELAY_MS: "8000" });
  const id = await task();
  await startsReach(id, 1, "provisioning");
  await new Promise((r) => setTimeout(r, 4_000));
  await post(`/api/tasks/${id}/force-redo`);
  await startsReach(id, 2, "provisioning");
  // The first attempt's pod has failed by now. The second was waiting for
  // it, so it makes one itself, with no retry spent: that one's failure counts.
  expect(await startsReach(id, 3, "provisioning")).toMatchObject({ starts: 3, retries: 0 });
  expect(await startsReach(id, 3, "queued")).toMatchObject({ starts: 3, retries: 1 });
});

it("shows neither a run's secrets nor its prompt as the reason, nor goes by the prompt", async () => {
  await restart({
    OPTIO_LOG_REDACT_SECRETS: "true",
    OPTIO_FAKE_CREATE_ERROR: "refused for key e2e-dummy-ANTHROPIC_API_KEY",
  });
  for (const { start, read: show } of kinds) {
    const id = await start();
    const reason = await waitFor(async () => {
      const { pendingReason } = await show(id);
      return pendingReason?.startsWith("Couldn't start") && pendingReason;
    });
    expect(reason).toContain("refused for key [redacted:ANTHROPIC_API_KEY]");
    const [{ told }] = await sql`
      SELECT count(*)::int AS told FROM task_events WHERE message LIKE '%e2e-dummy%'`;
    expect(told).toBe(0);
  }

  // A write that fails, of a prompt that reads like a failure not worth a retry.
  await refuseWrites("NEW.kind = 'standalone' AND NEW.prompt LIKE 'PRIVATE%'");
  try {
    const promptTemplate = "PRIVATE: fix Secret not found: FOO";
    const job = { name: "private", promptTemplate, agentRuntime: "claude-code", maxRetries: 0 };
    const id = await jobRun((await post("/api/jobs", job)).workflow.id);
    // Failed for good, had its prompt been read as the cause.
    expect(await startsReach(id, 1, "queued")).toMatchObject({ retries: 1 });
    const { run } = await get(`/api/workflow-runs/${id}`);
    expect(run.pendingReason).toContain("Couldn't start: Database query failed (53100).");
  } finally {
    await allowWrites();
  }
});

it("stops waiting for a pod its controller never makes", async () => {
  await othersWait();
  await restart({ OPTIO_PROVISIONING_WAIT_MS: "4000" });
  await othersWait();
  await startsReach(await task(), 1, "needs_attention");
  // What a quota's refusal of a StatefulSet's pod leaves: a row with the pod's
  // name, which every health sweep puts back to `provisioning`.
  await sql`
    UPDATE agent_pods SET managed_by = 'statefulset', pod_name = 'refused-0', pod_id = 'refused-0',
      state = 'error', active_count = 0`;
  const swept = async () =>
    (await sql`SELECT 1 FROM agent_pods WHERE state = 'provisioning' AND error_message <> ''`)[0];
  await waitFor(swept, { label: "the health sweep" });
  const id = await task();
  expect(await startsReach(id, 1, "queued")).toMatchObject({ retries: 1 });
  await settle();
  const waiting = await read(id);
  expect(waiting).toMatchObject({ starts: 1, retries: 1, state: "queued" });
  expect(waiting.wait).toBeGreaterThan(15);
  for (let starts = 2; starts <= 6; starts++) {
    await waitIsOver(id);
    await reconcile.add("reconcile", { ref: { kind: "repo", id }, reason: "test" });
    await startsReach(id, starts, starts === 6 ? "failed" : "queued");
  }
}, 180_000);

it.each(kinds)(
  "spends no retry of a $kind run on a shared pod that is slow to come up",
  async ({ startTwo, ended }) => {
    await othersWait();
    await restart({ OPTIO_PROVISIONING_WAIT_MS: "1000", OPTIO_FAKE_CREATE_DELAY_MS: "25000" });
    await othersWait();
    const ids = await startTwo();
    // More waits in vain than there are retries.
    await waitFor(async () => (await Promise.all(ids.map(read))).some((r) => r.starts > 6), {
      label: "the other run picked again and again",
    });
    for (const run of await Promise.all(ids.map(read))) expect(run.retries).toBe(0);
    await Promise.all(ids.map((id) => startsReach(id, 1, ended)));
  },
  120_000,
);

const podIs = (state: string) =>
  waitFor(async () => (await sql`SELECT 1 FROM agent_pods WHERE state::text = ${state}`)[0], {
    label: `a pod that is ${state}`,
  });

/** A cancel while a run's pod comes up: the run ends there, whether the pod comes or not. */
it.each(
  kinds.flatMap((k) => [
    { ...k, pod: "comes up", env: {} },
    { ...k, pod: "fails", env: NO_PODS },
  ]),
)(
  "cancels a $kind run whose pod is being made, then $pod",
  async ({ start, cancel, cancelled, env }) => {
    await othersWait();
    await restart({ ...env, OPTIO_FAKE_CREATE_DELAY_MS: "6000" });
    await othersWait();
    const id = await start();
    await startsReachAny(id, 1);
    await podIs("provisioning");
    await cancel(id);
    expect(await read(id)).toMatchObject({ starts: 1, state: cancelled });

    await podIs(env === NO_PODS ? "error" : "ready");
    await settle();
    expect(await read(id)).toMatchObject({ starts: 1, state: cancelled, retries: 0 });
    if (env !== NO_PODS)
      expect((await sql`SELECT active_count FROM agent_pods`)[0].active_count).toBe(0);
    // No agent was ever started for it.
    const [run] = await sql`SELECT exec_state, exec_pid FROM tasks WHERE id = ${id}`;
    expect(run).toEqual({ exec_state: null, exec_pid: null });
  },
  60_000,
);

it("cancels a task whose pod is being made with every other active one", async () => {
  await restart({ OPTIO_FAKE_CREATE_DELAY_MS: "6000" });
  const id = await task();
  await startsReach(id, 1, "provisioning");
  const { cancelled, total } = await post("/api/tasks/bulk/cancel-active");
  expect(cancelled).toBe(total);
  expect((await read(id)).state).toBe("cancelled");
});

it("gives a resumed task its message once, however often its pod fails to start", async () => {
  const cost = async (id: string) =>
    Number((await sql`SELECT cost_usd FROM tasks WHERE id = ${id}`)[0].cost_usd);
  const wake = (id: string) =>
    reconcile.add("reconcile", { ref: { kind: "repo", id }, reason: "test" });
  await othersWait();
  await restart({});
  await othersWait();
  const id = await task();
  await startsReach(id, 1, "needs_attention");
  expect(await cost(id)).toBeCloseTo(0.0123);

  // The agent that gets the message costs 0.5, one that doesn't 0.0123.
  await restart(NO_PODS);
  await post(`/api/tasks/${id}/resume`, { prompt: "[[mock:cost:0.5]] Address the review" });
  await startsReach(id, 2, "queued");
  // It waits with the task, and nobody is shown it.
  const [{ waits }] = await sql`
    SELECT metadata->'resume'->>'resumePrompt' AS waits FROM tasks WHERE id = ${id}`;
  expect(waits).toContain("Address the review");
  for (const path of [
    `/api/tasks/${id}`,
    "/api/tasks",
    "/api/tasks?type=all",
    "/api/tasks/search",
    `/api/work/${id}`,
  ]) {
    const shown = JSON.stringify(await get(path));
    expect(shown, path).toContain(id);
    expect(shown, path).not.toContain("Address the review");
  }
  // Whoever starts it again: the reconciler, or a person who asks for it now.
  await waitIsOver(id);
  await wake(id);
  await startsReach(id, 3, "queued");
  await post(`/api/tasks/${id}/run-now`);
  await startsReach(id, 4, "queued");
  await restart({});
  await othersWait();
  await waitIsOver(id);
  await wake(id);
  await startsReach(id, 5, "needs_attention");
  expect(await cost(id)).toBeCloseTo(0.5123);

  // It has had its message: the next start is without it.
  await post(`/api/tasks/${id}/retry`);
  await startsReach(id, 6, "needs_attention");
  expect(await cost(id)).toBeCloseTo(0.5246);
}, 120_000);

it("doesn't keep a message for later when the task turns out to have its PR", async () => {
  await othersWait();
  await restart({});
  await othersWait();
  const id = await task();
  await startsReach(id, 1, "needs_attention");
  await sql`UPDATE tasks SET session_id = NULL WHERE id = ${id}`;
  // GitHub, asked for the open PRs of the task's branch, has one.
  const pr = { html_url: "https://github.com/e2e-org/no-quota/pull/7", number: 7, state: "open" };
  const github = `const real = fetch; globalThis.fetch = (url, init) =>
    String(url?.url ?? url).includes("/e2e-org/no-quota/pulls?")
      ? Promise.resolve(Response.json([${JSON.stringify({ ...pr, head: {}, base: {}, user: {} })}]))
      : real(url, init);`;
  await restart({ NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(github)}` });
  await othersWait();
  await post(`/api/tasks/${id}/resume`, { prompt: "Address the review" });
  await startsReach(id, 2, "pr_opened");
  const [{ waits }] = await sql`SELECT metadata->'resume' AS waits FROM tasks WHERE id = ${id}`;
  expect(waits).toBeNull();
}, 60_000);
