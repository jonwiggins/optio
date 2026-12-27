import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
}));

vi.mock("./session-service.js", () => ({
  revokeAllUserSessions: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./work-definition-service.js", () => ({
  deleteWorkspaceDefinitions: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../db/schema.js", () => ({
  workspaces: {
    id: "workspaces.id",
    name: "workspaces.name",
    slug: "workspaces.slug",
    createdAt: "workspaces.created_at",
    createdBy: "workspaces.created_by",
  },
  workspaceMembers: {
    id: "workspace_members.id",
    workspaceId: "workspace_members.workspace_id",
    userId: "workspace_members.user_id",
    role: "workspace_members.role",
    createdAt: "workspace_members.created_at",
  },
  users: {
    id: "users.id",
    email: "users.email",
    displayName: "users.display_name",
    avatarUrl: "users.avatar_url",
    defaultWorkspaceId: "users.default_workspace_id",
  },
}));

vi.mock("./deployment-settings.js", () => ({
  DEPLOYMENT_ADMINS_ALL_WORKSPACES: "deployment_admins_all_workspaces",
  switchEnabled: vi.fn().mockResolvedValue(false),
  workspaceCreationPolicy: vi
    .fn()
    .mockResolvedValue({ value: "everyone", source: "environment", environment: "everyone" }),
}));

import { db } from "../db/client.js";
import { revokeAllUserSessions } from "./session-service.js";
import { deleteWorkspaceDefinitions } from "./work-definition-service.js";
import {
  createWorkspace,
  getWorkspace,
  getWorkspaceBySlug,
  updateWorkspace,
  deleteWorkspace,
  listUserWorkspaces,
  getUserRole,
  listMembers,
  addMember,
  updateMemberRole,
  removeMember,
  ensureUserHasWorkspace,
  switchWorkspace,
  normalizeAutoJoinDomains,
} from "./workspace-service.js";

describe("workspace-service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("createWorkspace", () => {
    it("creates workspace and adds creator as admin", async () => {
      const ws = { id: "ws-1", name: "Test", slug: "test" };
      (db.insert as any) = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([ws]),
          onConflictDoUpdate: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([ws]),
          }),
        }),
      });

      // Mock user lookup for setting default workspace
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: "user-1", defaultWorkspaceId: null }]),
        }),
      });

      (db.update as any) = vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      });

      const result = await createWorkspace({ name: "Test", slug: "test" }, "user-1");
      expect(result).toEqual(ws);
      // Should have inserted workspace member
      expect(db.insert).toHaveBeenCalledTimes(2); // workspace + member
    });

    it("sanitizes slug to lowercase with dashes", async () => {
      let capturedValues: any;
      (db.insert as any) = vi.fn().mockReturnValue({
        values: vi.fn().mockImplementation((vals: any) => {
          capturedValues = vals;
          return { returning: vi.fn().mockResolvedValue([{ id: "ws-1", ...vals }]) };
        }),
      });

      await createWorkspace({ name: "Test", slug: "My Workspace!" });

      expect(capturedValues.slug).toBe("my-workspace-");
    });

    it("skips admin setup when no createdBy", async () => {
      (db.insert as any) = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: "ws-1" }]),
        }),
      });

      await createWorkspace({ name: "Test", slug: "test" });

      // Only one insert (workspace), not two
      expect(db.insert).toHaveBeenCalledTimes(1);
    });
  });

  describe("getWorkspace", () => {
    it("returns workspace when found", async () => {
      const ws = { id: "ws-1", name: "Test" };
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([ws]),
        }),
      });

      const result = await getWorkspace("ws-1");
      expect(result).toEqual(ws);
    });

    it("returns null when not found", async () => {
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      });

      const result = await getWorkspace("nonexistent");
      expect(result).toBeNull();
    });
  });

  describe("getWorkspaceBySlug", () => {
    it("returns workspace by slug", async () => {
      const ws = { id: "ws-1", slug: "my-ws" };
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([ws]),
        }),
      });

      const result = await getWorkspaceBySlug("my-ws");
      expect(result).toEqual(ws);
    });
  });

  describe("updateWorkspace", () => {
    it("updates workspace fields", async () => {
      let capturedSet: any;
      (db.update as any) = vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((vals: any) => {
          capturedSet = vals;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: "ws-1", name: "Updated" }]),
            }),
          };
        }),
      });

      const result = await updateWorkspace("ws-1", { name: "Updated" });
      expect(result!.name).toBe("Updated");
      expect(capturedSet.name).toBe("Updated");
      expect(capturedSet.updatedAt).toBeInstanceOf(Date);
    });

    it("sanitizes slug on update", async () => {
      let capturedSet: any;
      (db.update as any) = vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((vals: any) => {
          capturedSet = vals;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: "ws-1" }]),
            }),
          };
        }),
      });

      await updateWorkspace("ws-1", { slug: "My Slug!" });
      expect(capturedSet.slug).toBe("my-slug-");
    });

    it("returns null when workspace not found", async () => {
      (db.update as any) = vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      });

      const result = await updateWorkspace("nonexistent", { name: "X" });
      expect(result).toBeNull();
    });
  });

  describe("deleteWorkspace", () => {
    it("deletes a workspace and its scheduled Tasks and Jobs in one transaction", async () => {
      const order: string[] = [];
      const tx = {
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockImplementation(async () => {
              order.push("workspace");
              return [{ id: "ws-1", name: "Test" }];
            }),
          }),
        }),
      };
      (db.transaction as any) = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
      vi.mocked(deleteWorkspaceDefinitions).mockImplementation(async () => {
        order.push("definitions");
      });

      await deleteWorkspace("ws-1");

      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(deleteWorkspaceDefinitions).toHaveBeenCalledWith("ws-1", tx);
      expect(tx.delete).toHaveBeenCalledWith(expect.objectContaining({ id: "workspaces.id" }));
      expect(order).toEqual(["definitions", "workspace"]);
    });
  });

  describe("listUserWorkspaces", () => {
    it("returns workspaces user belongs to with roles", async () => {
      const rows = [{ id: "ws-1", name: "Test", slug: "test", role: "admin" }];
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(rows),
          }),
        }),
      });

      const result = await listUserWorkspaces("user-1");
      expect(result).toEqual(rows);
    });
  });

  describe("getUserRole", () => {
    it("returns role when user is a member", async () => {
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ role: "admin" }]),
        }),
      });

      const result = await getUserRole("ws-1", "user-1");
      expect(result).toBe("admin");
    });

    it("returns null when user is not a member", async () => {
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      });

      const result = await getUserRole("ws-1", "user-1");
      expect(result).toBeNull();
    });
  });

  describe("listMembers", () => {
    it("returns members with user info", async () => {
      const members = [
        { id: "m-1", userId: "u-1", role: "admin", email: "a@b.com", displayName: "User" },
      ];
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(members),
          }),
        }),
      });

      const result = await listMembers("ws-1");
      expect(result).toEqual(members);
    });
  });

  describe("addMember", () => {
    it("validates user exists and adds member", async () => {
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: "user-1" }]),
        }),
      });

      (db.insert as any) = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: "m-1" }]),
          }),
        }),
      });

      await addMember("ws-1", "user-1", "member");
      expect(db.insert).toHaveBeenCalled();
    });

    it("throws when user not found", async () => {
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      });

      await expect(addMember("ws-1", "nonexistent")).rejects.toThrow("User not found");
    });

    it("throws when membership already exists", async () => {
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: "user-1" }]),
        }),
      });

      // onConflictDoNothing + returning yields [] when the row already exists
      (db.insert as any) = vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      });

      await expect(addMember("ws-1", "user-1", "member")).rejects.toThrow(
        "User is already a member of this workspace",
      );
    });
  });

  describe("updateMemberRole", () => {
    it("updates the member role", async () => {
      (db.update as any) = vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      });
      (db.delete as any) = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });

      await updateMemberRole("ws-1", "user-1", "admin");
      expect(db.update).toHaveBeenCalled();
    });

    it("revokes user sessions after role change", async () => {
      (db.update as any) = vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      });
      (db.delete as any) = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });

      await updateMemberRole("ws-1", "user-1", "viewer");
      expect(revokeAllUserSessions).toHaveBeenCalledWith("user-1");
    });
  });

  describe("removeMember", () => {
    const updateSet = vi.fn();
    beforeEach(() => {
      (db.delete as any) = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });
      updateSet.mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
      (db.update as any) = vi.fn().mockReturnValue({ set: updateSet });
    });

    it("removes a member from workspace", async () => {
      await removeMember("ws-1", "user-1");
      expect(db.delete).toHaveBeenCalled();
    });

    it("forgets the workspace as the removed user's default", async () => {
      await removeMember("ws-1", "user-1");
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ defaultWorkspaceId: null }));
    });

    it("revokes user sessions after removal", async () => {
      await removeMember("ws-1", "user-1");
      expect(revokeAllUserSessions).toHaveBeenCalledWith("user-1");
    });
  });

  describe("ensureUserHasWorkspace", () => {
    /** Each db.select() call answers the next result, however its query ends. */
    function selects(...results: unknown[][]) {
      let call = 0;
      (db.select as any) = vi.fn().mockImplementation(() => {
        const rows = results[call++] ?? [];
        const done = Promise.resolve(rows);
        const orderBy = vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) });
        const where = vi.fn().mockReturnValue(
          Object.assign(done, {
            orderBy,
            limit: vi.fn().mockResolvedValue(rows),
          }),
        );
        return {
          from: vi
            .fn()
            .mockReturnValue(
              Object.assign(done, { where, orderBy, limit: vi.fn().mockResolvedValue(rows) }),
            ),
        };
      });
      (db.update as any) = vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
      });
    }

    it("returns the existing default workspace while the user is still a member", async () => {
      selects([{ defaultWorkspaceId: "ws-1" }], [{ role: "member" }]);
      const result = await ensureUserHasWorkspace("user-1");
      expect(result).toBe("ws-1");
      expect(db.update).not.toHaveBeenCalled();
    });

    it("sets first membership workspace as default when no default", async () => {
      selects([{ defaultWorkspaceId: null }], [{ workspaceId: "ws-existing" }]);
      const result = await ensureUserHasWorkspace("user-1");
      expect(result).toBe("ws-existing");
      expect(db.update).toHaveBeenCalled();
    });

    it("never returns a default the user is no longer a member of", async () => {
      // default → no role there → their remaining membership
      selects([{ defaultWorkspaceId: "ws-gone" }], [], [{ workspaceId: "ws-other" }]);
      const result = await ensureUserHasWorkspace("user-1");
      expect(result).toBe("ws-other");
    });

    it("adopts the memberless founding workspace instead of creating a second one", async () => {
      // Fresh install (#874): migration 0022's default workspace has no
      // members, so the first sign-in must join it rather than create its
      // own workspace beside it.
      selects(
        [{ defaultWorkspaceId: null }], // their saved default: none
        [], // memberships: none
        [{ defaultWorkspaceId: null }], // re-check inside the lock
        [], // memberships: still none
        [{ id: "ws-founding" }], // the founding workspace
        [], // nobody belongs to it
      );
      (db.transaction as any) = vi.fn(async (fn: (t: typeof db) => Promise<unknown>) => fn(db));
      (db.execute as any) = vi.fn().mockResolvedValue(undefined);
      const values = vi.fn().mockResolvedValue(undefined);
      (db.insert as any) = vi.fn().mockReturnValue({ values });

      const result = await ensureUserHasWorkspace("user-1");

      expect(result).toBe("ws-founding");
      expect(db.insert).toHaveBeenCalledTimes(1);
      expect(values).toHaveBeenCalledWith({
        workspaceId: "ws-founding",
        userId: "user-1",
        role: "admin",
      });
      expect(db.update).toHaveBeenCalled(); // saved as their default
    });

    it("creates its own workspace when the founding one already has members", async () => {
      selects(
        [{ defaultWorkspaceId: null }],
        [],
        [{ defaultWorkspaceId: null }],
        [],
        [{ id: "ws-founding" }],
        [{ userId: "someone-else" }], // the founding workspace is taken
        [], // no slug clash
        [{ defaultWorkspaceId: null }], // createWorkspace re-reads the user
      );
      (db.transaction as any) = vi.fn(async (fn: (t: typeof db) => Promise<unknown>) => fn(db));
      (db.execute as any) = vi.fn().mockResolvedValue(undefined);
      (db.insert as any) = vi.fn().mockImplementation(() => ({
        values: vi.fn().mockImplementation(() => {
          const done = Promise.resolve(undefined);
          return Object.assign(done, {
            returning: vi.fn().mockResolvedValue([{ id: "ws-new", name: "Default" }]),
          });
        }),
      }));

      const result = await ensureUserHasWorkspace("user-1");

      expect(result).toBe("ws-new");
    });
  });

  describe("switchWorkspace", () => {
    it("switches workspace when user is a member", async () => {
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ role: "member" }]),
        }),
      });

      (db.update as any) = vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      });

      await switchWorkspace("user-1", "ws-2");
      expect(db.update).toHaveBeenCalled();
    });

    it("throws when user is not a member", async () => {
      (db.select as any) = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      });

      await expect(switchWorkspace("user-1", "ws-2")).rejects.toThrow(
        "Not a member of this workspace",
      );
    });
  });
});

describe("normalizeAutoJoinDomains", () => {
  it("rejects domains anyone can get an address on, including Apple's relay domains", () => {
    expect(normalizeAutoJoinDomains(["acme.com", "@Acme.com"])).toEqual({ domains: ["acme.com"] });
    for (const d of ["gmail.com", "privaterelay.appleid.com", "private.icloud.com"]) {
      expect(normalizeAutoJoinDomains([d])).toEqual({
        error: expect.stringContaining(`Anyone can get a ${d} address`),
      });
    }
  });
});
