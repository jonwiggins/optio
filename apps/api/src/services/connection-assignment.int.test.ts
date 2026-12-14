/** Connection detail, assignment lists and saves share the repo page's workspace. */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import { connectionAssignments, connections, users } from "../db/schema.js";
import { connectionRoutes } from "../routes/connections.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { insertRepo, insertWorkspace } from "../test-utils/integration/fixtures.js";
import {
  createConnection,
  getConnection,
  getConnectionsForTask,
  seedBuiltInProviders,
} from "./connection-service.js";
import { getDefaultWorkspaceId } from "./repo-service.js";

beforeAll(async () => {
  await seedBuiltInProviders();
});
beforeEach(() => {
  vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const api = (
  workspaceId: string | null,
  workspaceRole: "member" | "admin" = "admin",
  id: string = randomUUID(),
) =>
  buildRouteTestApp(connectionRoutes, {
    user: workspaceId ? { id, workspaceId, workspaceRole } : null,
  });

async function setup(workspaceId: string | null, ownerUserId?: string, enabled = false) {
  const other = await insertWorkspace();
  const here = await insertRepo({ workspaceId });
  const there = await insertRepo({ workspaceId: other.id, repoUrl: here.repoUrl });
  const shared = await createConnection(
    { name: "Shared", providerSlug: "custom-mcp", ownerUserId },
    null,
  );
  const [hidden] = await db
    .insert(connectionAssignments)
    .values({
      connectionId: shared.id,
      repoId: there.id,
      enabled,
      permission: "write",
      agentTypes: ["codex"],
    })
    .returning();
  const stored = () =>
    db
      .select()
      .from(connectionAssignments)
      .where(eq(connectionAssignments.connectionId, shared.id));
  return { here, there, hidden, stored, shared, url: `/api/connections/${shared.id}` };
}

describe("connection assignment views", () => {
  it("returns the same global and workspace rows on the repo page, detail and assignment list", async () => {
    const ws = await insertWorkspace();
    const { shared, here, hidden, url } = await setup(ws.id, undefined, true);
    const alias = await insertRepo({ workspaceId: ws.id, repoUrl: here.repoUrl + ".git" });
    await db.insert(connectionAssignments).values([
      { connectionId: shared.id, repoId: null },
      { connectionId: shared.id, repoId: here.id },
      { connectionId: shared.id, repoId: alias.id, enabled: false },
    ]);
    const app = await api(ws.id, "member");
    try {
      const page = await app.inject({ method: "GET", url: `/api/repos/${here.id}/connections` });
      const visible = page
        .json()
        .connections.find((c: { id: string }) => c.id === shared.id).assignments;
      expect(visible).toHaveLength(3);
      for (const path of [url, url + "/assignments"]) {
        const result = await app.inject({ method: "GET", url: path });
        expect(result.statusCode).toBe(200);
        const body = result.json();
        expect(body.connection?.assignments ?? body.assignments).toEqual(
          expect.arrayContaining(visible),
        );
        expect(result.body).not.toContain(hidden.id);
        expect(result.body).not.toContain(hidden.repoId);
      }
      expect(
        (await app.inject({ method: "PATCH", url, payload: { assignments: [] } })).statusCode,
      ).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("preserves unseen assignments across edits, an empty selection, and a name-only save", async () => {
    const ws = await insertWorkspace();
    const { shared, here, hidden, url, stored } = await setup(ws.id);
    await db.insert(connectionAssignments).values({ connectionId: shared.id, repoId: here.id });
    const app = await api(ws.id);
    try {
      const read = await app.inject({ method: "GET", url });
      const assignments = read.json().connection.assignments;
      expect(assignments).toHaveLength(1);
      const result = await app.inject({
        method: "PATCH",
        url,
        payload: { name: "Renamed", assignments },
      });
      expect(result.statusCode).toBe(200);
      expect(result.json().connection.assignments).toMatchObject([{ repoId: here.id }]);
      expect(await stored()).toContainEqual(hidden);
      const test = await app.inject({ method: "POST", url: url + "/test" });
      expect(test.statusCode).toBe(200);
      expect(test.body).not.toContain(hidden.id);
      for (const payload of [{ assignments: [] }, { name: "No defaults" }, {}]) {
        const saved = await app.inject({ method: "PATCH", url, payload });
        expect(saved.statusCode).toBe(200);
        expect(saved.json().connection.assignments).toEqual([]);
        expect(await stored()).toEqual([hidden]);
      }
    } finally {
      await app.close();
    }
  });

  it("retains disabled and agent-specific defaults on a read and save", async () => {
    const ws = await insertWorkspace();
    const { shared, here, url, stored, hidden } = await setup(ws.id);
    const [global, local] = await db
      .insert(connectionAssignments)
      .values([
        {
          connectionId: shared.id,
          repoId: null,
          enabled: false,
          agentTypes: ["codex"],
          permission: "write",
        },
        {
          connectionId: shared.id,
          repoId: here.id,
          agentTypes: ["claude-code"],
          permission: "full",
        },
      ])
      .returning();
    const app = await api(ws.id);
    const active = async (url: string, agent: string) =>
      (await getConnectionsForTask(url, agent, ws.id)).find((c) => c.connectionId === shared.id);
    try {
      const read = (await app.inject({ method: "GET", url })).json().connection;
      for (const assignments of [
        read.assignments,
        [{ repoId: null }, { repoId: here.id.toUpperCase() }],
      ]) {
        const saved = await app.inject({ method: "PATCH", url, payload: { assignments } });
        expect(saved.statusCode).toBe(200);
        expect(await stored()).toEqual(expect.arrayContaining([global, local, hidden]));
        expect(await active("", "codex")).toBeUndefined();
        expect(await active(here.repoUrl, "codex")).toBeUndefined();
        expect((await active(here.repoUrl, "claude-code"))?.permission).toBe("full");
      }
      const edited = await app.inject({
        method: "PATCH",
        url,
        payload: {
          assignments: [
            { repoId: null, enabled: true },
            { repoId: here.id, agentTypes: ["claude-code", "codex"] },
          ],
        },
      });
      expect(edited.statusCode).toBe(200);
      expect((await active("", "codex"))?.permission).toBe("write");
      expect(await active("", "claude-code")).toBeUndefined();
      expect((await active(here.repoUrl, "codex"))?.permission).toBe("full");
    } finally {
      await app.close();
    }
  });

  it("refuses unavailable repos atomically and limits individual assignment edits", async () => {
    const ws = await insertWorkspace();
    const { shared, here, there, hidden, url, stored } = await setup(ws.id);
    const elsewhere = await insertRepo({ workspaceId: there.workspaceId });
    const [prior] = await db
      .insert(connectionAssignments)
      .values({ connectionId: shared.id, repoId: null })
      .returning();
    const app = await api(ws.id);
    try {
      for (const repoId of [elsewhere.id, randomUUID()]) {
        const assignments = [{ repoId: here.id }, { repoId }];
        const patch = await app.inject({
          method: "PATCH",
          url,
          payload: { name: "Rejected", assignments },
        });
        expect(patch.statusCode).toBe(404);
        const create = await app.inject({
          method: "POST",
          url: "/api/connections",
          payload: { name: "Rejected", providerSlug: "custom-mcp", assignments },
        });
        expect(create.statusCode).toBe(404);
        const post = await app.inject({
          method: "POST",
          url: url + "/assignments",
          payload: { repoId },
        });
        expect(post.statusCode).toBe(404);
      }
      expect(await db.select().from(connections).where(eq(connections.name, "Rejected"))).toEqual(
        [],
      );
      const path = `/api/connection-assignments/${hidden.id}`;
      expect(
        (await app.inject({ method: "PATCH", url: path, payload: { enabled: true } })).statusCode,
      ).toBe(404);
      expect((await app.inject({ method: "DELETE", url: path })).statusCode).toBe(404);
      expect(await stored()).toEqual(expect.arrayContaining([hidden, prior]));
      const added = await app.inject({
        method: "POST",
        url: url + "/assignments",
        payload: { repoId: here.id },
      });
      expect(added.statusCode).toBe(201);
      const own = `/api/connection-assignments/${added.json().assignment.id}`;
      expect(
        (await app.inject({ method: "PATCH", url: own, payload: { permission: "write" } }))
          .statusCode,
      ).toBe(200);
      expect((await app.inject({ method: "DELETE", url: own })).statusCode).toBe(204);
      expect(await stored()).toEqual(expect.arrayContaining([hidden, prior]));
      expect((await app.inject({ method: "GET", url })).json().connection.name).toBe(shared.name);
    } finally {
      await app.close();
    }
  });

  it("allows only the owner to edit a personal connection", async () => {
    const ws = await insertWorkspace();
    const [owner] = await db
      .insert(users)
      .values({
        provider: "github",
        externalId: randomUUID(),
        email: "test@example.invalid",
        displayName: "Owner",
      })
      .returning();
    const { url, here, hidden, stored, shared } = await setup(ws.id, owner.id);
    for (const [role, id, readStatus, editStatus] of [
      ["member", randomUUID(), 404, 403],
      ["admin", randomUUID(), 200, 403],
      ["member", owner.id, 200, 200],
    ] as const) {
      const app = await api(ws.id, role, id);
      try {
        const read = await app.inject({ method: "GET", url: url + "/assignments" });
        expect(read.statusCode).toBe(readStatus);
        expect(read.body).not.toContain(hidden.id);
        const change = await app.inject({
          method: "PATCH",
          url,
          payload: { assignments: [{ repoId: here.id }] },
        });
        expect(change.statusCode).toBe(editStatus);
        const check = await app.inject({ method: "POST", url: url + "/test" });
        expect(check.statusCode).toBe(editStatus);
        expect(Boolean((await getConnection(shared.id))?.lastCheckedAt)).toBe(id === owner.id);
        expect(await stored()).toContainEqual(hidden);
      } finally {
        await app.close();
      }
    }
  });

  it("uses Default and legacy registrations with sign-in disabled", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    const { here, there, hidden, stored, url } = await setup(null);
    const current = await insertRepo({ workspaceId: await getDefaultWorkspaceId() });
    const other = await createConnection(
      { name: "Other", providerSlug: "custom-mcp" },
      there.workspaceId,
    );
    const app = await api(null);
    try {
      const assignments = [null, here.id, current.id].map((repoId) => ({ repoId }));
      const saved = await app.inject({ method: "PATCH", url, payload: { assignments } });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().connection.assignments).toHaveLength(3);
      const read = await app.inject({ method: "GET", url: url + "/assignments" });
      expect(read.json().assignments).toHaveLength(3);
      expect(read.body).not.toContain(hidden.id);
      expect(await stored()).toContainEqual(hidden);
      expect(
        (await app.inject({ method: "GET", url: `/api/connections/${other.id}` })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "DELETE", url: `/api/connections/${other.id}` })).statusCode,
      ).toBe(404);
      expect(await getConnection(other.id)).not.toBeNull();
      expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(204);
      expect(await stored()).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
