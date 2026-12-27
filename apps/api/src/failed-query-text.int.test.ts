/**
 * A failed query's text and values stay out of everything the API answers,
 * sends or stores: each case makes a real query fail on what someone wrote.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { buildServer } from "./server.js";
import { db } from "./db/client.js";
import { configSources, tasks, workflowRuns } from "./db/schema.js";
import * as configApply from "./services/config/apply.js";
import { syncEnvSource } from "./services/config/source.js";
import * as legacyChat from "./services/legacy-session-chat-service.js";
import { registerHost } from "./services/local-host-service.js";
import * as relay from "./services/local-relay.js";
import { dispatchLocalTask, dispatchLocalWorkflowRun } from "./services/local-run-service.js";
import { attachFailedMessage } from "./services/run-attachment.js";
import { submitTask } from "./services/task-service.js";
import { createWorkflow, createWorkflowRun, getWorkflowRun } from "./services/workflow-service.js";
import {
  insertSessionWithChatEvents,
  insertTask,
  insertWorkspace,
} from "./test-utils/integration/fixtures.js";
import { listenWsApp, WsTestClient } from "./test-utils/integration/ws-client.js";
import { sessionChatWs } from "./ws/session-chat.js";

vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
const TYPED = "what-someone-typed";
const BROKEN = `${TYPED}\u0000`;
const FAILED = "Database query failed (22021)";
const DIR = "/home/dev/app";

let app: FastifyInstance;
let chat: Awaited<ReturnType<typeof listenWsApp>>;
beforeAll(async () => {
  app = await buildServer();
  chat = await listenWsApp([sessionChatWs]);
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await app.close();
  await chat.app.close();
});

const failedQuery = () =>
  db.execute(sql`select ${BROKEN}::text`).then(
    () => Promise.reject(new Error("the query worked")),
    (err: Error) => err,
  );
const post = (url: string, body: unknown) =>
  app.inject({
    method: "POST",
    url,
    headers: { "content-type": "application/json" },
    payload: JSON.stringify(body),
  });
async function machine() {
  const host = await registerHost({
    userId: null,
    workspaceId: null,
    hostname: `failed-query-${Math.random().toString(36).slice(2, 8)}`,
    platform: "darwin",
    arch: "arm64",
    daemonVersion: "0.1.0",
    dirs: [{ path: DIR }],
  });
  relay.registerDaemon(host.id, null, { readyState: 1, send() {}, close() {} });
  return host;
}

it("answers POST /api/work with the failure's name", async () => {
  const { id: localHostId } = await machine();
  const res = await post("/api/work", {
    name: "A terminal",
    when: { type: "manual" },
    where: { runTarget: "local", localHostId, localDir: DIR },
    who: { runtime: "claude-code" },
    what: { prompt: BROKEN },
    then: "waits-for-me",
  });
  expect(res.json()).toEqual({ error: FAILED });
  expect(res.statusCode).toBe(400);
});

it("refuses a dependency it couldn't look up without the query", async () => {
  const refused = submitTask({
    title: "t",
    prompt: "p",
    repoUrl: "https://github.com/acme/app",
    agentType: "claude-code",
    dependsOn: [TYPED],
  });
  await expect(refused).rejects.toThrow("Database query failed (22P02)");
});

it("applies a manifest that can't be stored as an item that failed", async () => {
  const document = {
    apiVersion: "optio/v1",
    kind: "Prompt",
    metadata: { name: "notes" },
    spec: { template: BROKEN },
  };
  const res = await post("/api/config/apply", { manifests: [{ path: "a.yaml", document }] });
  expect(res.statusCode).toBe(200);
  expect(res.json().items).toMatchObject([{ action: "error", message: FAILED }]);
  expect(res.body).not.toContain(TYPED);
});

it("stores a failed directory sync without the query", async () => {
  const dir = mkdtempSync(join(tmpdir(), "optio-config-"));
  try {
    writeFileSync(join(dir, "empty.yaml"), "");
    const workspace = await insertWorkspace();
    vi.stubEnv("OPTIO_CONFIG_DIR", dir);
    vi.stubEnv("OPTIO_CONFIG_WORKSPACE", workspace.slug);
    vi.spyOn(configApply, "applyManifests").mockRejectedValue(await failedQuery());
    await syncEnvSource();
    const [row] = await db
      .select()
      .from(configSources)
      .where(eq(configSources.workspaceId, workspace.id));
    expect(row.lastSyncError).toBe(FAILED);
  } finally {
    vi.stubEnv("OPTIO_CONFIG_DIR", undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

it("tells the chat that a message couldn't be stored, not how", async () => {
  const { id } = await insertSessionWithChatEvents(0, { agentRuntime: "claude-code" });
  const client = new WsTestClient(`${chat.wsBase}/ws/sessions/${id}/chat`);
  await client.next((f) => f.type === "status");
  client.send({ type: "message", content: BROKEN });
  const told = await client.next((f) => f.event?.type === "error");
  expect(told.event.content).toBe(FAILED);
  await client.close();
});

it("refuses an older chat it couldn't open without the query", async () => {
  vi.spyOn(legacyChat, "createLegacySessionChat").mockRejectedValue(await failedQuery());
  const { id } = await insertSessionWithChatEvents(0, {
    podId: "00000000-0000-4000-8000-000000000000",
  });
  const client = new WsTestClient(`${chat.wsBase}/ws/sessions/${id}/chat`);
  expect(await client.next((f) => f.type === "error")).toMatchObject({ message: FAILED });
  await client.close();
});

it("fails a run on a machine with the failure's name", async () => {
  const { id: localHostId } = await machine();
  const job = await createWorkflow({
    name: `job-${Math.random()}`,
    promptTemplate: "p",
    agentRuntime: "claude-code",
    runTarget: "local",
    localHostId,
    localDir: DIR,
    maxRetries: 0,
  });
  const run = await createWorkflowRun(job.id);
  await dispatchLocalWorkflowRun(run, job, BROKEN);
  const failed = await getWorkflowRun(run.id);
  expect(failed?.errorMessage).toContain(FAILED);
  expect(failed?.errorMessage).not.toContain(TYPED);

  const task = await insertTask({
    state: "queued",
    runTarget: "local",
    localHostId,
    localDir: DIR,
  });
  await dispatchLocalTask({ ...task, prompt: BROKEN });
  const [row] = await db.select().from(tasks).where(eq(tasks.id, task.id));
  expect(row.errorMessage).toContain(FAILED);
  expect(row.errorMessage).not.toContain(TYPED);
  expect(await db.$count(workflowRuns, eq(workflowRuns.id, run.id))).toBe(1);
});

it("fails a run it can't attach to with the failure's name, or the error's own words", async () => {
  expect(attachFailedMessage(await failedQuery())).toMatch(/last error: Database query failed/);
  expect(attachFailedMessage(await failedQuery())).not.toContain(TYPED);
  expect(attachFailedMessage(new Error("exit code 137: fatal: not a git repository"))).toMatch(
    /last error: exit code 137: fatal: not a git repository$/,
  );
});
