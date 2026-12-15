import { beforeEach, describe, expect, it, vi } from "vitest";

const getCurrentUser = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ api: { getCurrentUser } }));

import { useCurrentUserStore, viewOf, type CurrentUser } from "./use-current-user";

const user = (workspaceRole: string | null): CurrentUser => ({
  id: "u1",
  provider: "github",
  email: "u@example.com",
  displayName: "U",
  avatarUrl: null,
  workspaceId: "w1",
  workspaceRole,
});

describe("viewOf: who may create and change work", () => {
  it("viewers are read-only", () => {
    const v = viewOf({ user: user("viewer"), authDisabled: false, loaded: true });
    expect(v.isViewer).toBe(true);
    expect(v.canMutate).toBe(false);
    expect(v.isAdmin).toBe(false);
  });

  it.each([
    ["member", true, true, true],
    ["admin", false, true, true],
    ["admin", false, false, false],
    ["viewer", true, false, false],
    ["viewer", true, undefined, false],
    ["member", true, undefined, true],
  ] as const)(
    "follows the server's deployment secret permission for role %s, designated=%s, permission=%s",
    (role, deploymentAdmin, canManageDeploymentSecrets, expected) => {
      const v = viewOf({
        user: { ...user(role), deploymentAdmin, canManageDeploymentSecrets },
        authDisabled: false,
        loaded: true,
      });
      expect(v.canManageDeploymentSecrets).toBe(expected);
    },
  );

  it("members and admins may", () => {
    expect(viewOf({ user: user("member"), authDisabled: false, loaded: true }).canMutate).toBe(
      true,
    );
    expect(viewOf({ user: user("admin"), authDisabled: false, loaded: true }).canMutate).toBe(true);
  });

  it("an unknown user may, so nothing flickers while loading or on auth-disabled installs", () => {
    const pending = viewOf({ user: null, authDisabled: false, loaded: false });
    expect(pending.canMutate).toBe(true);
    expect(pending.isViewer).toBe(false);
    const noRole = viewOf({ user: user(null), authDisabled: false, loaded: true });
    expect(noRole.canMutate).toBe(true);
  });

  it("auth disabled allows everything, whatever role the placeholder user carries", () => {
    const v = viewOf({ user: user("viewer"), authDisabled: true, loaded: true });
    expect(v.canMutate).toBe(true);
    expect(v.isViewer).toBe(false);
    expect(v.isAdmin).toBe(true);
    expect(v.canManageDeploymentSecrets).toBe(true);
  });
});

describe("load: a session the API no longer accepts", () => {
  beforeEach(() => useCurrentUserStore.getState().reset());

  it("is signed out when the API refuses the session", async () => {
    getCurrentUser.mockRejectedValueOnce(
      Object.assign(new Error("Invalid or expired session"), { status: 401 }),
    );
    await useCurrentUserStore.getState().load();
    expect(useCurrentUserStore.getState()).toMatchObject({ loaded: true, signedOut: true });
  });

  it("stays signed in when the API is down or unreachable", async () => {
    getCurrentUser.mockRejectedValueOnce(
      Object.assign(new Error("API error: 502"), { status: 502 }),
    );
    await useCurrentUserStore.getState().load();
    expect(useCurrentUserStore.getState()).toMatchObject({ loaded: true, signedOut: false });

    useCurrentUserStore.getState().reset();
    getCurrentUser.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await useCurrentUserStore.getState().load();
    expect(useCurrentUserStore.getState()).toMatchObject({ loaded: true, signedOut: false });
  });
});
