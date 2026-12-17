import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import type { FastifyInstance } from "fastify";

const mockGetProviderOptions = vi.fn();
const mockIsDeploymentAdmin = vi.fn();
const mockHasDeploymentAdmin = vi.fn();
const mockIsFoundingWorkspaceAdmin = vi.fn();

vi.mock("../services/agent-options-service.js", () => ({
  getProviderOptions: (...args: unknown[]) => mockGetProviderOptions(...args),
}));

vi.mock("../services/sign-in-config-service.js", () => ({
  isDeploymentAdmin: (...args: unknown[]) => mockIsDeploymentAdmin(...args),
  hasDeploymentAdmin: (...args: unknown[]) => mockHasDeploymentAdmin(...args),
  isFoundingWorkspaceAdmin: (...args: unknown[]) => mockIsFoundingWorkspaceAdmin(...args),
}));

vi.mock("../services/oauth/index.js", () => ({
  isAuthDisabled: () => false,
}));

import { agentOptionsRoutes } from "./agent-options.js";

const BASELINE_RESULT = {
  catalog: {
    provider: "anthropic",
    models: [],
    aliases: {},
    options: [],
    liveRefreshSupported: true,
    label: "Claude Code",
    modelField: "claudeModel",
  },
  source: "baseline",
  cached: false,
  refreshedAt: null,
};

async function buildTestApp(): Promise<FastifyInstance> {
  return buildRouteTestApp(agentOptionsRoutes);
}

describe("GET /api/agents/options", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp();
  });

  it("returns all provider catalogs", async () => {
    const res = await app.inject({ method: "GET", url: "/api/agents/options" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.providers)).toBe(true);
    const ids = body.providers.map((p: { provider: string }) => p.provider);
    expect(ids).toEqual(
      expect.arrayContaining(["anthropic", "openai", "gemini", "copilot", "opencode", "openclaw"]),
    );
  });
});

describe("GET /api/agents/:provider/options", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp();
  });

  it("returns the provider options", async () => {
    mockGetProviderOptions.mockResolvedValue({
      catalog: {
        provider: "anthropic",
        models: [],
        aliases: {},
        options: [],
        liveRefreshSupported: true,
        label: "Claude Code",
        modelField: "claudeModel",
      },
      source: "baseline",
      cached: false,
      refreshedAt: null,
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/agents/anthropic/options",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.provider).toBe("anthropic");
    expect(body.source).toBe("baseline");
    expect(body.cached).toBe(false);
    expect(mockGetProviderOptions).toHaveBeenCalledWith("anthropic", {
      workspaceId: "ws-1",
      forceRefresh: false,
      machines: { userId: expect.anything(), hostId: undefined },
    });
  });

  it("honours the refresh query param", async () => {
    mockGetProviderOptions.mockResolvedValue({
      catalog: {
        provider: "anthropic",
        models: [],
        aliases: {},
        options: [],
        liveRefreshSupported: true,
        label: "Claude Code",
        modelField: "claudeModel",
      },
      source: "live",
      cached: false,
      refreshedAt: 1700000000,
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/agents/anthropic/options?refresh=true",
    });

    expect(res.statusCode).toBe(200);
    expect(mockGetProviderOptions).toHaveBeenCalledWith("anthropic", {
      workspaceId: "ws-1",
      forceRefresh: true,
      machines: expect.objectContaining({ userId: expect.anything() }),
    });
  });

  it("rejects an unknown provider id", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/agents/bogus/options",
    });
    expect(res.statusCode).toBe(400);
    expect(mockGetProviderOptions).not.toHaveBeenCalled();
  });

  it("surfaces the generic live-probe error when the fallback kicked in", async () => {
    mockIsDeploymentAdmin.mockResolvedValue(false);
    mockHasDeploymentAdmin.mockResolvedValue(true);
    mockGetProviderOptions.mockResolvedValue({
      ...BASELINE_RESULT,
      error: "Couldn't reach the model provider",
      errorDetail: "blocked: llm-gateway.internal.example resolves to a private address",
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/agents/anthropic/options?refresh=true",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().error).toBe("Couldn't reach the model provider");
    expect(res.json().errorDetail).toBeUndefined();
    expect(res.body).not.toContain("llm-gateway.internal.example");
  });

  it("gives a deployment admin the probe's own error", async () => {
    mockIsDeploymentAdmin.mockResolvedValue(true);
    mockGetProviderOptions.mockResolvedValue({
      ...BASELINE_RESULT,
      error: "Couldn't reach the model provider",
      errorDetail: "blocked: llm-gateway.internal.example resolves to a private address",
    });

    const res = await app.inject({ method: "GET", url: "/api/agents/anthropic/options" });

    expect(res.json().error).toBe("Couldn't reach the model provider");
    expect(res.json().errorDetail).toContain("llm-gateway.internal.example");
  });

  it.each(["viewer", "member"] as const)(
    "serves a %s who asks for refresh=true the ordinary answer, without forcing a probe",
    async (workspaceRole) => {
      const roleApp = await buildRouteTestApp(agentOptionsRoutes, {
        user: { id: "user-2", workspaceId: "ws-1", workspaceRole },
      });
      mockGetProviderOptions.mockResolvedValue(BASELINE_RESULT);

      const res = await roleApp.inject({
        method: "GET",
        url: "/api/agents/anthropic/options?refresh=true",
      });

      expect(res.statusCode).toBe(200);
      expect(mockGetProviderOptions).toHaveBeenCalledWith(
        "anthropic",
        expect.objectContaining({ forceRefresh: false }),
      );
    },
  );

  it("asks for one machine's Codex list and says where it came from", async () => {
    mockGetProviderOptions.mockResolvedValue({
      catalog: {
        provider: "openai",
        models: [{ id: "gpt-5.6-sol", label: "GPT-5.6-Sol", efforts: ["low", "ultra"] }],
        aliases: {},
        options: [],
        liveRefreshSupported: true,
        label: "OpenAI Codex",
        modelField: "copilotModel",
      },
      source: "live",
      cached: false,
      refreshedAt: 1700000000,
      liveFrom: "Codex on MacBook-Pro",
    });
    const hostId = "6c95f3f7-577f-4d98-8766-27dc670de253";

    const res = await app.inject({
      method: "GET",
      url: `/api/agents/openai/options?hostId=${hostId}`,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().liveFrom).toBe("Codex on MacBook-Pro");
    expect(res.json().catalog.models[0].efforts).toEqual(["low", "ultra"]);
    expect(mockGetProviderOptions).toHaveBeenCalledWith(
      "openai",
      expect.objectContaining({ machines: expect.objectContaining({ hostId }) }),
    );
  });

  it("rejects a hostId that isn't a uuid", async () => {
    const res = await app.inject({ method: "GET", url: "/api/agents/openai/options?hostId=x" });
    expect(res.statusCode).toBe(400);
  });
});

describe("POST /api/agents/:provider/options/refresh", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp();
  });

  it("reprobes, bypassing the cache", async () => {
    mockGetProviderOptions.mockResolvedValue({
      catalog: {
        provider: "gemini",
        models: [],
        aliases: {},
        options: [],
        liveRefreshSupported: true,
        label: "Google Gemini",
        modelField: "geminiModel",
      },
      source: "live",
      cached: false,
      refreshedAt: 1700000000,
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/agents/gemini/options/refresh",
    });

    expect(res.statusCode).toBe(200);
    expect(mockGetProviderOptions).toHaveBeenCalledWith("gemini", {
      workspaceId: "ws-1",
      forceRefresh: true,
      machines: expect.objectContaining({ userId: expect.anything() }),
    });
  });

  it("rejects non-admin callers", async () => {
    const nonAdminApp = await buildRouteTestApp(agentOptionsRoutes, {
      user: { id: "user-2", workspaceId: "ws-1", workspaceRole: "member" },
    });

    const res = await nonAdminApp.inject({
      method: "POST",
      url: "/api/agents/anthropic/options/refresh",
    });

    expect(res.statusCode).toBe(403);
  });
});
