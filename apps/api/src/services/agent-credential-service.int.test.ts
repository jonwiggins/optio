/**
 * Agent credentials against a real database: what the Who section lists for
 * whom, which one is the default, who may store one, and what a run may use.
 */
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { secretCredentialId, CODEX_AUTH_MODE_ERROR } from "@optio/shared";
import { db } from "../db/client.js";
import { users, secrets } from "../db/schema.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import {
  AgentCredentialError,
  createAgentCredential,
  listAgentCredentials,
  resolveCredentialForWork,
} from "./agent-credential-service.js";
import { createModelProvider } from "./model-provider-service.js";
import type { Actor } from "./ownership.js";
import { buildSecretAAD, encrypt, listSecrets, storeSecret } from "./secret-service.js";
import { pooledAgentEnv } from "./pooled-agent-env.js";
import { workResourcesError } from "./work-ownership.js";
import { getClaudeAuthToken } from "./auth-service.js";

vi.mock("./auth-service.js", () => ({
  getClaudeAuthToken: vi.fn().mockReturnValue({ available: true, token: "synthetic-max" }),
}));

async function insertUser(name: string) {
  const [row] = await db
    .insert(users)
    .values({
      provider: "google",
      externalId: randomBytes(6).toString("hex"),
      email: `${name}-${randomBytes(3).toString("hex")}@acme.dev`,
      displayName: name,
    })
    .returning();
  return row;
}

describe("agent credentials", () => {
  let ws: string;
  let admin: Actor;
  let alice: Actor;
  let bob: Actor;

  beforeEach(async () => {
    ws = (await insertWorkspace()).id;
    admin = { workspaceId: ws, userId: (await insertUser("Admin")).id, isAdmin: true };
    alice = { workspaceId: ws, userId: (await insertUser("Alice")).id, isAdmin: false };
    bob = { workspaceId: ws, userId: (await insertUser("Bob")).id, isAdmin: false };
  });

  it("lists the organization's and the viewer's own sign-ins in catalog order, default marked", async () => {
    await storeSecret("CLAUDE_AUTH_MODE", "oauth-token", "global");
    await storeSecret("ANTHROPIC_API_KEY", "org-key", "global");
    await storeSecret("CLAUDE_CODE_OAUTH_TOKEN", "org-token", "global");
    await storeSecret("ANTHROPIC_API_KEY", "alice-key", "user", undefined, alice.userId);
    await storeSecret("GITHUB_TOKEN", "not-a-credential", "global");

    const forOrgWork = await listAgentCredentials(alice, "claude-code", "workspace");
    expect(forOrgWork.credentials.map((c) => [c.secretName, c.owner, c.default])).toEqual([
      ["CLAUDE_CODE_OAUTH_TOKEN", "workspace", true],
      ["ANTHROPIC_API_KEY", "workspace", false],
      ["ANTHROPIC_API_KEY", "me", false],
    ]);
    expect(forOrgWork.addable.map((a) => a.secretName)).toEqual([
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
    ]);
    expect(JSON.stringify(forOrgWork)).not.toContain("org-key");

    // Bob sees the organization's only.
    expect((await listAgentCredentials(bob, "claude-code", "me")).credentials).toHaveLength(2);

    // Alice's own mode makes her own key the default for her private work.
    await storeSecret("CLAUDE_AUTH_MODE", "api-key", "user", undefined, alice.userId);
    const forHerWork = await listAgentCredentials(alice, "claude-code", "me");
    expect(forHerWork.credentials.find((c) => c.default)).toMatchObject({
      secretName: "ANTHROPIC_API_KEY",
      owner: "me",
    });
  });

  it("lists a model provider that serves the agent as a provider credential", async () => {
    const provider = await createModelProvider(
      {
        name: "Org Bedrock",
        owner: "workspace",
        kind: "bedrock",
        agents: ["claude-code"],
        region: "us-east-1",
        podCredential: "ambient",
      },
      admin,
    );
    const listed = await listAgentCredentials(alice, "claude-code", "workspace");
    expect(listed.credentials.find((c) => c.kind === "provider")).toMatchObject({
      id: `provider:${provider.id}`,
      providerId: provider.id,
      method: "bedrock",
      label: "Amazon Bedrock · Org Bedrock",
      owner: "workspace",
    });
    expect((await listAgentCredentials(alice, "codex", "workspace")).credentials).toEqual([]);
  });

  it("members store their own, only deployment admins the shared credentials, and only known names", async () => {
    const mine = await createAgentCredential(alice, {
      agentType: "codex",
      secretName: "OPENAI_API_KEY",
      value: "sk-alice",
      owner: "me",
      verify: false,
    });
    expect(mine).toMatchObject({ kind: "secret", secretName: "OPENAI_API_KEY", owner: "me" });

    await expect(
      createAgentCredential(alice, {
        agentType: "codex",
        secretName: "OPENAI_API_KEY",
        value: "sk-org",
        owner: "workspace",
        verify: false,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      createAgentCredential(admin, {
        agentType: "codex",
        secretName: "OPENAI_API_KEY",
        value: "workspace-admin-key",
        owner: "workspace",
        verify: false,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await db.update(users).set({ deploymentAdmin: true }).where(eq(users.id, admin.userId!));
    const org = await createAgentCredential(admin, {
      agentType: "codex",
      secretName: "OPENAI_API_KEY",
      value: "sk-org",
      owner: "workspace",
      verify: false,
    });
    expect(org.owner).toBe("workspace");
    expect(org.id).not.toBe(mine.id);

    await expect(
      createAgentCredential(admin, {
        agentType: "codex",
        secretName: "GITHUB_TOKEN",
        value: "x",
        owner: "workspace",
      }),
    ).rejects.toThrow(/isn't a credential codex takes/);
    await expect(
      createAgentCredential(admin, {
        agentType: "codex",
        secretName: "CODEX_APP_SERVER_URL",
        value: "not a url",
        owner: "workspace",
      }),
    ).rejects.toThrow(/app-server.*OPENAI_API_KEY/);

    // Storing again replaces the value but keeps the row (and the id a work holds).
    const again = await createAgentCredential(alice, {
      agentType: "codex",
      secretName: "OPENAI_API_KEY",
      value: "sk-alice-2",
      owner: "me",
      verify: false,
    });
    expect(again.id).toBe(mine.id);
  });

  it.each([false, true])(
    "Codex runs without implicit Claude credentials (explicit key: %s)",
    async (explicit) => {
      await storeSecret("OPENAI_API_KEY", "synthetic-openai");
      await storeSecret("CODEX_AUTH_MODE", "api-key");
      const [key] = (await listAgentCredentials(alice, "codex", "workspace")).credentials;
      const agentOptions = explicit ? { credential: key.id } : null;
      async function check() {
        const env = await pooledAgentEnv({ agentRuntime: "codex", agentOptions }, "test", ws, null);
        expect(env.OPENAI_API_KEY).toBe("synthetic-openai");
        expect(
          Object.keys(env).filter((k) => /^(ANTHROPIC_|CLAUDE_|OPTIO_AUTH_MODE)/.test(k)),
        ).toEqual([]);
        expect(getClaudeAuthToken).not.toHaveBeenCalled();
      }
      await check();
      // Older setup versions wrote this even when only an OpenAI key was entered.
      await storeSecret("CLAUDE_AUTH_MODE", "oauth-token");
      await check();
      await storeSecret("CLAUDE_CODE_OAUTH_TOKEN", "synthetic-token");
      await check();
      await storeSecret("CLAUDE_AUTH_MODE", "api-key");
      await storeSecret("ANTHROPIC_API_KEY", "synthetic-anthropic");
      await check();
      await storeSecret("CLAUDE_AUTH_MODE", "max-subscription");
      await check();
      await storeSecret("CLAUDE_AUTH_MODE", "vertex-ai");
      await storeSecret("CLAUDE_VERTEX_PROJECT_ID", "synthetic-project");
      await check();
    },
  );

  it("continues to supply a private Claude mode and token to Claude Code", async () => {
    await storeSecret("CLAUDE_AUTH_MODE", "api-key");
    await storeSecret("CLAUDE_AUTH_MODE", "oauth-token", "user", undefined, alice.userId);
    await storeSecret(
      "CLAUDE_CODE_OAUTH_TOKEN",
      "synthetic-private",
      "user",
      undefined,
      alice.userId,
    );
    await expect(
      pooledAgentEnv({ agentRuntime: "claude-code", agentOptions: null }, "test", ws, alice.userId),
    ).resolves.toMatchObject({
      OPTIO_AUTH_MODE: "oauth-token",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-private",
    });
  });

  it("refuses old Codex defaults and saved picks without hiding explicit alternatives", async () => {
    const endpoint = "ws://private.invalid/never-echo";
    await storeSecret("CODEX_AUTH_MODE", "app-server", "global");
    await storeSecret("CODEX_APP_SERVER_URL", endpoint, "global");
    await storeSecret("OPENAI_API_KEY", "explicit-key", "global");
    const listed = await listAgentCredentials(alice, "codex", "workspace");
    expect(listed.credentials.map((c) => [c.secretName, c.default])).toEqual([
      ["OPENAI_API_KEY", false],
    ]);
    expect(listed.addable.map((c) => c.secretName)).toEqual(["OPENAI_API_KEY"]);
    expect(JSON.stringify(listed)).not.toContain(endpoint);
    const old = (await listSecrets("global")).find((s) => s.name === "CODEX_APP_SERVER_URL")!;
    const use = { agentType: "codex", workspaceId: ws, runsOn: "pod" as const, ownerUserId: null };
    for (const agentOptions of [null, { credential: secretCredentialId(old.id) }]) {
      const error = await workResourcesError({ ...use, agentOptions, podSecrets: null }, null, ws);
      expect(error).toMatch(/app-server.*OPENAI_API_KEY/);
      expect(error).not.toContain(endpoint);
      await expect(
        pooledAgentEnv({ agentRuntime: "codex", agentOptions }, "test", ws, null),
      ).rejects.toThrow(/app-server.*OPENAI_API_KEY/);
    }
    await expect(
      resolveCredentialForWork({ ...use, runsOn: "local", agentOptions: null }),
    ).resolves.toBeNull();
    await expect(
      resolveCredentialForWork({ ...use, agentOptions: { modelProvider: ws } }),
    ).resolves.toBeNull();
    const env = await pooledAgentEnv(
      { agentRuntime: "codex", agentOptions: { credential: listed.credentials[0].id } },
      "test",
      ws,
      null,
    );
    expect(env.OPENAI_API_KEY).toBe("explicit-key");
    expect(JSON.stringify(env)).not.toContain(endpoint);
    await storeSecret("CODEX_AUTH_MODE", "api-key", "global");
    await expect(resolveCredentialForWork({ ...use, agentOptions: null })).resolves.toBeNull();
  });

  it.each(["user", "workspace", "global"])(
    "refuses unreadable and unrecognized %s Codex modes before validation or launch can fall through to a billable key",
    async (scope) => {
      const ownerUserId = alice.userId;
      const use = {
        agentType: "codex",
        workspaceId: ws,
        ownerUserId,
        runsOn: "pod" as const,
        agentOptions: null,
      };
      await storeSecret("OPENAI_API_KEY", "synthetic-key", "global");
      const run = (agentOptions: Record<string, string> | null = null) =>
        pooledAgentEnv({ agentRuntime: "codex", agentOptions }, "test", ws, ownerUserId);
      // No mode at any scope still means API key.
      await expect(run()).resolves.toMatchObject({ OPENAI_API_KEY: "synthetic-key" });
      if (scope !== "global") await storeSecret("CODEX_AUTH_MODE", "api-key", "global");
      const workspaceId = scope === "workspace" ? ws : null;
      const storedScope = scope === "user" ? "user" : "global";
      // Include legacy global rows associated with this workspace (#509).
      const name = "CODEX_AUTH_MODE";
      const blob = encrypt("never-echo-this", buildSecretAAD(name, storedScope, workspaceId));
      const [row] = await db
        .insert(secrets)
        .values({
          name,
          scope: storedScope,
          workspaceId,
          userId: scope === "user" ? ownerUserId : null,
          alg: blob.alg,
          iv: blob.iv,
          authTag: blob.authTag,
          encryptedValue: blob.ciphertext,
        })
        .returning();
      for (const unreadable of [false, true]) {
        if (unreadable)
          await db
            .update(secrets)
            .set({ authTag: Buffer.alloc(16) })
            .where(eq(secrets.id, row.id));
        await expect(
          workResourcesError({ ...use, podSecrets: null }, ownerUserId, ws),
        ).resolves.toEqual(CODEX_AUTH_MODE_ERROR);
        await expect(run()).rejects.toThrow(CODEX_AUTH_MODE_ERROR);
        const listed = await listAgentCredentials(alice, "codex", "me");
        expect(listed.credentials[0]).toMatchObject({
          secretName: "OPENAI_API_KEY",
          default: false,
        });
        await expect(run({ credential: listed.credentials[0].id })).resolves.toMatchObject({
          OPENAI_API_KEY: "synthetic-key",
        });
        await expect(
          resolveCredentialForWork({ ...use, agentOptions: { modelProvider: ws } }),
        ).resolves.toBeNull();
        await expect(resolveCredentialForWork({ ...use, runsOn: "local" })).resolves.toBeNull();
      }
      if (scope === "user")
        await expect(
          resolveCredentialForWork({ ...use, ownerUserId: bob.userId }),
        ).resolves.toBeNull();
      if (scope === "workspace")
        await expect(
          resolveCredentialForWork({ ...use, workspaceId: (await insertWorkspace()).id }),
        ).resolves.toBeNull();
      if (scope !== "user") {
        await storeSecret(name, "api-key", "user", undefined, ownerUserId);
        await expect(run()).resolves.toMatchObject({ OPENAI_API_KEY: "synthetic-key" });
      }
    },
  );

  it("a run gets the picked value when the work's owner may use it, and nothing else", async () => {
    const mine = await createAgentCredential(alice, {
      agentType: "claude-code",
      secretName: "ANTHROPIC_API_KEY",
      value: "sk-alice",
      owner: "me",
      verify: false,
    });
    const pick = { credential: mine.id };
    const use = { agentType: "claude-code", workspaceId: ws, runsOn: "pod" as const };

    const picked = await resolveCredentialForWork({
      ...use,
      agentOptions: pick,
      ownerUserId: alice.userId,
    });
    expect(picked).toMatchObject({ secretName: "ANTHROPIC_API_KEY", value: "sk-alice" });

    await expect(
      resolveCredentialForWork({ ...use, agentOptions: pick, ownerUserId: null }),
    ).rejects.toThrow(AgentCredentialError);
    await expect(
      resolveCredentialForWork({ ...use, agentOptions: pick, ownerUserId: bob.userId }),
    ).rejects.toThrow(/own credential/);
    await expect(
      resolveCredentialForWork({
        ...use,
        agentOptions: { credential: secretCredentialId("33333333-3333-4333-8333-333333333333") },
        ownerUserId: alice.userId,
      }),
    ).rejects.toThrow(/removed/);

    // The same rule on save, through the work-ownership check.
    expect(
      await workResourcesError(
        { agentType: "claude-code", agentOptions: pick, runsOn: "pod", podSecrets: null },
        null,
        ws,
      ),
    ).toMatch(/own credential/);
    expect(
      await workResourcesError(
        { agentType: "claude-code", agentOptions: pick, runsOn: "pod", podSecrets: null },
        alice.userId,
        ws,
      ),
    ).toBeNull();
    expect(
      await workResourcesError(
        { agentType: "claude-code", agentOptions: pick, runsOn: "local", podSecrets: null },
        alice.userId,
        ws,
      ),
    ).toMatch(/machine/);
  });
});
