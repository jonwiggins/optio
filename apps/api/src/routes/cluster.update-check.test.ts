import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";

// The in-app update and the version route with OPTIO_UPDATE_CHECK on and off.

const mockPatchNamespacedDeployment = vi.fn();

vi.mock("../services/sign-in-config-service.js", () => ({
  isDeploymentAdmin: vi.fn().mockResolvedValue(true),
  hasDeploymentAdmin: vi.fn().mockResolvedValue(true),
  isFoundingWorkspaceAdmin: vi.fn().mockResolvedValue(false),
}));

vi.mock("@kubernetes/client-node", () => ({
  KubeConfig: vi.fn().mockImplementation(function () {
    return {
      loadFromDefault: vi.fn(),
      makeApiClient: vi.fn().mockReturnValue({
        patchNamespacedDeployment: mockPatchNamespacedDeployment,
      }),
    };
  }),
  CoreV1Api: vi.fn(),
  AppsV1Api: vi.fn(),
  CustomObjectsApi: vi.fn(),
}));

vi.mock("../db/client.js", () => ({ db: {} }));
vi.mock("../services/agent-pod-pool.js", () => ({
  getPod: vi.fn(),
  listPods: vi.fn(),
  deletePod: vi.fn(),
}));

import { clusterRoutes } from "./cluster.js";
import { resetVersionCache } from "../services/version-service.js";

const fetchMock = vi.fn();
let app: FastifyInstance;

beforeEach(async () => {
  resetVersionCache();
  fetchMock.mockReset().mockRejectedValue(new TypeError("fetch failed"));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("OPTIO_VERSION", "1.0.0");
  vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
  vi.stubEnv("OPTIO_UPDATE_CHECK", "true");
  vi.stubEnv("OPTIO_INSTANCE_ID", undefined);
  mockPatchNamespacedDeployment.mockReset().mockResolvedValue({});
  app = await buildRouteTestApp(clusterRoutes, {
    user: { id: "u1", workspaceId: null, workspaceRole: "admin" },
  });
});

afterEach(async () => {
  await app.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("OPTIO_UPDATE_CHECK=false", () => {
  beforeEach(() => {
    vi.stubEnv("OPTIO_UPDATE_CHECK", "false");
  });

  it("refuses the in-app update without touching the Deployment", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/cluster/update",
      payload: { targetVersion: "1.2.0" },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain("managed by the deployment");
    expect(mockPatchNamespacedDeployment).not.toHaveBeenCalled();
  });

  it("serves the version with the check off and no outbound request", async () => {
    const res = await app.inject({ method: "GET", url: "/api/cluster/version" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      current: "1.0.0",
      latest: null,
      updateAvailable: false,
      updateCheck: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("update check on (the default)", () => {
  it("retires direct image patching, even for a deployment admin", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/cluster/update",
      payload: { targetVersion: "1.2.0" },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain("update-plan");
    expect(mockPatchNamespacedDeployment).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("read-only update preview", () => {
  it("disables release checks even for admins when the deployment manages updates", async () => {
    vi.stubEnv("OPTIO_UPDATE_CHECK", "false");
    const res = await app.inject({ method: "GET", url: "/api/cluster/update-plan" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "disabled",
      canApply: false,
      blockers: ["managed"],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offers a redacted preview on desktops with sign-in disabled and refuses every update", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    vi.stubEnv("OPTIO_VERSION", "internal.hostname-123");
    const res = await app.inject({ method: "GET", url: "/api/cluster/update-plan" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: "unknown",
      canApply: false,
      current: "dev",
      blockers: expect.arrayContaining(["auth_disabled", "backup_unverified", "baseline_unknown"]),
    });
    expect(res.body).not.toContain("internal.hostname");
    const apply = await app.inject({
      method: "POST",
      url: "/api/cluster/update",
      payload: { targetVersion: "1.0.1" },
    });
    expect(apply.statusCode).toBe(409);
    expect(mockPatchNamespacedDeployment).not.toHaveBeenCalled();
  });
});
