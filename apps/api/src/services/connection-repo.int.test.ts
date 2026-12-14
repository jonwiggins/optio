/**
 * Which connections apply to a repo, against real Postgres.
 *
 * `GET /api/repos/:id/connections` used to ask the per-task resolver with an
 * empty agent type, which matched no assignment limited to specific agents —
 * a repo's "Status page API" connection for claude-code simply wasn't listed.
 * The resolver also judged a connection by its first covering assignment
 * only, so a global assignment limited to another agent could hide the
 * repo's own assignment for this one.
 */
import { randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../db/client.js";
import { connectionAssignments, connectionProviders, connections, users } from "../db/schema.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { insertRepo, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { connectionRoutes } from "../routes/connections.js";
import {
  createConnection,
  getConnectionsForTask,
  listConnectionsForRepo,
  seedBuiltInProviders,
} from "./connection-service.js";
import { buildAgentEnvironment, environmentOptions } from "./agent-environment-service.js";
import { getDefaultWorkspaceId } from "./repo-service.js";
import { logger } from "../logger.js";

async function seed() {
  const ws = await insertWorkspace();
  const repo = await insertRepo({ workspaceId: ws.id });
  const otherRepo = await insertRepo({ workspaceId: ws.id });
  const [provider] = await db
    .insert(connectionProviders)
    .values({ slug: `it-http-${randomBytes(3).toString("hex")}`, name: "IT HTTP", type: "http" })
    .returning();

  const connection = async (
    name: string,
    assignments: Array<{ repoId?: string; agentTypes?: string[]; permission?: string }>,
    enabled = true,
  ) => {
    const [conn] = await db
      .insert(connections)
      .values({ name, providerId: provider.id, workspaceId: ws.id, enabled })
      .returning();
    // Inserted one by one, in order: the order the old resolver saw them.
    for (const a of assignments) {
      await db.insert(connectionAssignments).values({ connectionId: conn.id, ...a });
    }
    return conn;
  };

  await connection("Notion", [{}]);
  await connection("Status page API", [{ repoId: repo.id, agentTypes: ["claude-code"] }]);
  await connection("Other repo only", [{ repoId: otherRepo.id }]);
  await connection("Codex everywhere, all agents here", [
    { agentTypes: ["codex"], permission: "read" },
    { repoId: repo.id, permission: "write" },
  ]);
  await connection("Disabled", [{}], false);
  return { ws, repo };
}

describe("connections for a repo", () => {
  it("lists every connection that applies to the repo, with its agent-type scope", async () => {
    const { ws, repo } = await seed();

    const listed = await listConnectionsForRepo(repo.repoUrl, ws.id);
    const byName = Object.fromEntries(listed.map((c) => [c.name, c.agentTypes]));
    expect(byName).toEqual({
      Notion: [],
      "Status page API": ["claude-code"],
      "Codex everywhere, all agents here": [],
    });
    const statusPage = listed.find((c) => c.name === "Status page API")!;
    expect(statusPage.provider?.name).toBe("IT HTTP");
    expect(statusPage.assignments).toHaveLength(1);

    // The route returns exactly that.
    const app = await buildRouteTestApp(connectionRoutes, {
      user: { id: "u-it", workspaceId: ws.id, workspaceRole: "admin" },
    });
    const res = await app.inject({ method: "GET", url: `/api/repos/${repo.id}/connections` });
    expect(res.statusCode, res.body).toBe(200);
    const routed = res.json().connections as Array<{ name: string; agentTypes: string[] }>;
    expect(routed.map((c) => [c.name, c.agentTypes]).sort()).toEqual(Object.entries(byName).sort());
    await app.close();
  });

  it("injects a connection when any of its covering assignments allows the agent", async () => {
    const { ws, repo } = await seed();

    const forClaude = await getConnectionsForTask(repo.repoUrl, "claude-code", ws.id);
    const claude = Object.fromEntries(forClaude.map((c) => [c.connectionName, c.permission]));
    expect(claude).toEqual({
      Notion: "read",
      "Status page API": "read",
      // The global codex-only assignment no longer hides the repo's own one,
      // whose permission applies.
      "Codex everywhere, all agents here": "write",
    });

    const forCodex = await getConnectionsForTask(repo.repoUrl, "codex", ws.id);
    const codex = Object.fromEntries(forCodex.map((c) => [c.connectionName, c.permission]));
    expect(codex).toEqual({
      Notion: "read",
      // Both assignments cover codex here; the repo's own wins.
      "Codex everywhere, all agents here": "write",
    });
  });
});

describe("workspace-scoped repo assignments", () => {
  beforeAll(async () => {
    await seedBuiltInProviders();
  });

  const assign = (
    name: string,
    workspaceId: string | null,
    repoId: string | null,
    ownerUserId?: string,
  ) =>
    createConnection(
      {
        name,
        ownerUserId,
        providerSlug: "custom-mcp",
        config: { command: name },
        assignments: [{ repoId }],
      },
      workspaceId,
    );

  it("selects each workspace's own registration for pod work, the picker and the repo listing", async () => {
    const a = await insertWorkspace();
    const b = await insertWorkspace();
    const first = await insertRepo({ workspaceId: a.id });
    const second = await insertRepo({ workspaceId: b.id, repoUrl: first.repoUrl });
    const left = await assign("left", a.id, first.id);
    const right = await assign("right", b.id, second.id);
    const shared = await assign("shared", null, null);
    await db
      .insert(connectionAssignments)
      .values([first, second].map((repo) => ({ connectionId: shared.id, repoId: repo.id })));
    for (const [ws, repo, other, own, foreign] of [
      [a, first, second, left, right],
      [b, second, first, right, left],
    ] as const) {
      const work = {
        workspaceId: ws.id,
        repoUrl: repo.repoUrl,
        agentType: "codex",
        ownerUserId: null,
      };
      const env = await buildAgentEnvironment(work, logger);
      const files = JSON.parse(Buffer.from(env.OPTIO_SETUP_FILES, "base64").toString()) as {
        path: string;
        content: string;
      }[];
      const mcp = JSON.parse(files.find((f) => f.path === ".mcp.json")!.content).mcpServers;
      expect(Object.keys(mcp).sort()).toEqual([own.name, shared.name].sort());
      const options = await environmentOptions(work);
      expect(
        options.connections
          .filter((c) => c.default)
          .map((c) => c.id)
          .sort(),
      ).toEqual([own.id, shared.id].sort());
      const selected = await getConnectionsForTask(repo.repoUrl, "codex", ws.id, null, {
        add: [foreign.id],
        remove: [own.id],
      });
      expect(selected.map((c) => c.connectionId)).toEqual([shared.id]);

      const app = await buildRouteTestApp(connectionRoutes, {
        user: { id: "u-it", workspaceId: ws.id, workspaceRole: "member" },
      });
      try {
        const res = await app.inject({ method: "GET", url: `/api/repos/${repo.id}/connections` });
        expect(res.statusCode).toBe(200);
        expect(
          res
            .json()
            .connections.map((c: { id: string }) => c.id)
            .sort(),
        ).toEqual([own.id, shared.id].sort());
        expect(res.body).toContain(repo.id);
        expect(res.body).not.toContain(other.id);
        const wrong = await app.inject({
          method: "GET",
          url: `/api/repos/${other.id}/connections`,
        });
        expect(wrong.statusCode).toBe(404);
      } finally {
        await app.close();
      }
    }
  });

  it("normalizes clone spellings but never picks one of two ambiguous registrations", async () => {
    const ws = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: ws.id });
    const own = await assign("registered", ws.id, repo.id);
    const alias = repo.repoUrl.replace("https://github.com/", "git@github.com:") + ".git";
    const resolve = async (url: string) =>
      (await getConnectionsForTask(url, "codex", ws.id)).map((c) => c.connectionId);
    expect(await resolve(alias)).toContain(own.id);
    expect(await resolve(repo.repoUrl.replace("github.com/", "github.com:443/"))).toContain(own.id);
    expect(await resolve(repo.repoUrl.replace("github.com/", "github.com:8443/"))).not.toContain(
      own.id,
    );
    expect(await resolve(repo.repoUrl + "/extra")).not.toContain(own.id);
    const other = await insertRepo({ workspaceId: ws.id, repoUrl: repo.repoUrl + ".git" });
    const peer = await assign("also-registered", ws.id, other.id);
    const ids = await resolve(repo.repoUrl);
    expect(ids).not.toContain(own.id);
    expect(ids).not.toContain(peer.id);
  });

  it("keeps private assignments and explicit additions within the owner's workspace", async () => {
    const a = await insertWorkspace();
    const b = await insertWorkspace();
    const repo = await insertRepo({ workspaceId: a.id });
    await insertRepo({ workspaceId: b.id, repoUrl: repo.repoUrl });
    const [owner] = await db
      .insert(users)
      .values({
        provider: "github",
        externalId: "it-assignment",
        email: "owner@example.invalid",
        displayName: "Owner",
      })
      .returning();
    const mine = await assign("personal", a.id, repo.id, owner.id);
    const resolve = async (ws: string, user: string | null) =>
      (await getConnectionsForTask(repo.repoUrl, "codex", ws, user, { add: [mine.id] })).map(
        (c) => c.connectionId,
      );
    expect(await resolve(a.id, owner.id)).toContain(mine.id);
    expect(await resolve(a.id, null)).not.toContain(mine.id);
    expect(await resolve(b.id, owner.id)).not.toContain(mine.id);
  });

  it("uses Default before an unscoped legacy repo and limits standalone work to global assignments", async () => {
    const ws = await getDefaultWorkspaceId();
    expect(ws).toBeTruthy();
    const other = await insertWorkspace();
    const legacy = await insertRepo({ workspaceId: null });
    const foreignRepo = await insertRepo({ workspaceId: other.id, repoUrl: legacy.repoUrl });
    const local = await assign("legacy", null, legacy.id);
    const foreign = await assign("foreign", other.id, foreignRepo.id);
    const stray = await assign("other-global", other.id, null);
    const names = async (url: string) =>
      (await getConnectionsForTask(url, "codex", null, null, { add: [foreign.id, stray.id] })).map(
        (c) => c.connectionName,
      );
    expect(await names(legacy.repoUrl)).toContain(local.name);
    const preferred = await insertRepo({ workspaceId: ws, repoUrl: legacy.repoUrl });
    const current = await assign("current", ws, preferred.id);
    const active = await names(legacy.repoUrl);
    expect(active).toContain(current.name);
    for (const c of [foreign, stray, local]) expect(active).not.toContain(c.name);
    const picker = await environmentOptions({
      workspaceId: null,
      repoUrl: legacy.repoUrl,
      agentType: "codex",
      ownerUserId: null,
    });
    expect(picker.connections.some((c) => c.id === current.id && c.default)).toBe(true);
    expect(picker.catalog.some((c) => c.id === foreign.id || c.id === stray.id)).toBe(false);
    const standalone = await names("");
    for (const c of [current, foreign, stray, local]) expect(standalone).not.toContain(c.name);
  });
});
