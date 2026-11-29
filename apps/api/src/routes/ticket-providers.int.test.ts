/**
 * A ticket provider belongs to one workspace, chosen by a deployment admin.
 * Real Postgres, the real auth plugin and PATs: the provider list takes a
 * deployment admin and never returns credentials (GitLab tokens included),
 * only a deployment admin sets or changes a provider's workspace (default
 * the founding one), an older GitLab row's plaintext token is moved into the
 * secret store at boot, and the Issues page shows a provider's tickets in
 * its own workspace only.
 */
import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { ticketProviders, users, workspaceMembers } from "../db/schema.js";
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

  it("is the founding workspace unless the deployment admin names another", async () => {
    const byDefault = await app.inject({
      method: "POST",
      url: "/api/tickets/providers",
      headers: deploymentAdmin,
      payload: linear(),
    });
    expect(byDefault.statusCode).toBe(201);
    expect(byDefault.json().provider.workspaceId).toBe(founding);

    const named = await app.inject({
      method: "POST",
      url: "/api/tickets/providers",
      headers: deploymentAdmin,
      payload: linear({ workspaceId: foreign }),
    });
    expect(named.statusCode).toBe(201);
    expect(named.json().provider.workspaceId).toBe(foreign);

    const listed = await app.inject({
      method: "GET",
      url: "/api/tickets/providers",
      headers: deploymentAdmin,
    });
    expect(listed.json().providers).toContainEqual(
      expect.objectContaining({
        id: named.json().provider.id,
        workspaceId: foreign,
        workspaceName: "it workspace",
      }),
    );

    const unknown = await app.inject({
      method: "POST",
      url: "/api/tickets/providers",
      headers: deploymentAdmin,
      payload: linear({ workspaceId: "00000000-0000-4000-8000-000000000000" }),
    });
    expect(unknown.statusCode).toBe(400);
  });

  it("is moved by a deployment admin, and by nobody else", async () => {
    const [row] = await db
      .insert(ticketProviders)
      .values({ source: "linear", config: { teamId: "T" }, workspaceId: founding })
      .returning();
    const move = (headers: { authorization: string }, workspaceId: string) =>
      app.inject({
        method: "PATCH",
        url: `/api/tickets/providers/${row.id}`,
        headers,
        payload: { workspaceId },
      });
    const workspaceOf = async () =>
      (await db.select().from(ticketProviders).where(eq(ticketProviders.id, row.id)))[0]
        .workspaceId;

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
    expect(await workspaceOf()).toBe(founding);

    expect((await move(deploymentAdmin, "00000000-0000-4000-8000-000000000000")).statusCode).toBe(
      400,
    );
    expect(await workspaceOf()).toBe(founding);

    const moved = await move(deploymentAdmin, foreign);
    expect(moved.statusCode).toBe(200);
    expect(moved.json().provider).toMatchObject({ id: row.id, workspaceId: foreign });
    expect(await workspaceOf()).toBe(foreign);
  });
});

describe("the Issues page and ticket providers", () => {
  it("shows a provider's tickets in its own workspace only", async () => {
    const titles = async (headers: { authorization: string }) => {
      const res = await app.inject({ method: "GET", url: "/api/issues", headers });
      expect(res.statusCode).toBe(200);
      return (res.json().issues as Array<{ title: string }>).map((i) => i.title);
    };
    // Earlier tests left enabled Linear providers behind: start from one.
    await db.delete(ticketProviders);
    const [provider] = await db
      .insert(ticketProviders)
      .values({ source: "linear", config: { teamId: "T" }, workspaceId: founding })
      .returning();

    expect(await titles(await user({ ws: founding, role: "viewer" }))).toContain(
      "Deployment ticket",
    );
    expect(await titles(await user({ ws: foreign, role: "admin" }))).not.toContain(
      "Deployment ticket",
    );
    // A deployment admin sees them in the provider's workspace, not from another.
    expect(
      await titles(await user({ ws: foreign, role: "member", deploymentAdmin: true })),
    ).not.toContain("Deployment ticket");

    // Moved, the tickets move with it.
    await db
      .update(ticketProviders)
      .set({ workspaceId: foreign })
      .where(eq(ticketProviders.id, provider.id));
    expect(await titles(await user({ ws: foreign, role: "viewer" }))).toContain(
      "Deployment ticket",
    );
    expect(await titles(await user({ ws: founding, role: "admin" }))).not.toContain(
      "Deployment ticket",
    );
  });
});
