import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import { and, eq, sql } from "drizzle-orm";
import { optioActions, users, workspaceMembers } from "../db/schema.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { deploymentSettingsRoutes } from "../routes/deployment-settings.js";
import { workspaceRoutes } from "../routes/workspaces.js";
import {
  DEPLOYMENT_ADMINS_ALL_WORKSPACES,
  WORKSPACE_CREATION_KEY,
  forgetSwitches,
  getDeploymentSetting,
  setDeploymentSetting,
  switchEnabled,
} from "./deployment-settings.js";
import { RUN_RETENTION, runRetentionDays } from "./run-retention.js";

beforeEach(async () => {
  vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
  vi.stubEnv("OPTIO_DEPLOYMENT_ADMINS", "");
  vi.stubEnv("OPTIO_WORKSPACE_CREATION", "");
  vi.stubEnv("OPTIO_REMOTE_WORKSPACES", "false");
  vi.stubEnv("OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES", "");
  vi.stubEnv("OPTIO_RUN_LOG_RETENTION_DAYS", "");
  await setDeploymentSetting(RUN_RETENTION.key, null, null);
  forgetSwitches();
  await setDeploymentSetting("remoteWorkspaces.enabled", null, null);
  await setDeploymentSetting(DEPLOYMENT_ADMINS_ALL_WORKSPACES.key, null, null);
  await setDeploymentSetting(WORKSPACE_CREATION_KEY, null, null);
});
afterEach(() => vi.unstubAllEnvs());

async function appAs(deploymentAdmin = false) {
  const ws = await insertWorkspace();
  const [user] = await db
    .insert(users)
    .values({
      email: randomUUID() + "@settings.example.test",
      provider: "github",
      externalId: randomUUID(),
      displayName: "Settings test",
      deploymentAdmin,
    })
    .returning();
  await db.insert(workspaceMembers).values({ userId: user.id, workspaceId: ws.id, role: "admin" });
  return buildRouteTestApp(
    async (app) => {
      await deploymentSettingsRoutes(app);
      await workspaceRoutes(app);
    },
    { user: { id: user.id, workspaceId: ws.id, workspaceRole: "admin" } },
  );
}

describe("deployment workspace-creation policy", () => {
  it("restricts remote-provider overrides to deployment admins and restores the environment", async () => {
    const admin = await appAs(true);
    const workspaceAdmin = await appAs();
    try {
      const denied = await workspaceAdmin.inject({
        method: "PUT",
        url: "/api/deployment-settings",
        payload: { remoteWorkspaces: true },
      });
      expect(denied.statusCode).toBe(403);
      expect(await getDeploymentSetting("remoteWorkspaces.enabled")).toBeUndefined();
      const enabled = await admin.inject({
        method: "PUT",
        url: "/api/deployment-settings",
        payload: { remoteWorkspaces: true },
      });
      expect(enabled.statusCode).toBe(200);
      expect(enabled.json().remoteWorkspaces).toEqual({
        value: true,
        environment: false,
        source: "app",
      });
      expect(
        (await workspaceAdmin.inject({ method: "GET", url: "/api/deployment-settings" })).json()
          .remoteWorkspaces.value,
      ).toBe(true);
      vi.stubEnv("OPTIO_REMOTE_WORKSPACES", "true");
      const disabled = await admin.inject({
        method: "PUT",
        url: "/api/deployment-settings",
        payload: { remoteWorkspaces: false },
      });
      expect(disabled.statusCode).toBe(200);
      expect(disabled.json().remoteWorkspaces).toEqual({
        value: false,
        environment: true,
        source: "app",
      });
      const follow = await admin.inject({
        method: "PUT",
        url: "/api/deployment-settings",
        payload: { remoteWorkspaces: null },
      });
      expect(follow.statusCode).toBe(200);
      expect(follow.json().remoteWorkspaces).toEqual({
        value: true,
        environment: true,
        source: "environment",
      });
      expect(await getDeploymentSetting("remoteWorkspaces.enabled")).toBeUndefined();
    } finally {
      await admin.close();
      await workspaceAdmin.close();
    }
  });

  it("retains everyone by default, while separating workspace and deployment admins", async () => {
    const app = await appAs();
    try {
      const response = await app.inject({ method: "GET", url: "/api/deployment-settings" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        workspaceCreation: { value: "everyone", environment: "everyone", source: "environment" },
        remoteWorkspaces: { value: false, environment: false, source: "environment" },
        onboarding: { value: false, environment: false, source: "environment" },
        sessionMaxHours: {
          value: null,
          environment: null,
          source: "environment",
          min: 1,
          max: 720,
        },
        sessionIdleMinutes: {
          value: null,
          environment: null,
          source: "environment",
          min: 5,
          max: 10_080,
        },
        cliKeyMaxDays: { value: null, environment: null, source: "environment", min: 1, max: 3650 },
        runRetention: {
          value: null,
          environment: null,
          source: "environment",
          min: 1,
          max: 36_500,
        },
        deploymentAdminsAllWorkspaces: { value: false, environment: false, source: "environment" },
        mergeConfirmation: { value: false, environment: false, source: "environment" },
        canEdit: false,
        mayCreateWorkspace: true,
      });
    } finally {
      await app.close();
    }
  });

  it("refuses a workspace admin changing deployment policy without writing it", async () => {
    const app = await appAs();
    try {
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/deployment-settings",
            payload: { workspaceCreation: "admins" },
          })
        ).statusCode,
      ).toBe(403);
      expect(await getDeploymentSetting(WORKSPACE_CREATION_KEY)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("applies an admin override to other callers immediately and enforces it on creation", async () => {
    const admin = await appAs(true);
    const member = await appAs();
    try {
      const changed = await admin.inject({
        method: "PUT",
        url: "/api/deployment-settings",
        payload: { workspaceCreation: "admins" },
      });
      expect(changed.statusCode).toBe(200);
      expect(changed.json()).toMatchObject({
        canEdit: true,
        mayCreateWorkspace: true,
        workspaceCreation: { value: "admins", source: "app" },
      });
      expect(
        (await member.inject({ method: "GET", url: "/api/deployment-settings" })).json(),
      ).toMatchObject({ mayCreateWorkspace: false });
      const name = "settings-" + randomUUID();
      expect(
        (
          await member.inject({
            method: "POST",
            url: "/api/workspaces",
            payload: { name, slug: name },
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await admin.inject({
            method: "POST",
            url: "/api/workspaces",
            payload: { name, slug: name },
          })
        ).statusCode,
      ).toBe(201);
    } finally {
      await admin.close();
      await member.close();
    }
  });

  it("removes an override when following the environment again", async () => {
    vi.stubEnv("OPTIO_WORKSPACE_CREATION", "admins");
    const admin = await appAs(true);
    try {
      await admin.inject({
        method: "PUT",
        url: "/api/deployment-settings",
        payload: { workspaceCreation: "everyone" },
      });
      const response = await admin.inject({
        method: "PUT",
        url: "/api/deployment-settings",
        payload: { workspaceCreation: null },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().workspaceCreation).toEqual({
        value: "admins",
        environment: "admins",
        source: "environment",
      });
      expect(await getDeploymentSetting(WORKSPACE_CREATION_KEY)).toBeUndefined();
    } finally {
      await admin.close();
    }
  });
});

describe("a setting the deployment's config pins (deploymentAdminsAllWorkspaces)", () => {
  it("follows the app's value while the config leaves it unset", async () => {
    const admin = await appAs(true);
    try {
      const on = await admin.inject({
        method: "PUT",
        url: "/api/deployment-settings",
        payload: { deploymentAdminsAllWorkspaces: true },
      });
      expect(on.statusCode).toBe(200);
      expect(on.json().deploymentAdminsAllWorkspaces).toEqual({
        value: true,
        environment: false,
        source: "app",
      });
      forgetSwitches();
      expect(await switchEnabled(DEPLOYMENT_ADMINS_ALL_WORKSPACES)).toBe(true);
    } finally {
      await admin.close();
    }
  });

  it.each([
    ["false", false, true],
    ["true", true, false],
  ])(
    "lets config (%s) win over a saved value, reports it, and refuses a change with a 409",
    async (env, value, saved) => {
      await setDeploymentSetting(DEPLOYMENT_ADMINS_ALL_WORKSPACES.key, saved, null);
      vi.stubEnv("OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES", env);
      forgetSwitches();
      const admin = await appAs(true);
      try {
        const read = await admin.inject({ method: "GET", url: "/api/deployment-settings" });
        expect(read.json().deploymentAdminsAllWorkspaces).toEqual({
          value,
          environment: value,
          source: "config",
          configEnv: "OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES",
        });
        expect(await switchEnabled(DEPLOYMENT_ADMINS_ALL_WORKSPACES)).toBe(value);

        for (const payload of [
          { deploymentAdminsAllWorkspaces: saved },
          { deploymentAdminsAllWorkspaces: null },
          // A change to another setting in the same body is refused with it.
          { onboarding: true, deploymentAdminsAllWorkspaces: value },
        ]) {
          const put = await admin.inject({
            method: "PUT",
            url: "/api/deployment-settings",
            payload,
          });
          expect(put.statusCode).toBe(409);
          expect(put.json()).toEqual({
            error:
              "Set by OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES in the deployment config; change it there",
          });
        }
        expect(await getDeploymentSetting(DEPLOYMENT_ADMINS_ALL_WORKSPACES.key)).toBe(saved);
        expect(await getDeploymentSetting("onboarding.enabled")).toBeUndefined();

        // Settings the config doesn't pin still change.
        const other = await admin.inject({
          method: "PUT",
          url: "/api/deployment-settings",
          payload: { workspaceCreation: "admins" },
        });
        expect(other.statusCode).toBe(200);
      } finally {
        await admin.close();
      }
    },
  );
});

describe("run retention setting (config over the app)", () => {
  const put = (app: Awaited<ReturnType<typeof appAs>>, payload: Record<string, unknown>) =>
    app.inject({ method: "PUT", url: "/api/deployment-settings", payload });

  it("a deployment admin sets days or keeps forever; each change is audited", async () => {
    const admin = await appAs(true);
    try {
      const set = await put(admin, { runRetentionDays: 90 });
      expect(set.statusCode).toBe(200);
      expect(set.json().runRetention).toMatchObject({ value: 90, source: "app" });
      expect(await runRetentionDays()).toBe(90);
      const off = await put(admin, { runRetentionDays: null });
      expect(off.statusCode).toBe(200);
      expect(off.json().runRetention).toMatchObject({ value: null, source: "environment" });
      expect(await getDeploymentSetting(RUN_RETENTION.key)).toBeUndefined();
      expect(await runRetentionDays()).toBeNull();
      // logAction writes asynchronously. Check both changes and their scope.
      await vi.waitFor(async () => {
        const audited = await db
          .select({ workspaceId: optioActions.workspaceId, result: optioActions.result })
          .from(optioActions)
          .where(
            and(
              eq(optioActions.action, "deployment_settings.update"),
              sql`${optioActions.result}->>'key' = ${RUN_RETENTION.key}`,
            ),
          );
        expect(audited).toEqual(
          expect.arrayContaining(
            [90, null].map((value) => ({
              workspaceId: null,
              result: { key: RUN_RETENTION.key, value },
            })),
          ),
        );
      });
    } finally {
      await admin.close();
    }
  });

  it("accepts only whole days from 1 to 36500", async () => {
    const admin = await appAs(true);
    try {
      for (const bad of [0, -1, 36_501, 1.5, "90"]) {
        expect((await put(admin, { runRetentionDays: bad })).statusCode).toBe(400);
      }
      expect(await getDeploymentSetting(RUN_RETENTION.key)).toBeUndefined();
      expect((await put(admin, { runRetentionDays: 1 })).statusCode).toBe(200);
      expect((await put(admin, { runRetentionDays: 36_500 })).statusCode).toBe(200);
    } finally {
      await admin.close();
    }
  });

  it("is refused to anyone but a deployment admin", async () => {
    const workspaceAdmin = await appAs();
    try {
      expect((await put(workspaceAdmin, { runRetentionDays: 30 })).statusCode).toBe(403);
      expect(await getDeploymentSetting(RUN_RETENTION.key)).toBeUndefined();
    } finally {
      await workspaceAdmin.close();
    }
  });

  it("the config wins when set: shown as config-managed, a change is a 409 that saves nothing", async () => {
    const admin = await appAs(true);
    try {
      expect((await put(admin, { runRetentionDays: 400 })).statusCode).toBe(200);
      vi.stubEnv("OPTIO_RUN_LOG_RETENTION_DAYS", "30");
      const read = await admin.inject({ method: "GET", url: "/api/deployment-settings" });
      expect(read.json().runRetention).toMatchObject({
        value: 30,
        source: "config",
        environment: 30,
        configEnv: "OPTIO_RUN_LOG_RETENTION_DAYS",
      });
      expect(await runRetentionDays()).toBe(30);

      const refused = await put(admin, {
        runRetentionDays: 7,
        onboarding: true,
        deploymentAdminsAllWorkspaces: true,
      });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toBe(
        "Set by OPTIO_RUN_LOG_RETENTION_DAYS in the deployment config; change it there",
      );
      // Nothing in the request was saved.
      expect(await getDeploymentSetting(RUN_RETENTION.key)).toBe(400);
      expect(await getDeploymentSetting(DEPLOYMENT_ADMINS_ALL_WORKSPACES.key)).toBeUndefined();
      expect(await getDeploymentSetting("onboarding.enabled")).toBeUndefined();
      // Other settings still change while the config holds the retention.
      expect((await put(admin, { onboarding: false })).statusCode).toBe(200);
      await setDeploymentSetting("onboarding.enabled", null, null);

      // "0" or a value it can't read is the config saying off: still config's.
      for (const off of ["0", "90d"]) {
        vi.stubEnv("OPTIO_RUN_LOG_RETENTION_DAYS", off);
        expect(await runRetentionDays()).toBeNull();
        expect((await put(admin, { runRetentionDays: 7 })).statusCode).toBe(409);
      }
      // Unset again: the app's saved value applies.
      vi.stubEnv("OPTIO_RUN_LOG_RETENTION_DAYS", "");
      expect(await runRetentionDays()).toBe(400);
    } finally {
      await admin.close();
    }
  });
});
