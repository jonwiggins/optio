import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";

const mockDbExecute = vi.fn();

vi.mock("../db/client.js", () => ({
  db: {
    execute: (...args: unknown[]) => mockDbExecute(...args),
  },
}));

const mockIsDeploymentAdmin = vi.fn().mockResolvedValue(false);
vi.mock("../services/sign-in-config-service.js", () => ({
  isDeploymentAdmin: (...args: unknown[]) => mockIsDeploymentAdmin(...args),
  hasDeploymentAdmin: vi.fn().mockResolvedValue(true),
  isFoundingWorkspaceAdmin: vi.fn().mockResolvedValue(false),
}));

import { activityRoutes } from "./activity.js";

async function buildTestApp(): Promise<FastifyInstance> {
  return buildRouteTestApp(activityRoutes);
}

describe("GET /api/activity", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp();
  });

  it("returns empty feed when no events exist", async () => {
    mockDbExecute
      .mockResolvedValueOnce([]) // items
      .mockResolvedValueOnce([{ total: 0 }]) // count
      .mockResolvedValueOnce([]); // stats

    const res = await app.inject({ method: "GET", url: "/api/activity" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items).toEqual([]);
    expect(body.total).toBe(0);
    expect(body.stats).toEqual({
      actions: 0,
      taskEvents: 0,
      authEvents: 0,
      infraEvents: 0,
    });
  });

  it("returns activity items with correct shape", async () => {
    const now = new Date().toISOString();
    mockDbExecute
      .mockResolvedValueOnce([
        {
          id: "a1",
          type: "action",
          timestamp: now,
          user_id: "u1",
          user_display_name: "Alice",
          user_avatar_url: "https://example.com/alice.png",
          action: "task.create",
          resource_type: "task",
          resource_id: "t1",
          summary: "task.create succeeded",
          details: { taskId: "t1" },
        },
      ])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([{ type: "action", cnt: 1 }]);

    const res = await app.inject({ method: "GET", url: "/api/activity" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items).toHaveLength(1);
    expect(body.items[0].type).toBe("action");
    expect(body.items[0].actor).toEqual({
      id: "u1",
      displayName: "Alice",
      avatarUrl: "https://example.com/alice.png",
    });
    expect(body.items[0].action).toBe("task.create");
    expect(body.total).toBe(1);
    expect(body.stats.actions).toBe(1);
  });

  it("supports type filter", async () => {
    mockDbExecute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([]);

    const res = await app.inject({
      method: "GET",
      url: "/api/activity?type=task_event",
    });

    expect(res.statusCode).toBe(200);
    // When filtering by task_event, the SQL queries should be issued (3 parallel queries)
    expect(mockDbExecute).toHaveBeenCalledTimes(3);
    const body = res.json();
    expect(body.items).toEqual([]);
  });

  it("supports pagination via limit and offset", async () => {
    mockDbExecute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([]);

    const res = await app.inject({
      method: "GET",
      url: "/api/activity?limit=10&offset=20",
    });

    expect(res.statusCode).toBe(200);
  });

  it("handles system events without actors", async () => {
    const now = new Date().toISOString();
    mockDbExecute
      .mockResolvedValueOnce([
        {
          id: "ae1",
          type: "auth_event",
          timestamp: now,
          user_id: null,
          user_display_name: null,
          user_avatar_url: null,
          action: "auth:github_failed",
          resource_type: "auth",
          resource_id: null,
          summary: "github auth failed: token expired",
          details: { tokenType: "github" },
        },
      ])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([{ type: "auth_event", cnt: 1 }]);

    const res = await app.inject({ method: "GET", url: "/api/activity" });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items[0].actor).toBeNull();
    expect(body.items[0].type).toBe("auth_event");
    expect(body.stats.authEvents).toBe(1);
  });

  it("returns 500 on database error", async () => {
    mockDbExecute.mockRejectedValue(new Error("connection refused"));

    const res = await app.inject({ method: "GET", url: "/api/activity" });

    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe("Failed to fetch activity feed");
  });
});

describe("GET /api/activity — workspace isolation & param whitelisting", () => {
  const dialect = new PgDialect();

  /** Compile the SQL fragment handed to the mocked db.execute into text + params. */
  function compile(call: unknown): { text: string; params: unknown[] } {
    const q = dialect.sqlToQuery(call as SQL);
    return { text: q.sql, params: q.params };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // requireRole("member") must actually enforce — never let a stray env
    // disable auth for these assertions.
    delete process.env.OPTIO_AUTH_DISABLED;
  });

  it("scopes a member strictly to their own workspace (no null-workspace rows)", async () => {
    mockDbExecute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([]);

    const app = await buildRouteTestApp((await import("./activity.js")).activityRoutes, {
      user: { id: "u-A", workspaceId: "ws-A", workspaceRole: "member" },
    });
    const res = await app.inject({ method: "GET", url: "/api/activity?type=action" });
    expect(res.statusCode).toBe(200);

    const { text, params } = compile(mockDbExecute.mock.calls[0][0]);
    // Query is scoped by workspace_id and bound to the caller's workspace only.
    expect(text).toContain("workspace_id");
    expect(params).toContain("ws-A");
    // Members get strict equality — NOT the admin `OR workspace_id IS NULL` branch.
    expect(text.toLowerCase()).not.toContain("is null");
  });

  it("keeps the deployment's own (null-workspace) actions from a workspace admin", async () => {
    mockDbExecute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([]);

    const app = await buildRouteTestApp((await import("./activity.js")).activityRoutes, {
      user: { id: "u-A", workspaceId: "ws-A", workspaceRole: "admin" },
    });
    const res = await app.inject({ method: "GET", url: "/api/activity?type=action" });
    expect(res.statusCode).toBe(200);

    const { text, params } = compile(mockDbExecute.mock.calls[0][0]);
    expect(params).toContain("ws-A");
    // Anyone can create a workspace and be its admin: that is not enough.
    expect(text.toLowerCase()).toContain("oa.workspace_id = $");
    expect(text.toLowerCase()).not.toContain("or oa.workspace_id is null");
    expect(text.toLowerCase()).toContain("not (oa.workspace_id is null and");
  });

  it("lets a deployment admin additionally see the deployment's own actions", async () => {
    mockDbExecute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([]);
    mockIsDeploymentAdmin.mockResolvedValueOnce(true);

    const app = await buildRouteTestApp((await import("./activity.js")).activityRoutes, {
      user: { id: "u-A", workspaceId: "ws-A", workspaceRole: "member" },
    });
    const res = await app.inject({ method: "GET", url: "/api/activity?type=action" });
    expect(res.statusCode).toBe(200);

    const { text, params } = compile(mockDbExecute.mock.calls[0][0]);
    expect(params).toContain("ws-A");
    expect(text.toLowerCase()).toContain("or oa.workspace_id is null");
  });

  it("does not leak another workspace's data: bound workspace is the caller's", async () => {
    mockDbExecute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([]);

    const app = await buildRouteTestApp((await import("./activity.js")).activityRoutes, {
      user: { id: "u-A", workspaceId: "ws-A", workspaceRole: "member" },
    });
    await app.inject({ method: "GET", url: "/api/activity?type=action" });

    const { params } = compile(mockDbExecute.mock.calls[0][0]);
    // The only workspace ever bound is the caller's — workspace B is unreachable.
    expect(params).toContain("ws-A");
    expect(params).not.toContain("ws-B");
  });

  it("checks every action against the caller as viewer, admins included", async () => {
    for (const workspaceRole of ["member", "admin"] as const) {
      mockDbExecute.mockReset();
      mockDbExecute
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ total: 0 }])
        .mockResolvedValueOnce([]);
      const app = await buildRouteTestApp(activityRoutes, {
        user: { id: "u-A", workspaceId: "ws-A", workspaceRole },
      });
      const res = await app.inject({ method: "GET", url: "/api/activity?type=action" });
      await app.close();
      expect(res.statusCode).toBe(200);

      // The rows, the total and the per-type stats all read the same scoped
      // set: a private entry can't show up as a count either.
      expect(mockDbExecute).toHaveBeenCalledTimes(3);
      for (const [query] of mockDbExecute.mock.calls) {
        const { text, params } = compile(query);
        // Private Job and connection entries: the recorded audience and the
        // resource's current owner, both bound to the caller.
        expect(text).toContain(`"oa".audience IN ('shared', `);
        expect(text).toContain("work_definitions");
        expect(text).toContain("connections");
        expect(params.filter((p) => p === "u-A")).toHaveLength(3);
        expect(params).toContain("ws-A");
      }
    }
  });

  it("keeps the viewer check on the caller when a filter names another actor", async () => {
    mockDbExecute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([]);
    const other = "550e8400-e29b-41d4-a716-446655440000";
    const app = await buildRouteTestApp(activityRoutes, {
      user: { id: "u-A", workspaceId: "ws-A", workspaceRole: "admin" },
    });
    const res = await app.inject({
      method: "GET",
      url: `/api/activity?type=action&userId=${other}`,
    });
    await app.close();
    expect(res.statusCode).toBe(200);

    const { text, params } = compile(mockDbExecute.mock.calls[0][0]);
    expect(text).toContain("oa.user_id = ");
    // The filter adds one bound value; the three viewer checks stay the caller's.
    expect(params.filter((p) => p === other)).toHaveLength(1);
    expect(params.filter((p) => p === "u-A")).toHaveLength(3);
  });

  it("asks nothing of the database when a member requests only admin sources", async () => {
    const app = await buildRouteTestApp(activityRoutes, {
      user: { id: "u-A", workspaceId: "ws-A", workspaceRole: "member" },
    });
    for (const type of ["infra_event", "auth_event"]) {
      const res = await app.inject({ method: "GET", url: `/api/activity?type=${type}` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        items: [],
        total: 0,
        stats: { actions: 0, taskEvents: 0, authEvents: 0, infraEvents: 0 },
      });
    }
    await app.close();
    expect(mockDbExecute).not.toHaveBeenCalled();
  });

  it("scopes a workspace admin's pod events to their workspace, a deployment admin's to it or none", async () => {
    const podScope = async (deploymentAdmin: boolean) => {
      mockDbExecute.mockReset();
      mockDbExecute
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ total: 0 }])
        .mockResolvedValueOnce([]);
      mockIsDeploymentAdmin.mockResolvedValueOnce(deploymentAdmin);
      const app = await buildRouteTestApp(activityRoutes, {
        user: { id: "u-A", workspaceId: "ws-A", workspaceRole: "admin" },
      });
      const res = await app.inject({ method: "GET", url: "/api/activity?type=infra_event" });
      await app.close();
      expect(res.statusCode).toBe(200);
      return compile(mockDbExecute.mock.calls[0][0]);
    };

    const workspaceAdmin = await podScope(false);
    expect(workspaceAdmin.text).toContain("pod_health_events");
    expect(workspaceAdmin.text).toContain("phe.workspace_id = ");
    expect(workspaceAdmin.text.toLowerCase()).not.toContain("is null");
    expect(workspaceAdmin.params).toContain("ws-A");

    const deploymentAdmin = await podScope(true);
    expect(deploymentAdmin.text).toContain("phe.workspace_id = ");
    expect(deploymentAdmin.text.toLowerCase()).toContain("phe.workspace_id is null");
    expect(deploymentAdmin.params).toContain("ws-A");
  });

  it("strips secret-bearing params from the response, keeping only allowlisted keys", async () => {
    const now = new Date().toISOString();
    mockDbExecute
      .mockResolvedValueOnce([
        {
          id: "a1",
          type: "action",
          timestamp: now,
          user_id: "u-A",
          user_display_name: "Alice",
          user_avatar_url: null,
          action: "connection.update",
          resource_type: "connection",
          resource_id: "c1",
          summary: "connection.update succeeded",
          // Legacy row written before write-time filtering: full jsonb with secrets.
          details: {
            connectionId: "c1",
            name: "prod-db",
            apiToken: "SHOULD_NOT_LEAK",
            password: "hunter2",
            config: { url: "postgres://user:hunter2@db/app" },
            crossTenantResourceId: "ws-B-secret-id",
          },
        },
      ])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([{ type: "action", cnt: 1 }]);

    const app = await buildRouteTestApp((await import("./activity.js")).activityRoutes, {
      user: { id: "u-A", workspaceId: "ws-A", workspaceRole: "admin" },
    });
    const res = await app.inject({ method: "GET", url: "/api/activity" });
    expect(res.statusCode).toBe(200);

    const details = res.json().items[0].details;
    expect(details).toEqual({ connectionId: "c1", name: "prod-db" });
    // The whole serialized response must not carry the secret values.
    const raw = res.payload;
    expect(raw).not.toContain("SHOULD_NOT_LEAK");
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("crossTenantResourceId");
  });

  it("forbids viewers (read-only) from reading the audit feed", async () => {
    const app = await buildRouteTestApp((await import("./activity.js")).activityRoutes, {
      user: { id: "u-v", workspaceId: "ws-A", workspaceRole: "viewer" },
    });
    const res = await app.inject({ method: "GET", url: "/api/activity" });
    expect(res.statusCode).toBe(403);
    // Never touched the database.
    expect(mockDbExecute).not.toHaveBeenCalled();
  });
});

describe("GET /api/activity — auth disabled (local development)", () => {
  const dialect = new PgDialect();

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OPTIO_AUTH_DISABLED = "true";
  });

  afterEach(() => {
    delete process.env.OPTIO_AUTH_DISABLED;
  });

  it("leaves the operator's feed unscoped and unfiltered by owner", async () => {
    mockDbExecute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([]);
    const app = await buildRouteTestApp(activityRoutes, { user: null });
    const res = await app.inject({ method: "GET", url: "/api/activity" });
    await app.close();
    expect(res.statusCode).toBe(200);

    const q = dialect.sqlToQuery(mockDbExecute.mock.calls[0][0] as SQL);
    // Every source, no workspace predicate, no audience predicate.
    for (const table of ["optio_actions", "task_events", "auth_events", "pod_health_events"]) {
      expect(q.sql).toContain(table);
    }
    expect(q.sql).not.toContain("workspace_id");
    expect(q.sql).not.toContain("audience");
  });

  it("still scopes someone who is signed in", async () => {
    mockDbExecute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ total: 0 }])
      .mockResolvedValueOnce([]);
    const app = await buildRouteTestApp(activityRoutes, {
      user: { id: "u-A", workspaceId: "ws-A", workspaceRole: "member" },
    });
    const res = await app.inject({ method: "GET", url: "/api/activity?type=action" });
    await app.close();
    expect(res.statusCode).toBe(200);

    const q = dialect.sqlToQuery(mockDbExecute.mock.calls[0][0] as SQL);
    expect(q.sql).toContain(`"oa".audience IN ('shared', `);
    expect(q.params).toContain("u-A");
  });
});
