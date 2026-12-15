/**
 * E2E: stall detection tells quiet work from a stuck agent (issue #1014),
 * through the real API server — the workflow worker streaming a run, its
 * watch of the run's processes, the reconciler's snapshot and decision.
 *
 * The stall threshold is six seconds here, so nothing waits for minutes:
 *
 *  - an agent that prints nothing for more than twice the threshold while
 *    its process is working (`[[mock:busy:MS]]`: a commit hook's typecheck)
 *    is left alone and completes;
 *  - an agent that prints nothing and does nothing (`[[mock:sleep:MS]]`: a
 *    stuck command) is failed as stalled, with its stream still open.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startApiServer, waitFor, type ApiServerHandle } from "../src/test-utils/e2e/api-server.js";

const STALL_THRESHOLD_MS = 6_000;

let server: ApiServerHandle;

beforeAll(async () => {
  server = await startApiServer({
    env: {
      OPTIO_STALL_THRESHOLD_MS: String(STALL_THRESHOLD_MS),
      // The pass that judges a silent run: every 2 s instead of every 5 min.
      OPTIO_RECONCILE_RESYNC_INTERVAL: "2000",
    },
  });
}, 150_000);

afterAll(async () => {
  await server?.stop();
});

async function api<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(`${server.baseUrl}${path}`, {
    headers: { "content-type": "application/json" },
    ...init,
  });
  return { status: res.status, body: (await res.json()) as T };
}

interface RunBody {
  run: { id: string; state: string; errorMessage: string | null };
}

/** Starts a run of a new Job whose agent plays `prompt`; maxRetries 0 keeps a failed run failed. */
async function startJobRun(name: string, prompt: string): Promise<string> {
  const job = await api<{ workflow: { id: string } }>("/api/jobs", {
    method: "POST",
    body: JSON.stringify({
      name,
      promptTemplate: prompt,
      agentRuntime: "claude-code",
      maxRetries: 0,
    }),
  });
  expect(job.status).toBe(201);
  const run = await api<RunBody>(`/api/jobs/${job.body.workflow.id}/runs`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  expect(run.status).toBe(201);
  return run.body.run.id;
}

async function waitForRunState(runId: string, states: string[]): Promise<RunBody["run"]> {
  return waitFor(
    async () => {
      const { body } = await api<RunBody>(`/api/workflow-runs/${runId}`);
      return states.includes(body.run.state) ? body.run : null;
    },
    { timeoutMs: 90_000, label: `run ${runId} → ${states.join("|")} \nserver logs:\n` },
  );
}

describe("stall detection: quiet work and stuck agents", () => {
  it("an agent working silently past the stall threshold completes; a stuck one is failed as stalled", async () => {
    const quietMs = STALL_THRESHOLD_MS * 2 + 3_000;
    const startedAt = Date.now();
    const [working, stuck] = await Promise.all([
      startJobRun("e2e quiet work", `Commit with a slow hook [[mock:busy:${quietMs}]]`),
      startJobRun("e2e stuck command", "Wait on nothing [[mock:sleep:120000]]"),
    ]);

    const stalled = await waitForRunState(stuck, ["completed", "failed"]);
    expect(stalled.state).toBe("failed");
    expect(stalled.errorMessage).toMatch(/^Agent stalled: no activity for \d+s/);
    // Bounded: failed at about the threshold, long before its two minutes were up.
    expect(Date.now() - startedAt).toBeLessThan(60_000);

    const done = await waitForRunState(working, ["completed", "failed"]);
    expect(done.errorMessage).toBeNull();
    expect(done.state).toBe("completed");
    // It really was silent for longer than the threshold.
    expect(Date.now() - startedAt).toBeGreaterThan(quietMs);
  }, 150_000);
});
