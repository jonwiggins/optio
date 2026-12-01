/**
 * E2E: which provider keys let an OpenCode Repo Task through provisioning.
 *
 * OpenCode takes any one of its provider keys (`OPENCODE_PROVIDER_KEYS`), a
 * rule the task-worker applies itself (`opencodeRunSecrets`) rather than
 * through the adapter's required-secret list. Through the real server:
 *   - no provider key      → terminal `failed` at provisioning, one pickup,
 *                            no retry loop (the error names every key)
 *   - OPENCODE_API_KEY only → provisioning passes (#797)
 *   - Anthropic + OpenAI    → provisioning still passes
 *
 * The fake runtime only plays claude-shaped agents, so "provisioning passes"
 * is observed as the run reaching the agent start: the task leaves
 * `provisioning` by the fake's own refusal to play OpenCode, never by a
 * provisioning failure.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startApiServer, waitFor, type ApiServerHandle } from "../src/test-utils/e2e/api-server.js";

const REPO_URL = "https://github.com/e2e-org/e2e-opencode-keys-repo";
const REPO_FULL_NAME = "e2e-org/e2e-opencode-keys-repo";
const NO_KEY = "OpenCode needs one of";
const FAKE_REFUSAL = "FakeContainerRuntime only plays claude-code";

let server: ApiServerHandle;
let shimDir: string;

async function api<T = unknown>(
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${server.baseUrl}${path}`, {
    ...(init?.body ? { headers: { "content-type": "application/json" } } : {}),
    ...init,
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

async function storeSecret(name: string) {
  const res = await api("/api/secrets", {
    method: "POST",
    body: JSON.stringify({ name, value: `e2e-dummy-${name}`, scope: "global" }),
  });
  expect(res.status).toBe(201);
}

async function removeSecret(name: string) {
  const res = await api(`/api/secrets/${name}`, { method: "DELETE" });
  expect(res.status).toBeLessThan(300);
}

interface TaskRow {
  id: string;
  state: string;
  errorMessage: string | null;
}
interface TaskEvent {
  toState: string;
  trigger: string;
  message: string | null;
}

/** Start an OpenCode Repo Task and wait for it to end. */
async function runOpencodeTask(title: string): Promise<{ task: TaskRow; events: TaskEvent[] }> {
  const { status, body } = await api<{ task: TaskRow }>("/api/tasks", {
    method: "POST",
    body: JSON.stringify({
      title,
      prompt: "E2E scenario: OpenCode provider keys",
      repoUrl: REPO_URL,
      agentType: "opencode",
    }),
  });
  expect(status).toBe(201);
  const taskId = body.task.id;
  const task = await waitFor(
    async () => {
      const { body: got } = await api<{ task: TaskRow }>(`/api/tasks/${taskId}`);
      return got.task.state === "failed" ? got.task : null;
    },
    { timeoutMs: 90_000, label: `task ${taskId} → failed` },
  ).catch((err) => {
    throw new Error(
      `${err}\n--- server logs (tail) ---\n${server.logs().split("\n").slice(-40).join("\n")}`,
    );
  });
  const { body: got } = await api<{ events: TaskEvent[] }>(`/api/tasks/${taskId}/events`);
  return { task, events: got.events };
}

function expectReachedAgentStart({ task, events }: { task: TaskRow; events: TaskEvent[] }) {
  expect(task.errorMessage).toContain(FAKE_REFUSAL);
  expect(task.errorMessage).not.toContain(NO_KEY);
  expect(task.errorMessage).not.toContain("Secret not found");
  expect(events.filter((e) => e.trigger.startsWith("provisioning_"))).toEqual([]);
}

beforeAll(async () => {
  // No live cluster is touched: see repo-task.e2e.test.ts.
  shimDir = mkdtempSync(join(tmpdir(), "optio-e2e-kubectl-"));
  writeFileSync(join(shimDir, "kubectl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  server = await startApiServer({ env: { PATH: `${shimDir}:${process.env.PATH ?? ""}` } });

  await storeSecret("GITHUB_TOKEN");
  const { status } = await api("/api/repos", {
    method: "POST",
    body: JSON.stringify({ repoUrl: REPO_URL, fullName: REPO_FULL_NAME, defaultBranch: "main" }),
  });
  expect(status).toBe(201);
}, 150_000);

afterAll(async () => {
  await server?.stop();
  if (shimDir) rmSync(shimDir, { recursive: true, force: true });
});

describe("OpenCode Repo Task provider keys", () => {
  it("with no provider key, fails once at provisioning and names every accepted key", async () => {
    const { task, events } = await runOpencodeTask("OpenCode with no key");

    expect(task.errorMessage).toContain(NO_KEY);
    expect(task.errorMessage).toContain("OPENCODE_API_KEY");
    const failure = events.find((e) => e.trigger === "provisioning_permanent_failure");
    expect(failure?.toState).toBe("failed");
    expect(events.filter((e) => e.trigger === "worker_pickup")).toHaveLength(1);
    expect(events.filter((e) => e.trigger === "provisioning_retry")).toHaveLength(0);
  }, 120_000);

  it("with an OpenCode Zen / Go key alone, gets through provisioning", async () => {
    await storeSecret("OPENCODE_API_KEY");
    expectReachedAgentStart(await runOpencodeTask("OpenCode with a Zen key"));
  }, 120_000);

  it("with Anthropic and OpenAI keys and no others, still gets through provisioning", async () => {
    await removeSecret("OPENCODE_API_KEY");
    await storeSecret("ANTHROPIC_API_KEY");
    await storeSecret("OPENAI_API_KEY");
    expectReachedAgentStart(await runOpencodeTask("OpenCode with Anthropic and OpenAI keys"));
  }, 120_000);
});
