/**
 * A ticket provider belongs to one workspace, chosen by a deployment admin.
 * Real Postgres, the real auth plugin and PATs: the provider list takes a
 * deployment admin and never returns credentials (GitLab tokens included),
 * only a deployment admin sets or changes a provider's workspace (default
 * the one they are in; deployment-wide with sign-in off), an older GitLab
 * row's plaintext token is moved into the secret store at boot, and the
 * Issues page shows a provider's tickets in its own workspace only (a
 * deployment-wide one's as before providers had workspaces).
 */
import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { ticketProviders, users, workspaceMembers, workspaces } from "../db/schema.js";
import { createApiKey } from "../services/api-key-service.js";
import { foundingWorkspaceId } from "../services/founding-workspace.js";
import { retrieveSecret, storeSecret } from "../services/secret-service.js";
import { sealPlaintextTicketProviderCredentials } from "../services/ticket-provider-credentials.js";
import authPlugin from "../plugins/auth.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import { ticketRoutes } from "./tickets.js";
import { issueRoutes } from "./issues.js";

// The Issues page asks each provider for its tickets; here every provider
// answers with one, so what a caller sees is decided by the route alone.
vi.mock("@optio/ticket-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@optio/ticket-providers")>()),
  getTicketProvider: () => ({
    fetchActionableTickets: async () => [
      {
        source: "linear",
        externalId: "LIN-1",
        title: "Deployment ticket",
        body: "only the deployment's people see this",
        url: "https://linear.app/acme/issue/LIN-1",
        labels: ["optio"],
        metadata: {},
      },
    ],
  }),
}));

const TOKEN = "glpat-NEVER-RETURNED";
let app: FastifyInstance;
const savedAuth = process.env.OPTIO_AUTH_DISABLED;

async function user(opts: {
  ws: string;
  role: "admin" | "member" | "viewer";
  deploymentAdmin?: boolean;
}) {
  const [u] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: `it-${randomBytes(5).toString("hex")}`,
      email: `${randomBytes(4).toString("hex")}@tickets.it`,
      emailVerified: true,
      displayName: "it",
      defaultWorkspaceId: opts.ws,
      deploymentAdmin: !!opts.deploymentAdmin,
    })
    .returning();
  await db.insert(workspaceMembers).values({ workspaceId: opts.ws, userId: u.id, role: opts.role });
  return { authorization: `Bearer ${(await createApiKey(u.id, "it")).token}` };
}

let founding: string;
let foreign: string;
let deploymentAdmin: { authorization: string };

beforeAll(async () => {
  process.env.OPTIO_AUTH_DISABLED = "false";
  founding = (await foundingWorkspaceId()) ?? (await insertWorkspace()).id;
  foreign = (await insertWorkspace()).id;
  // Someone holds the role, so a founding-workspace admin isn't standing in.
  deploymentAdmin = await user({ ws: founding, role: "admin", deploymentAdmin: true });
  app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(authPlugin);
  await app.register(ticketRoutes);
  await app.register(issueRoutes);
  await app.ready();
});

afterAll(async () => {
  process.env.OPTIO_AUTH_DISABLED = savedAuth;
  await app?.close();
});

describe("ticket provider list", () => {
  it("is a deployment admin's, and never carries a credential", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/tickets/providers",
      headers: deploymentAdmin,
      payload: {
        source: "gitlab",
        config: { host: "gitlab.com", token: TOKEN, projectPath: "acme/app" },
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(TOKEN);
    const provider = created.json().provider;
    expect(provider.hasToken).toBe(true);
    expect(provider.config).toEqual({ host: "gitlab.com", projectPath: "acme/app" });

    // Stored encrypted with the provider, not in its row.
    const [row] = await db
      .select()
      .from(ticketProviders)
      .where(eq(ticketProviders.id, provider.id));
    expect(JSON.stringify(row.config)).not.toContain(TOKEN);
    expect(
      JSON.parse(await retrieveSecret(`ticket-provider:${provider.id}`, "ticket-provider")),
    ).toEqual({ token: TOKEN });

    const listed = await app.inject({
      method: "GET",
      url: "/api/tickets/providers",
      headers: deploymentAdmin,
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(TOKEN);
    expect(listed.json().providers).toContainEqual(
      expect.objectContaining({ id: provider.id, hasToken: true }),
    );

    const reEnabled = await app.inject({
      method: "PATCH",
      url: `/api/tickets/providers/${provider.id}/re-enable`,
      headers: deploymentAdmin,
    });
    expect(reEnabled.statusCode).toBe(200);
    expect(reEnabled.body).not.toContain(TOKEN);
  });

  it("refuses everyone else, a founding-workspace member or another workspace's admin", async () => {
    const callers = [
      await user({ ws: foreign, role: "viewer" }),
      await user({ ws: foreign, role: "admin" }),
      await user({ ws: founding, role: "member" }),
    ];
    for (const headers of callers) {
      const res = await app.inject({ method: "GET", url: "/api/tickets/providers", headers });
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain(TOKEN);
    }
  });

  it("moves an older GitLab row's plaintext token into the secret store, once", async () => {
    const [row] = await db
      .insert(ticketProviders)
      .values({
        source: "gitlab",
        config: { host: "gitlab.com", token: "glpat-OLD-PLAINTEXT", groupPath: "acme" },
      })
      .returning();
    // A Linear row with its key already sealed is left as it is.
    const [linear] = await db
      .insert(ticketProviders)
      .values({ source: "linear", config: { teamId: "T" } })
      .returning();
    await storeSecret(
      `ticket-provider:${linear.id}`,
      JSON.stringify({ apiKey: "lin" }),
      "ticket-provider",
    );

    expect(await sealPlaintextTicketProviderCredentials()).toBe(1);
    const [after] = await db.select().from(ticketProviders).where(eq(ticketProviders.id, row.id));
    expect(after.config).toEqual({ host: "gitlab.com", groupPath: "acme" });
    expect(
      JSON.parse(await retrieveSecret(`ticket-provider:${row.id}`, "ticket-provider")),
    ).toEqual({ token: "glpat-OLD-PLAINTEXT" });
    expect(await sealPlaintextTicketProviderCredentials()).toBe(0);
  });
});

describe("a ticket provider's workspace", () => {
  const linear = (extra: Record<string, unknown> = {}) => ({
    source: "linear",
    config: { apiKey: "lin_api_it", teamId: "T" },
    ...extra,
  });
  const UNKNOWN = "00000000-0000-4000-8000-000000000000";

  it("is the one its deployment admin is in, unless they name another", async () => {
    // Not the founding workspace: where the person adding it will look.
    const elsewhere = await user({ ws: foreign, role: "admin", deploymentAdmin: true });
    const byDefault = await app.inject({
      method: "POST",
      url: "/api/tickets/providers",
      headers: elsewhere,
      payload: linear(),
    });
    expect(byDefault.statusCode).toBe(201);
    expect(byDefault.json().provider).toMatchObject({
      workspaceId: foreign,
      deploymentWide: false,
      routing: "workspace",
      needsWorkspace: false,
    });

    const named = await app.inject({
      method: "POST",
      url: "/api/tickets/providers",
      headers: elsewhere,
      payload: linear({ workspaceId: founding }),
    });
    expect(named.statusCode).toBe(201);
    expect(named.json().provider.workspaceId).toBe(founding);

    const listed = await app.inject({
      method: "GET",
      url: "/api/tickets/providers",
      headers: deploymentAdmin,
    });
    expect(listed.json().providers).toContainEqual(
      expect.objectContaining({
        id: byDefault.json().provider.id,
        workspaceId: foreign,
        workspaceName: "it workspace",
        routing: "workspace",
      }),
    );

    const before = (await db.select().from(ticketProviders)).length;
    const unknown = await app.inject({
      method: "POST",
      url: "/api/tickets/providers",
      headers: deploymentAdmin,
      payload: linear({ workspaceId: UNKNOWN }),
    });
    expect(unknown.statusCode).toBe(400);
    expect((await db.select().from(ticketProviders)).length).toBe(before);
  });

  it("with sign-in off there is none to take: the provider is deployment-wide and syncs", async () => {
    process.env.OPTIO_AUTH_DISABLED = "true";
    try {
      const created = await app.inject({
        method: "POST",
        url: "/api/tickets/providers",
        payload: linear(),
      });
      expect(created.statusCode).toBe(201);
      // Never a row that would sync nothing: it follows the repo, as before.
      expect(created.json().provider).toMatchObject({
        workspaceId: null,
        deploymentWide: true,
        routing: "deployment",
        needsWorkspace: false,
      });
      const refused = await app.inject({
        method: "POST",
        url: "/api/tickets/providers",
        payload: linear({ workspaceId: UNKNOWN }),
      });
      expect(refused.statusCode).toBe(400);
    } finally {
      process.env.OPTIO_AUTH_DISABLED = "false";
    }
  });

  it("is given, and changed, by a deployment admin and by nobody else", async () => {
    // A provider from before the upgrade: deployment-wide, no workspace.
    const [row] = await db
      .insert(ticketProviders)
      .values({ source: "linear", config: { teamId: "T" }, deploymentWide: true })
      .returning();
    const move = (headers: { authorization: string }, workspaceId: string) =>
      app.inject({
        method: "PATCH",
        url: `/api/tickets/providers/${row.id}`,
        headers,
        payload: { workspaceId },
      });
    const stored = async () => {
      const [r] = await db.select().from(ticketProviders).where(eq(ticketProviders.id, row.id));
      return { workspaceId: r.workspaceId, deploymentWide: r.deploymentWide };
    };
    const listed = async () =>
      (await app.inject({ method: "GET", url: "/api/tickets/providers", headers: deploymentAdmin }))
        .json()
        .providers.find((p: { id: string }) => p.id === row.id);

    // Settings is told it still needs a workspace.
    expect(await listed()).toMatchObject({ routing: "deployment", needsWorkspace: true });

    // Another workspace's admin can't point the provider at their workspace,
    // nor create one of their own; neither can a founding-workspace member.
    const foreignAdmin = await user({ ws: foreign, role: "admin" });
    expect((await move(foreignAdmin, foreign)).statusCode).toBe(403);
    expect((await move(await user({ ws: founding, role: "member" }), foreign)).statusCode).toBe(
      403,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/tickets/providers",
          headers: foreignAdmin,
          payload: linear({ workspaceId: foreign }),
        })
      ).statusCode,
    ).toBe(403);
    expect((await move(deploymentAdmin, UNKNOWN)).statusCode).toBe(400);
    expect(await stored()).toEqual({ workspaceId: null, deploymentWide: true });

    const moved = await move(deploymentAdmin, foreign);
    expect(moved.statusCode).toBe(200);
    expect(moved.json().provider).toMatchObject({
      id: row.id,
      workspaceId: foreign,
      routing: "workspace",
      needsWorkspace: false,
    });
    expect(await stored()).toEqual({ workspaceId: foreign, deploymentWide: false });

    expect((await move(deploymentAdmin, founding)).statusCode).toBe(200);
    expect(await stored()).toEqual({ workspaceId: founding, deploymentWide: false });
  });

  it("deleted, leaves a provider that asks for one and is not deployment-wide", async () => {
    const doomed = await insertWorkspace();
    const [row] = await db
      .insert(ticketProviders)
      .values({ source: "linear", config: { teamId: "T" }, workspaceId: doomed.id })
      .returning();
    await db.delete(workspaces).where(eq(workspaces.id, doomed.id));
    const res = await app.inject({
      method: "GET",
      url: "/api/tickets/providers",
      headers: deploymentAdmin,
    });
    expect(res.json().providers.find((p: { id: string }) => p.id === row.id)).toMatchObject({
      workspaceId: null,
      deploymentWide: false,
      routing: "none",
      needsWorkspace: true,
    });
  });
});

describe("the Issues page and ticket providers", () => {
  const titles = async (headers: { authorization: string }) => {
    const res = await app.inject({ method: "GET", url: "/api/issues", headers });
    expect(res.statusCode).toBe(200);
    return (res.json().issues as Array<{ title: string }>).map((i) => i.title);
  };

  it("shows a provider's tickets in its own workspace only", async () => {
    // Earlier tests left enabled Linear providers behind: start from one.
    await db.delete(ticketProviders);
    const [provider] = await db
      .insert(ticketProviders)
      .values({ source: "linear", config: { teamId: "T" }, workspaceId: foreign })
      .returning();

    expect(await titles(await user({ ws: foreign, role: "viewer" }))).toContain(
      "Deployment ticket",
    );
    expect(await titles(await user({ ws: founding, role: "admin" }))).not.toContain(
      "Deployment ticket",
    );
    // A deployment admin sees them in the provider's workspace, not from another.
    expect(
      await titles(await user({ ws: founding, role: "member", deploymentAdmin: true })),
    ).not.toContain("Deployment ticket");

    // Its workspace gone, nobody sees them.
    await db
      .update(ticketProviders)
      .set({ workspaceId: null })
      .where(eq(ticketProviders.id, provider.id));
    expect(await titles(await user({ ws: foreign, role: "admin" }))).not.toContain(
      "Deployment ticket",
    );
    expect(await titles(deploymentAdmin)).not.toContain("Deployment ticket");
  });

  it("shows a deployment-wide provider's as before: the founding workspace and deployment admins", async () => {
    await db.delete(ticketProviders);
    await db
      .insert(ticketProviders)
      .values({ source: "linear", config: { teamId: "T" }, deploymentWide: true });
    expect(await titles(await user({ ws: founding, role: "viewer" }))).toContain(
      "Deployment ticket",
    );
    expect(await titles(await user({ ws: foreign, role: "admin" }))).not.toContain(
      "Deployment ticket",
    );
    expect(
      await titles(await user({ ws: foreign, role: "member", deploymentAdmin: true })),
    ).toContain("Deployment ticket");
  });
});
