/**
 * E2E: a run whose pod can't be recorded. The database refuses the insert
 * (its disk is full), and a Repo Task, a Job run, a persistent agent's turn
 * and a PR review each name the failure in what they store and answer,
 * never the query or its values — and are retried as for any other trouble.
 */
import { Queue } from "bullmq";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getBullMQOptions } from "../src/services/redis-config.js";
import { startApiServer, waitFor, type ApiServerHandle } from "../src/test-utils/e2e/api-server.js";

const FAILED = "Database query failed (53100)";
const REPO = "https://github.com/e2e-org/full-disk";
const sql = postgres(process.env.DATABASE_URL!, { max: 2, onnotice: () => {} });
let server: ApiServerHandle;

async function api(path: string, body?: unknown): Promise<string> {
  const res = await fetch(`${server.baseUrl}${path}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  expect(res.ok, `${path}: ${text}`).toBe(true);
  return text;
}

/** Waits until what these paths answer names the failure; none may quote the query. */
async function answersFailure(...paths: string[]): Promise<void> {
  await waitFor(
    async () => (await Promise.all(paths.map((p) => api(p)))).join().includes("53100"),
    {
      timeoutMs: 60_000,
      label: `${paths[0]} fails\n${server.logs().split("\n").slice(-20).join("\n")}`,
    },
  );
  const said = (await Promise.all(paths.map((p) => api(p)))).join("\n");
  expect(said).toContain(FAILED);
  expect(said).not.toMatch(/Failed query|insert into|params:/i);
}

beforeAll(async () => {
  server = await startApiServer();
  for (const name of ["ANTHROPIC_API_KEY", "GITHUB_TOKEN"])
    await api("/api/secrets", { name, value: `e2e-dummy-${name}`, scope: "global" });
  await api("/api/repos", { repoUrl: REPO, fullName: "e2e-org/full-disk", defaultBranch: "main" });
  await sql.unsafe(`
    CREATE FUNCTION disk_full() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'could not extend file' USING ERRCODE = '53100'; END $$;
    CREATE TRIGGER disk_full BEFORE INSERT ON agent_pods
      FOR EACH ROW EXECUTE FUNCTION disk_full();`);
}, 150_000);

afterAll(async () => {
  await server?.stop();
  await sql.end({ timeout: 5 });
});

it("names it on a Repo Task, which is queued again", async () => {
  const created = await api("/api/tasks", {
    title: "t",
    prompt: "p",
    repoUrl: REPO,
    agentType: "claude-code",
  });
  const { id } = JSON.parse(created).task;
  await answersFailure(`/api/tasks/${id}`, `/api/tasks/${id}/events`);
  await waitFor(
    async () =>
      (
        await sql`SELECT 1 FROM task_events WHERE task_id = ${id} AND trigger = 'provisioning_retry'`
      )[0],
  );
});

it("names it on a Job run, which is queued again", async () => {
  const job = JSON.parse(
    await api("/api/jobs", { name: "full", promptTemplate: "p", agentRuntime: "claude-code" }),
  );
  const { run } = JSON.parse(await api(`/api/jobs/${job.workflow.id}/runs`, {}));
  await answersFailure(`/api/workflow-runs/${run.id}`, `/api/jobs/${job.workflow.id}/runs`);
  await waitFor(
    async () =>
      (await sql`SELECT 1 FROM workflow_runs WHERE id = ${run.id} AND state = 'queued'`)[0],
  );
});

it("names it on a persistent agent and its turn", async () => {
  const { agent } = JSON.parse(
    await api("/api/persistent-agents", {
      slug: "full",
      name: "full",
      agentRuntime: "claude-code",
      initialPrompt: "p",
    }),
  );
  await answersFailure(`/api/persistent-agents/${agent.id}`);
  await answersFailure(`/api/persistent-agents/${agent.id}/turns`);
});

it("names it on a PR review", async () => {
  const [repo] = await sql`SELECT workspace_id FROM repos WHERE repo_url = ${REPO}`;
  const [review] = await sql`
    INSERT INTO pr_reviews (pr_url, pr_number, repo_owner, repo_name, repo_url, head_sha, state, workspace_id)
    VALUES (${`${REPO}/pull/1`}, 1, 'e2e-org', 'full-disk', ${REPO}, 'deadbeef', 'reviewing', ${repo.workspace_id})
    RETURNING id`;
  const [run] = await sql`
    INSERT INTO pr_review_runs (pr_review_id, kind, state, prompt, metadata)
    VALUES (${review.id}, 'initial', 'queued', 'p', '{}'::jsonb) RETURNING id`;
  const queue = new Queue("pr-review-runs", getBullMQOptions());
  try {
    await queue.add("process-pr-review-run", { runId: run.id }, { jobId: run.id });
    await answersFailure(`/api/pr-reviews/${review.id}/runs`);
    const [event] = await sql`
      SELECT message FROM pr_review_events
      WHERE pr_review_id = ${review.id} AND trigger = 'worker_exception'`;
    expect(event.message).toBe(FAILED);
  } finally {
    await queue.close();
  }
});
