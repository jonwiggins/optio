import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";

// ─── Mocks ───

let authDisabled = false;
vi.mock("../services/oauth/index.js", () => ({
  isAuthDisabled: () => authDisabled,
  getEnabledProviders: () => [],
  getOAuthProvider: () => undefined,
}));

const mockValidateSession = vi.fn();
vi.mock("../services/session-service.js", () => ({
  validateSession: (...args: unknown[]) => mockValidateSession(...args),
}));

const mockValidateApiKey = vi.fn();
vi.mock("../services/api-key-service.js", () => ({
  validateApiKey: (...args: unknown[]) => mockValidateApiKey(...args),
}));

const mockGetUserRole = vi.fn();
const mockEnsureUserHasWorkspace = vi.fn();
vi.mock("../services/workspace-service.js", () => ({
  getUserRole: (...args: unknown[]) => mockGetUserRole(...args),
  getWorkspaceAccess: async (...args: unknown[]) => {
    const role = await mockGetUserRole(...args);
    return role ? { role, viaDeploymentAdmin: false } : null;
  },
  ensureUserHasWorkspace: (...args: unknown[]) => mockEnsureUserHasWorkspace(...args),
}));

const mockListSecrets = vi.fn();
vi.mock("../services/secret-service.js", () => ({
  listSecrets: (...args: unknown[]) => mockListSecrets(...args),
}));

const mockIsBootstrapMode = vi.fn();
const mockIsDeploymentAdmin = vi.fn();
const mockHasDeploymentAdmin = vi.fn();
const mockIsFoundingWorkspaceAdmin = vi.fn();
vi.mock("../services/sign-in-config-service.js", () => ({
  isBootstrapMode: (...args: unknown[]) => mockIsBootstrapMode(...args),
  isDeploymentAdmin: (...args: unknown[]) => mockIsDeploymentAdmin(...args),
  hasDeploymentAdmin: (...args: unknown[]) => mockHasDeploymentAdmin(...args),
  isFoundingWorkspaceAdmin: (...args: unknown[]) => mockIsFoundingWorkspaceAdmin(...args),
}));

import authPlugin, {
  NO_WORKSPACE_ERROR,
  requireDeploymentAdmin,
  requireRole,
  isPublicRoute,
  routePath,
} from "./auth.js";

// ─── Helpers ───

function makeUser(role: string | null) {
  return {
    id: "user-1",
    provider: "github",
    email: "test@example.com",
    displayName: "Test",
    avatarUrl: null,
    workspaceId: "ws-1",
    workspaceRole: role,
  };
}

/**
 * Build a Fastify app with a test route protected by requireRole.
 * The `userRole` param sets the workspace role on req.user before the guard runs.
 * Pass `null` to simulate a user with no role.
 * Pass `undefined` to simulate no user at all (auth disabled scenario).
 */
async function buildApp(
  minimumRole: "admin" | "member" | "viewer",
  userRole?: string | null,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  // Set req.user before the requireRole preHandler
  if (userRole !== undefined) {
    app.addHook("onRequest", async (req) => {
      (req as any).user = makeUser(userRole);
    });
  }

  app.get("/test", { preHandler: [requireRole(minimumRole)] }, async (_req, reply) => {
    reply.send({ ok: true });
  });

  await app.ready();
  return app;
}

function inject(app: FastifyInstance) {
  return app.inject({ method: "GET", url: "/test" });
}

// ─── Tests ───

describe("requireRole", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authDisabled = false;
  });

  describe("when auth is disabled", () => {
    it("allows any request regardless of role", async () => {
      authDisabled = true;
      const app = await buildApp("admin"); // no user set
      const res = await inject(app);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
    });
  });

  describe("requireRole('admin')", () => {
    it("allows admin", async () => {
      const res = await inject(await buildApp("admin", "admin"));
      expect(res.statusCode).toBe(200);
    });

    it("rejects member", async () => {
      const res = await inject(await buildApp("admin", "member"));
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toContain("admin");
    });

    it("rejects viewer", async () => {
      const res = await inject(await buildApp("admin", "viewer"));
      expect(res.statusCode).toBe(403);
    });

    it("rejects null role", async () => {
      const res = await inject(await buildApp("admin", null));
      expect(res.statusCode).toBe(403);
    });
  });

  describe("requireRole('member')", () => {
    it("allows admin", async () => {
      const res = await inject(await buildApp("member", "admin"));
      expect(res.statusCode).toBe(200);
    });

    it("allows member", async () => {
      const res = await inject(await buildApp("member", "member"));
      expect(res.statusCode).toBe(200);
    });

    it("rejects viewer", async () => {
      const res = await inject(await buildApp("member", "viewer"));
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toContain("member");
    });

    it("rejects null role", async () => {
      const res = await inject(await buildApp("member", null));
      expect(res.statusCode).toBe(403);
    });
  });

  describe("requireRole('viewer')", () => {
    it("allows admin", async () => {
      const res = await inject(await buildApp("viewer", "admin"));
      expect(res.statusCode).toBe(200);
    });

    it("allows member", async () => {
      const res = await inject(await buildApp("viewer", "member"));
      expect(res.statusCode).toBe(200);
    });

    it("allows viewer", async () => {
      const res = await inject(await buildApp("viewer", "viewer"));
      expect(res.statusCode).toBe(200);
    });

    it("rejects null role", async () => {
      const res = await inject(await buildApp("viewer", null));
      expect(res.statusCode).toBe(403);
    });
  });
});

describe("authPlugin workspace context", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authDisabled = false;
    mockValidateSession.mockResolvedValue(makeUser(null));
    mockValidateApiKey.mockResolvedValue(null);
    mockEnsureUserHasWorkspace.mockResolvedValue("ws-1");
  });

  async function buildAuthApp(): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    await app.register(authPlugin);
    app.get("/protected", async (req) => ({ user: req.user }));
    await app.ready();
    return app;
  }

  it("rejects an explicit workspace header when the user is not a member", async () => {
    mockGetUserRole.mockResolvedValue(null);
    const app = await buildAuthApp();

    const res = await app.inject({
      method: "GET",
      url: "/protected",
      headers: {
        authorization: "Bearer session-token",
        "x-workspace-id": "ws-other",
      },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("Forbidden: not a member of requested workspace");
    expect(mockEnsureUserHasWorkspace).not.toHaveBeenCalled();
    await app.close();
  });

  it("uses an explicit workspace header when the user is a member", async () => {
    mockGetUserRole.mockResolvedValue("viewer");
    const app = await buildAuthApp();

    const res = await app.inject({
      method: "GET",
      url: "/protected",
      headers: {
        authorization: "Bearer session-token",
        "x-workspace-id": "ws-2",
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().user.workspaceId).toBe("ws-2");
    expect(res.json().user.workspaceRole).toBe("viewer");
    await app.close();
  });

  it("repairs a stale saved default workspace when no explicit workspace was requested", async () => {
    mockValidateSession.mockResolvedValue({ ...makeUser(null), workspaceId: "ws-stale" });
    mockGetUserRole.mockResolvedValueOnce(null).mockResolvedValueOnce("member");
    const app = await buildAuthApp();

    const res = await app.inject({
      method: "GET",
      url: "/protected",
      headers: { authorization: "Bearer session-token" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().user.workspaceId).toBe("ws-1");
    expect(res.json().user.workspaceRole).toBe("member");
    await app.close();
  });

  it("never assumes a role: no membership in the fallback means no workspace at all", async () => {
    mockValidateSession.mockResolvedValue({ ...makeUser(null), workspaceId: "ws-stale" });
    mockGetUserRole.mockResolvedValue(null);
    const app = Fastify({ logger: false });
    await app.register(authPlugin);
    app.get("/api/things", async (req) => ({ user: req.user }));
    app.get("/api/auth/me", async (req) => ({ user: req.user }));
    await app.ready();

    const things = await app.inject({ url: "/api/things", headers: { authorization: "Bearer t" } });
    expect(things.statusCode).toBe(403);
    expect(things.json()).toEqual({ error: NO_WORKSPACE_ERROR, details: "no_workspace" });

    const me = await app.inject({ url: "/api/auth/me", headers: { authorization: "Bearer t" } });
    expect(me.statusCode).toBe(200);
    expect(me.json().user).toMatchObject({ workspaceId: null, workspaceRole: null });
    await app.close();
  });

  it("answers someone in no workspace with what to do, everywhere but who-am-I and workspaces", async () => {
    mockValidateSession.mockResolvedValue({ ...makeUser(null), workspaceId: null });
    mockEnsureUserHasWorkspace.mockResolvedValue(null);
    const app = Fastify({ logger: false });
    await app.register(authPlugin);
    const ok = async () => ({ ok: true });
    for (const url of [
      "/api/auth/me",
      "/api/auth/api-keys",
      "/api/workspaces",
      "/api/deployment-settings",
      "/api/tasks",
    ]) {
      app.get(url, ok);
    }
    app.post("/api/auth/logout", ok);
    await app.ready();
    const auth = { authorization: "Bearer t" };
    for (const url of ["/api/auth/me", "/api/auth/api-keys", "/api/workspaces"]) {
      expect((await app.inject({ url, headers: auth })).statusCode, url).toBe(200);
    }
    expect((await app.inject({ url: "/api/deployment-settings", headers: auth })).statusCode).toBe(
      200,
    );
    expect(
      (await app.inject({ method: "POST", url: "/api/auth/logout", headers: auth })).statusCode,
    ).toBe(200);
    const tasks = await app.inject({ url: "/api/tasks", headers: auth });
    expect(tasks.statusCode).toBe(403);
    expect(tasks.json().details).toBe("no_workspace");
    await app.close();
  });
});

describe("browser mutation protection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authDisabled = false;
    mockValidateSession.mockResolvedValue(makeUser("member"));
    mockGetUserRole.mockResolvedValue("member");
  });

  async function mutationApp() {
    const app = Fastify();
    await app.register(authPlugin);
    app.post("/api/private-write", async () => ({ changed: true }));
    return app;
  }

  it("rejects browser writes from hostile sibling origins before using a cookie", async () => {
    const app = await mutationApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/private-write",
      headers: { origin: "https://attacker.example", cookie: "optio_session=valid" },
    });
    expect(res.statusCode).toBe(403);
    expect(mockValidateSession).not.toHaveBeenCalled();
    await app.close();
  });

  it("keeps native Bearer-authenticated mutations working", async () => {
    const app = await mutationApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/private-write",
      headers: { authorization: "Bearer valid" },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("protects auth-disabled local installs from browser writes too", async () => {
    authDisabled = true;
    const app = await mutationApp();
    const res = await app.inject({
      method: "POST",
      url: "/api/private-write",
      headers: { origin: "https://attacker.example" },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe("setup authentication", () => {
  it("never makes setup operations anonymous based on missing agent credentials", async () => {
    authDisabled = false;
    vi.clearAllMocks();
    mockListSecrets.mockRejectedValue(new Error("secrets unavailable"));
    const app = Fastify();
    await app.register(authPlugin);
    app.post("/api/setup/repos", async () => ({ repos: ["private"] }));
    app.get("/api/setup/status", async () => ({ isSetUp: false }));
    const response = await app.inject({ method: "POST", url: "/api/setup/repos" });
    expect(response.statusCode).toBe(401);
    expect(mockListSecrets).not.toHaveBeenCalled();
    expect((await app.inject({ method: "GET", url: "/api/setup/status" })).statusCode).toBe(200);
    await app.close();
  });
});

describe("authPlugin viewer read-only baseline", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authDisabled = false;
    mockValidateApiKey.mockResolvedValue(null);
    mockEnsureUserHasWorkspace.mockResolvedValue("ws-1");
  });

  async function buildAppWithRole(role: string): Promise<FastifyInstance> {
    mockValidateSession.mockResolvedValue(makeUser(null));
    mockGetUserRole.mockResolvedValue(role);
    const app = Fastify({ logger: false });
    await app.register(authPlugin);
    const ok = async () => ({ ok: true });
    app.get("/api/things", ok);
    app.post("/api/things", ok);
    app.patch("/api/things/:id", ok);
    app.delete("/api/things/:id", ok);
    app.post("/api/auth/logout", ok);
    app.delete("/api/auth/api-keys/key-1", ok);
    app.post("/api/workspaces", ok);
    app.post("/api/workspaces/ws-2/switch", ok);
    app.post("/api/notifications/subscribe", ok);
    app.post("/api/tasks/task-1/comments", ok);
    app.patch("/api/tasks/task-1/comments/c-1", ok);
    app.post("/api/sessions/s-1/end", ok);
    await app.ready();
    return app;
  }

  const auth = { authorization: "Bearer session-token" };

  it("blocks viewers from mutating API routes", async () => {
    const app = await buildAppWithRole("viewer");
    for (const [method, url] of [
      ["POST", "/api/things"],
      ["PATCH", "/api/things/t-1"],
      ["DELETE", "/api/things/t-1"],
    ] as const) {
      const res = await app.inject({ method, url, headers: auth });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json().error).toMatch(/read-only/);
    }
    await app.close();
  });

  it("still allows viewers to read", async () => {
    const app = await buildAppWithRole("viewer");
    const res = await app.inject({ method: "GET", url: "/api/things", headers: auth });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it("allows viewers the self-scoped mutations", async () => {
    const app = await buildAppWithRole("viewer");
    for (const [method, url] of [
      ["POST", "/api/auth/logout"],
      ["DELETE", "/api/auth/api-keys/key-1"],
      ["POST", "/api/workspaces"],
      ["POST", "/api/workspaces/ws-2/switch"],
      ["POST", "/api/notifications/subscribe"],
      ["POST", "/api/tasks/task-1/comments"],
      ["PATCH", "/api/tasks/task-1/comments/c-1"],
      ["POST", "/api/sessions/s-1/end"],
    ] as const) {
      const res = await app.inject({ method, url, headers: auth });
      expect(res.statusCode, `${method} ${url}`).toBe(200);
    }
    await app.close();
  });

  it("lets members and admins mutate", async () => {
    for (const role of ["member", "admin"]) {
      const app = await buildAppWithRole(role);
      const res = await app.inject({ method: "POST", url: "/api/things", headers: auth });
      expect(res.statusCode, role).toBe(200);
      await app.close();
    }
  });

  it("applies to the route a dressed-up path reaches, not to how it is spelled", async () => {
    const app = await buildAppWithRole("viewer");
    for (const url of ["/%61pi/things", "/api/thing%73", "/api/things#x", "/api/things?x=1"]) {
      const res = await app.inject({ method: "POST", url, headers: auth });
      expect(res.statusCode, url).toBe(403);
    }
    await app.close();
  });

  it("does not apply when auth is disabled", async () => {
    authDisabled = true;
    const app = await buildAppWithRole("viewer");
    const res = await app.inject({ method: "POST", url: "/api/things" });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

describe("authPlugin inbound webhook receivers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authDisabled = false;
    mockValidateSession.mockResolvedValue(null);
    mockValidateApiKey.mockResolvedValue(null);
  });

  /** Stub every route a receiver path could reach, receiver or management. */
  async function buildWebhookApp(): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    await app.register(authPlugin);
    const reached = (route: string) => async () => ({ reached: route });
    app.post("/api/webhooks/github", reached("github receiver"));
    app.post("/api/webhooks/slack/events", reached("slack events receiver"));
    app.post("/api/webhooks/slack/actions", reached("slack actions receiver"));
    app.post("/api/webhooks/linear", reached("linear receiver"));
    app.post("/api/webhooks/pagerduty", reached("pagerduty receiver"));
    app.post("/api/webhooks/gitlab", reached("gitlab receiver"));
    app.post("/api/webhooks/jira", reached("jira receiver"));
    app.post("/api/webhooks/sentry", reached("sentry receiver"));
    app.post("/api/hooks/pylon/:triggerId", reached("pylon receiver"));
    app.post("/api/hooks/alertmanager/:triggerId", reached("alertmanager receiver"));
    app.post("/api/hooks/datadog/:triggerId", reached("datadog receiver"));
    app.get("/api/webhooks", reached("list outbound"));
    app.post("/api/webhooks", reached("create outbound"));
    app.get("/api/webhooks/:id", reached("get outbound"));
    app.patch("/api/webhooks/:id", reached("update outbound"));
    app.delete("/api/webhooks/:id", reached("delete outbound"));
    app.post("/api/webhooks/:id/test", reached("test outbound"));
    app.get("/api/webhooks/:id/deliveries", reached("outbound deliveries"));
    await app.ready();
    return app;
  }

  it("lets unauthenticated deliveries reach the receivers (they verify signatures)", async () => {
    const app = await buildWebhookApp();
    for (const url of [
      "/api/webhooks/github",
      "/api/webhooks/slack/events",
      "/api/webhooks/slack/actions",
      "/api/webhooks/linear",
      "/api/webhooks/pagerduty",
      "/api/webhooks/gitlab",
      "/api/webhooks/jira",
      "/api/webhooks/sentry",
      "/api/hooks/pylon/0b6c3c2e-1111-4d4d-8e8e-000000000001",
      "/api/hooks/alertmanager/0b6c3c2e-1111-4d4d-8e8e-000000000001",
      "/api/hooks/datadog/0b6c3c2e-1111-4d4d-8e8e-000000000001",
    ]) {
      const res = await app.inject({ method: "POST", url, payload: {} });
      expect(res.statusCode, url).toBe(200);
      expect(res.json().reached).toMatch(/receiver$/);
    }
    expect(mockValidateSession).not.toHaveBeenCalled();
    await app.close();
  });

  it("still requires auth for outbound webhook management", async () => {
    const app = await buildWebhookApp();
    for (const [method, url] of [
      ["GET", "/api/webhooks"],
      ["POST", "/api/webhooks"],
      ["GET", "/api/webhooks/0b6c3c2e-1111-4d4d-8e8e-000000000001"],
      ["PATCH", "/api/webhooks/0b6c3c2e-1111-4d4d-8e8e-000000000001"],
      ["DELETE", "/api/webhooks/0b6c3c2e-1111-4d4d-8e8e-000000000001"],
      ["POST", "/api/webhooks/0b6c3c2e-1111-4d4d-8e8e-000000000001/test"],
      ["GET", "/api/webhooks/0b6c3c2e-1111-4d4d-8e8e-000000000001/deliveries"],
      // Receiver paths under another method land on the management routes.
      ["GET", "/api/webhooks/github"],
      ["PATCH", "/api/webhooks/github"],
      ["DELETE", "/api/webhooks/linear"],
      ["GET", "/api/webhooks/pagerduty"],
      ["DELETE", "/api/webhooks/pagerduty"],
      ["GET", "/api/webhooks/gitlab"],
      ["PATCH", "/api/webhooks/jira"],
      ["DELETE", "/api/webhooks/sentry"],
      ["POST", "/api/webhooks/github/test"],
    ] as const) {
      const res = await app.inject({ method, url, payload: method === "GET" ? undefined : {} });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
    await app.close();
  });

  it("rejects a bad session on management routes but not on receivers", async () => {
    const app = await buildWebhookApp();
    const headers = { authorization: "Bearer not-a-session" };
    const mgmt = await app.inject({ method: "POST", url: "/api/webhooks", headers, payload: {} });
    expect(mgmt.statusCode).toBe(401);
    const receiver = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers,
      payload: {},
    });
    expect(receiver.statusCode).toBe(200);
    await app.close();
  });
});

describe("routePath", () => {
  it("is the matched route when there is one, else the decoded pathname", () => {
    expect(routePath({ url: "/%61pi/x?y=1", routeOptions: { url: "/api/x" } } as any)).toBe(
      "/api/x",
    );
    expect(routePath({ url: "/%61pi/x?y=1#z", routeOptions: {} } as any)).toBe("/api/x");
    expect(routePath({ url: "/bad%zz", routeOptions: {} } as any)).toBe("/bad%zz");
  });

  it("keeps the OAuth login and callback routes public as registered", () => {
    expect(isPublicRoute("/api/auth/:provider/login")).toBe(true);
    expect(isPublicRoute("/api/auth/:provider/callback")).toBe(true);
    expect(isPublicRoute("/api/auth/me")).toBe(false);
  });
});

describe("isPublicRoute", () => {
  // ─── Non-auth public routes ───

  it("allows /api/health", () => {
    expect(isPublicRoute("/api/health")).toBe(true);
  });

  it("allows /api/setup/status", () => {
    expect(isPublicRoute("/api/setup/status")).toBe(true);
  });

  it("blocks /api/setup/steps — the detailed payload is setup-admin only", () => {
    expect(isPublicRoute("/api/setup/steps")).toBe(false);
  });

  it("blocks outbound /api/webhooks routes", () => {
    expect(isPublicRoute("/api/webhooks")).toBe(false);
    expect(isPublicRoute("/api/webhooks/some-id")).toBe(false);
    expect(isPublicRoute("/api/webhooks/some-id/deliveries")).toBe(false);
    for (const method of ["GET", "POST", "PATCH", "DELETE"]) {
      expect(isPublicRoute("/api/webhooks", method), method).toBe(false);
      expect(isPublicRoute("/api/webhooks/some-id", method), method).toBe(false);
      expect(isPublicRoute("/api/webhooks/some-id/test", method), method).toBe(false);
      expect(isPublicRoute("/api/webhooks/some-id/deliveries", method), method).toBe(false);
    }
  });

  const RECEIVERS = [
    "/api/webhooks/github",
    "/api/webhooks/slack/events",
    "/api/webhooks/slack/actions",
    "/api/webhooks/linear",
  ];

  it("allows POST to the signed inbound webhook receivers", () => {
    for (const path of RECEIVERS) {
      expect(isPublicRoute(path, "POST"), path).toBe(true);
      expect(isPublicRoute(path, "post"), path).toBe(true);
      expect(isPublicRoute(`${path}?foo=bar`, "POST"), path).toBe(true);
    }
  });

  it("keeps other methods on the receiver paths protected", () => {
    // GET/PATCH/DELETE /api/webhooks/github would reach /api/webhooks/:id.
    for (const path of RECEIVERS) {
      expect(isPublicRoute(path), path).toBe(false);
      for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE"]) {
        expect(isPublicRoute(path, method), `${method} ${path}`).toBe(false);
      }
    }
  });

  it("does not treat lookalike receiver paths as public", () => {
    for (const path of [
      "/api/webhooks/github/extra",
      "/api/webhooks/github-extra",
      "/api/webhooks/githubx",
      "/api/webhooks/slack",
      "/api/webhooks/slack/",
      "/api/webhooks/slack/events/extra",
      "/api/webhooks/slack/actionsx",
      "/api/webhooks/linear/extra",
      "/api/webhooks/linearx",
      "/api/webhooks/GITHUB",
    ]) {
      expect(isPublicRoute(path, "POST"), path).toBe(false);
    }
  });

  it("allows inbound /api/hooks/ prefix", () => {
    expect(isPublicRoute("/api/hooks/github-push")).toBe(true);
  });

  it("allows /ws/ prefix", () => {
    expect(isPublicRoute("/ws/events")).toBe(true);
  });

  it("allows /api/internal/git-credentials", () => {
    expect(isPublicRoute("/api/internal/git-credentials")).toBe(true);
  });

  it("allows persistent agent internal routes", () => {
    expect(isPublicRoute("/api/internal/persistent-agents")).toBe(true);
    expect(isPublicRoute("/api/internal/persistent-agents/send")).toBe(true);
    expect(isPublicRoute("/api/internal/persistent-agents/inbox?limit=20")).toBe(true);
  });

  it("blocks similar /api/internal/git-credentials paths", () => {
    expect(isPublicRoute("/api/internal/git-credentials-extra")).toBe(false);
    expect(isPublicRoute("/api/internal/git-credentials/extra")).toBe(false);
  });

  it("blocks similar persistent agent internal routes", () => {
    expect(isPublicRoute("/api/internal/persistent-agents-extra")).toBe(false);
  });

  // ─── Public auth routes (OAuth flow) ───

  it("allows /api/auth/providers", () => {
    expect(isPublicRoute("/api/auth/providers")).toBe(true);
  });

  it("allows /api/auth/exchange-code", () => {
    expect(isPublicRoute("/api/auth/exchange-code")).toBe(true);
  });

  it("allows /api/auth/github/login", () => {
    expect(isPublicRoute("/api/auth/github/login")).toBe(true);
  });

  it("allows /api/auth/github/callback", () => {
    expect(isPublicRoute("/api/auth/github/callback")).toBe(true);
  });

  it("allows /api/auth/google/login", () => {
    expect(isPublicRoute("/api/auth/google/login")).toBe(true);
  });

  it("allows /api/auth/google/callback", () => {
    expect(isPublicRoute("/api/auth/google/callback")).toBe(true);
  });

  it("allows /api/auth/gitlab/login", () => {
    expect(isPublicRoute("/api/auth/gitlab/login")).toBe(true);
  });

  it("allows /api/auth/gitlab/callback", () => {
    expect(isPublicRoute("/api/auth/gitlab/callback")).toBe(true);
  });

  // ─── Sensitive auth routes that must NOT be public ───

  it("blocks /api/auth/claude-token", () => {
    expect(isPublicRoute("/api/auth/claude-token")).toBe(false);
  });

  it("blocks /api/auth/status", () => {
    expect(isPublicRoute("/api/auth/status")).toBe(false);
  });

  it("blocks /api/auth/usage", () => {
    expect(isPublicRoute("/api/auth/usage")).toBe(false);
  });

  it("blocks /api/auth/me", () => {
    expect(isPublicRoute("/api/auth/me")).toBe(false);
  });

  it("blocks /api/auth/ws-token", () => {
    expect(isPublicRoute("/api/auth/ws-token")).toBe(false);
  });

  it("blocks /api/auth/refresh", () => {
    expect(isPublicRoute("/api/auth/refresh")).toBe(false);
  });

  it("blocks /api/auth/logout", () => {
    expect(isPublicRoute("/api/auth/logout")).toBe(false);
  });

  // ─── Edge cases ───

  it("strips query parameters before matching", () => {
    expect(isPublicRoute("/api/auth/providers?foo=bar")).toBe(true);
    expect(isPublicRoute("/api/auth/claude-token?foo=bar")).toBe(false);
  });

  it("blocks unknown /api/auth/ subpaths", () => {
    expect(isPublicRoute("/api/auth/something-new")).toBe(false);
  });
});
describe("requireDeploymentAdmin", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authDisabled = false;
  });

  async function deploymentApp(): Promise<FastifyInstance> {
    const app = Fastify({ logger: false });
    app.addHook("onRequest", async (req) => {
      (req as any).user = makeUser("admin");
    });
    app.post(
      "/deployment-wide",
      { preHandler: [requireRole("admin"), requireDeploymentAdmin] },
      async () => ({ ok: true }),
    );
    await app.ready();
    return app;
  }

  it("refuses a workspace admin who isn't a deployment admin", async () => {
    mockIsDeploymentAdmin.mockResolvedValue(false);
    mockHasDeploymentAdmin.mockResolvedValue(true);
    const res = await (await deploymentApp()).inject({ method: "POST", url: "/deployment-wide" });
    expect(res.statusCode).toBe(403);
  });

  it("allows a deployment admin", async () => {
    mockIsDeploymentAdmin.mockResolvedValue(true);
    const res = await (await deploymentApp()).inject({ method: "POST", url: "/deployment-wide" });
    expect(res.statusCode).toBe(200);
  });

  it("accepts the founding workspace's admin while the deployment has no deployment admin", async () => {
    mockIsDeploymentAdmin.mockResolvedValue(false);
    mockHasDeploymentAdmin.mockResolvedValue(false);
    mockIsFoundingWorkspaceAdmin.mockResolvedValue(true);
    const res = await (await deploymentApp()).inject({ method: "POST", url: "/deployment-wide" });
    expect(res.statusCode).toBe(200);
  });

  it("refuses the admin of a self-made workspace while the deployment has no deployment admin", async () => {
    mockIsDeploymentAdmin.mockResolvedValue(false);
    mockHasDeploymentAdmin.mockResolvedValue(false);
    mockIsFoundingWorkspaceAdmin.mockResolvedValue(false);
    const res = await (await deploymentApp()).inject({ method: "POST", url: "/deployment-wide" });
    expect(res.statusCode).toBe(403);
  });
});
