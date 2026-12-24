import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import type { FastifyInstance } from "fastify";

// ─── Mocks ───

const mockListActions = vi.fn();

const mockListNamespacedPod = vi.fn().mockResolvedValue({ items: [] });

vi.mock("@kubernetes/client-node", () => ({
  KubeConfig: vi.fn().mockImplementation(() => ({
    loadFromDefault: vi.fn(),
    makeApiClient: vi.fn(() => ({
      listNamespacedPod: mockListNamespacedPod,
    })),
  })),
  CoreV1Api: vi.fn(),
}));

vi.mock("../db/client.js", () => ({
  db: {
    execute: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("../services/optio-action-service.js", () => ({
  listActions: (...args: unknown[]) => mockListActions(...args),
}));

const mockIsDeploymentAdmin = vi.fn().mockResolvedValue(false);
vi.mock("../services/sign-in-config-service.js", () => ({
  isDeploymentAdmin: (...args: unknown[]) => mockIsDeploymentAdmin(...args),
  hasDeploymentAdmin: vi.fn().mockResolvedValue(true),
  isFoundingWorkspaceAdmin: vi.fn().mockResolvedValue(false),
}));

import { optioRoutes } from "./optio.js";

// ─── Helpers ───

async function buildTestApp(): Promise<FastifyInstance> {
  return buildRouteTestApp(optioRoutes);
}

describe("GET /api/optio/actions", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockIsDeploymentAdmin.mockResolvedValue(false);
    app = await buildTestApp();
  });

  it("returns paginated actions", async () => {
    const actions = [
      {
        id: "a1",
        userId: "u1",
        action: "retry_task",
        params: { id: "task-1" },
        result: { retried: true },
        success: true,
        conversationSnippet: "retry task-1",
        createdAt: "2026-03-28T10:00:00.000Z",
        user: { id: "u1", displayName: "Alice", avatarUrl: null },
      },
    ];
    mockListActions.mockResolvedValue({ actions, total: 1 });

    const res = await app.inject({
      method: "GET",
      url: "/api/optio/actions",
      query: { limit: "10", offset: "0" },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.actions).toHaveLength(1);
    expect(body.total).toBe(1);
    expect(body.actions[0].action).toBe("retry_task");
    expect(body.actions[0].user.displayName).toBe("Alice");
  });

  it("passes filters to the service", async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0 });

    const res = await app.inject({
      method: "GET",
      url: "/api/optio/actions",
      query: {
        userId: "550e8400-e29b-41d4-a716-446655440000",
        action: "cancel_task",
        success: "false",
        limit: "25",
        offset: "10",
      },
    });

    expect(res.statusCode).toBe(200);
    expect(mockListActions).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: "550e8400-e29b-41d4-a716-446655440000",
        action: "cancel_task",
        success: false,
        limit: 25,
        offset: 10,
      }),
    );
  });

  it("scopes the list to the caller's workspace, without deployment rows", async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0 });

    const res = await app.inject({ method: "GET", url: "/api/optio/actions" });

    expect(res.statusCode).toBe(200);
    expect(mockListActions).toHaveBeenCalledWith(
      { workspaceId: "ws-1", viewerId: "user-1", includeDeployment: false },
      expect.anything(),
    );
  });

  it("adds the deployment's own rows for a deployment admin", async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0 });
    mockIsDeploymentAdmin.mockResolvedValue(true);

    const res = await app.inject({ method: "GET", url: "/api/optio/actions" });

    expect(res.statusCode).toBe(200);
    expect(mockListActions).toHaveBeenCalledWith(
      { workspaceId: "ws-1", viewerId: "user-1", includeDeployment: true },
      expect.anything(),
    );
  });

  it("scopes to the caller's own workspace and person, whatever the filters name", async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0 });
    const scoped = await buildRouteTestApp(optioRoutes, {
      user: { id: "user-B", workspaceId: "ws-B", workspaceRole: "member" },
    });

    const res = await scoped.inject({
      method: "GET",
      url: "/api/optio/actions",
      // Someone else's id as a filter narrows the list; it is never the viewer.
      query: { userId: "550e8400-e29b-41d4-a716-446655440000" },
    });
    await scoped.close();

    expect(res.statusCode).toBe(200);
    expect(mockListActions).toHaveBeenCalledWith(
      { workspaceId: "ws-B", viewerId: "user-B", includeDeployment: false },
      expect.objectContaining({ userId: "550e8400-e29b-41d4-a716-446655440000" }),
    );
  });

  it("gives a caller with no current workspace no workspace to read", async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0 });
    const scoped = await buildRouteTestApp(optioRoutes, {
      user: { id: "user-B", workspaceId: null, workspaceRole: "member" },
    });

    const res = await scoped.inject({ method: "GET", url: "/api/optio/actions" });
    await scoped.close();

    expect(res.statusCode).toBe(200);
    expect(mockListActions).toHaveBeenCalledWith(
      { workspaceId: null, viewerId: "user-B", includeDeployment: false },
      expect.anything(),
    );
  });

  it("applies default pagination values", async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0 });

    const res = await app.inject({
      method: "GET",
      url: "/api/optio/actions",
    });

    expect(res.statusCode).toBe(200);
    expect(mockListActions).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        limit: 50,
        offset: 0,
      }),
    );
  });

  it("returns 400 for invalid userId format", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/optio/actions",
      query: { userId: "not-a-uuid" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBeDefined();
  });

  it("returns 500 when service throws", async () => {
    mockListActions.mockRejectedValue(new Error("DB connection failed"));

    const res = await app.inject({
      method: "GET",
      url: "/api/optio/actions",
    });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe("Failed to fetch optio actions");
  });

  it("supports date range filtering", async () => {
    mockListActions.mockResolvedValue({ actions: [], total: 0 });

    const res = await app.inject({
      method: "GET",
      url: "/api/optio/actions",
      query: {
        after: "2026-03-01T00:00:00Z",
        before: "2026-03-28T23:59:59Z",
      },
    });

    expect(res.statusCode).toBe(200);
    const call = mockListActions.mock.calls[0][1];
    expect(call.after).toBeInstanceOf(Date);
    expect(call.before).toBeInstanceOf(Date);
  });
});

describe("GET /api/optio/actions — who may read the log", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListActions.mockResolvedValue({ actions: [{ action: "task.retry" }], total: 1 });
    // requireRole must actually enforce: never let a stray env disable auth.
    delete process.env.OPTIO_AUTH_DISABLED;
  });

  afterEach(() => {
    delete process.env.OPTIO_AUTH_DISABLED;
  });

  it("forbids viewers (read-only) from reading the audit log", async () => {
    const app = await buildRouteTestApp(optioRoutes, {
      user: { id: "u-v", workspaceId: "ws-1", workspaceRole: "viewer" },
    });
    const res = await app.inject({ method: "GET", url: "/api/optio/actions" });
    await app.close();

    expect(res.statusCode).toBe(403);
    expect(res.payload).not.toContain("task.retry");
    expect(mockListActions).not.toHaveBeenCalled();
  });

  it("refuses a request with no one signed in", async () => {
    const app = await buildRouteTestApp(optioRoutes, { user: null });
    const res = await app.inject({ method: "GET", url: "/api/optio/actions" });
    await app.close();

    expect([401, 403]).toContain(res.statusCode);
    expect(res.payload).not.toContain("task.retry");
    expect(mockListActions).not.toHaveBeenCalled();
  });

  it("reads everything only as the auth-disabled operator (local development)", async () => {
    process.env.OPTIO_AUTH_DISABLED = "true";
    const operator = await buildRouteTestApp(optioRoutes, { user: null });
    const res = await operator.inject({ method: "GET", url: "/api/optio/actions" });
    await operator.close();

    expect(res.statusCode).toBe(200);
    expect(mockListActions).toHaveBeenCalledWith("unscoped", expect.anything());

    // Someone signed in is scoped all the same, even on such a deployment.
    mockListActions.mockClear();
    const signedIn = await buildRouteTestApp(optioRoutes, {
      user: { id: "user-1", workspaceId: "ws-1", workspaceRole: "member" },
    });
    await signedIn.inject({ method: "GET", url: "/api/optio/actions" });
    await signedIn.close();
    expect(mockListActions.mock.calls[0][0]).toMatchObject({
      workspaceId: "ws-1",
      viewerId: "user-1",
    });
  });
});
