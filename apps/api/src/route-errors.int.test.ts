/**
 * What the real server answers, and logs, when a request fails: a fault says
 * nothing of the query behind it, and a refusal reads as it always has.
 */
import { randomUUID } from "node:crypto";
import pino from "pino";
import type { FastifyInstance, InjectOptions } from "fastify";
import { InvalidTransitionError, TaskState } from "@optio/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildServer } from "./server.js";
import { insertWorkspace } from "./test-utils/integration/fixtures.js";
import * as agentService from "./services/persistent-agent-service.js";
import * as taskService from "./services/task-service.js";

vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
const PRIVATE = "what-someone-typed";
const json = { "content-type": "application/json" };
const task = (over: object) =>
  JSON.stringify({
    title: "t",
    prompt: "p",
    repoUrl: "https://github.com/acme/app",
    agentType: "claude-code",
    ...over,
  });

describe.each(["development", "production"])("a failed request in %s", (env) => {
  let app: FastifyInstance;
  const lines: string[] = [];
  beforeAll(async () => {
    vi.stubEnv("NODE_ENV", env);
    app = await buildServer();
    // Where the server's own logger, and every request's, writes its lines.
    (app.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = {
      write: (line: string) => void lines.push(line),
    };
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => app.close());

  async function send(request: InjectOptions) {
    lines.length = 0;
    const res = await app.inject(request);
    return { status: res.statusCode, body: res.json(), text: res.body, log: lines.join("") };
  }
  const post = (payload: string, headers: Record<string, string> = json) =>
    send({ method: "POST", url: "/api/tasks", headers, payload });

  it("keeps a failed insert's query and values to itself", async () => {
    const res = await post(task({ prompt: `${PRIVATE}\u0000` }));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      statusCode: 500,
      error: "Internal Server Error",
      message: "Internal Server Error",
    });
    expect(res.log).toContain("Database query failed (22021)");
    expect(res.log).toContain('"url":"/api/tasks"');
    expect(res.log).not.toMatch(/what-someone-typed|insert into|Failed query/);
  });

  it("keeps a failed lookup's to itself", async () => {
    const res = await send({ method: "GET", url: `/api/tasks/${PRIVATE}` });
    expect(res.status).toBe(500);
    expect(res.text).not.toMatch(/select|what-someone-typed/);
    expect(res.log).toContain("Database query failed (22P02)");
    expect(res.log).not.toMatch(/select |Failed query/);
  });

  // These catch the error themselves, and answer with its message.
  it.each([
    ["/api/jobs", { name: "n", promptTemplate: `${PRIVATE}\u0000`, agentRuntime: "claude-code" }],
    [
      "/api/task-configs",
      { name: "n", title: "t", prompt: `${PRIVATE}\u0000`, repoUrl: "https://github.com/acme/app" },
    ],
  ])("keeps it out of what %s answers", async (url, body) => {
    const payload = JSON.stringify(body);
    expect(await send({ method: "POST", url, headers: json, payload })).toMatchObject({
      status: 400,
      body: { error: "Database query failed (22021)" },
    });
  });

  it("answers a refused request as it always has", async () => {
    const documented = { status: 400, body: { error: "Bad Request" } };
    expect(await post("{}")).toMatchObject(documented);
    expect((await post("{}")).body).toEqual(documented.body);
    expect((await post("{not json")).body).toEqual(documented.body);
    expect((await post("")).body).toEqual(documented.body);
    expect((await send({ method: "GET", url: "/api/tasks?limit=abc" })).body).toEqual(
      documented.body,
    );
    expect((await post("x", { "content-type": "application/x-foo" })).body).toEqual({
      statusCode: 415,
      code: "FST_ERR_CTP_INVALID_MEDIA_TYPE",
      error: "Unsupported Media Type",
      message: "Unsupported Media Type",
    });
    expect((await post(task({ title: "x".repeat(1_100_000) }))).body).toEqual({
      statusCode: 413,
      code: "FST_ERR_CTP_BODY_TOO_LARGE",
      error: "Payload Too Large",
      message: "Request body is too large",
    });
    const id = randomUUID();
    expect(await send({ method: "POST", url: `/api/tasks/${id}/retry` })).toMatchObject({
      status: 404,
      body: { error: "Task not found" },
    });
    expect((await send({ method: "GET", url: "/api/nope" })).body).toEqual({
      message: "Route GET:/api/nope not found",
      error: "Not Found",
      statusCode: 404,
    });
    // The body is read before the route is found missing.
    const unknown = {
      method: "POST",
      url: "/api/nope",
      headers: json,
      payload: "{not json",
    } as const;
    expect(await send(unknown)).toMatchObject({ status: 400, body: { error: "Bad Request" } });
    expect((await send({ method: "GET", url: "/scim/v2/Users" })).body).toMatchObject({
      status: "401",
      detail: "A valid SCIM bearer token is required",
    });
  });

  it("keeps the status and message of a refusal thrown with one", async () => {
    vi.spyOn(taskService, "getTask").mockRejectedValue(
      Object.assign(new Error("Not yours"), { statusCode: 403 }),
    );
    expect((await send({ method: "GET", url: `/api/tasks/${randomUUID()}` })).body).toEqual({
      statusCode: 403,
      error: "Forbidden",
      message: "Not yours",
    });
  });

  it("answers a slug that is taken with a conflict", async () => {
    const { id: workspaceId } = await insertWorkspace();
    const agent = { name: "n", slug: "taken", initialPrompt: "hi", agentRuntime: "codex" };
    const create = () => agentService.createPersistentAgent({ ...agent, workspaceId });
    await create();
    const taken = await create().catch((err: Error) => err);
    vi.spyOn(agentService, "createPersistentAgent").mockRejectedValue(taken);
    const payload = JSON.stringify(agent);
    expect(
      await send({ method: "POST", url: "/api/persistent-agents", headers: json, payload }),
    ).toMatchObject({ status: 409, body: { error: 'Slug "taken" already exists' } });
  });

  it("answers a transition the task can't make with a conflict", async () => {
    vi.spyOn(taskService, "getTask").mockRejectedValue(
      new InvalidTransitionError(TaskState.COMPLETED, TaskState.RUNNING),
    );
    const res = await send({ method: "GET", url: `/api/tasks/${randomUUID()}` });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/completed/);
  });
});
