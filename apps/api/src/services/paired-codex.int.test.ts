import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import { secrets, sessionShares, users, workspaceMembers } from "../db/schema.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import { registerHost } from "./local-host-service.js";
import * as relay from "./local-relay.js";
import { deliverCodexCredentials, pairedCodexLogin } from "./paired-codex.js";
import { pooledAgentEnv } from "./pooled-agent-env.js";
import { storeSecret } from "./secret-service.js";

const desktop = { userId: null, workspaceId: null };
const agent = { agentRuntime: "codex", agentOptions: { copilotModel: "gpt-6.3-astra" } };
function synthetic(ttl = 3600) {
  const claims = {
    exp: Math.floor(Date.now() / 1000) + ttl,
    aud: ["https://api.openai.com/v1"],
    "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
  };
  return "e30." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".fake";
}
async function machine(
  owner: { userId: string | null; workspaceId: string | null },
  token = synthetic(),
  capable = true,
  verified = owner.workspaceId,
) {
  const host = await registerHost({
    ...owner,
    hostname: randomUUID(),
    dirs: [],
    platform: "linux",
    daemonVersion: "test",
  });
  const send = vi.fn((data: string | Buffer) => {
    const msg = JSON.parse(String(data));
    expect(msg).toMatchObject({ type: "credentials", agent: "codex" });
    const reply = {
      type: "credentials-result" as const,
      agent: "codex" as const,
      requestId: msg.requestId,
      token,
    };
    expect(deliverCodexCredentials(randomUUID(), reply)).toBe(false);
    expect(deliverCodexCredentials(host.id, { ...reply, agent: undefined })).toBe(false);
    deliverCodexCredentials(host.id, reply);
  });
  relay.registerDaemon(
    host.id,
    host.userId,
    { readyState: 1, send, close() {} },
    { codexCredentials: capable },
    verified,
  );
  return send;
}
beforeEach(() => {
  vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
});
afterEach(() => {
  relay.resetRelayForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("paired personal Codex login", () => {
  it("supports an explicitly granted desktop without persisting the token or forwarding plaintext", async () => {
    const token = synthetic();
    const send = await machine(desktop, token);
    const spy = vi.spyOn(relay, "runOnOwner");
    const env = await pooledAgentEnv(agent, "test", null, null, "job");
    expect(env.OPTIO_CODEX_MODEL).toBe("gpt-6.3-astra");
    expect(JSON.parse(env.OPTIO_PAIRED_CODEX)).toMatchObject({
      accessToken: token,
      chatgptAccountId: "test-account",
    });
    expect(JSON.stringify(await spy.mock.results[0].value)).not.toContain(token);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await db.select().from(secrets)).some((s) => s.name.startsWith("CODEX"))).toBe(false);
  });
  it("permits only the signed-in owner in the paired workspace", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
    const ws = await insertWorkspace();
    const [user] = await db
      .insert(users)
      .values({
        provider: "github",
        externalId: randomUUID(),
        email: "test@example.test",
        displayName: "owner",
        defaultWorkspaceId: ws.id,
      })
      .returning();
    await db
      .insert(workspaceMembers)
      .values({ workspaceId: ws.id, userId: user.id, role: "member" });
    const owner = { userId: user.id, workspaceId: ws.id };
    const send = await machine(owner);
    const sessionId = randomUUID();
    const env = await pooledAgentEnv(agent, "test", ws.id, user.id, { sessionId });
    expect(env.OPTIO_PAIRED_CODEX).toBeTruthy();
    await db.insert(sessionShares).values({
      kind: "pod",
      targetId: sessionId,
      ownerUserId: user.id,
      workspaceId: ws.id,
      tokenHash: randomUUID(),
      expiresAt: new Date(0),
      revokedAt: new Date(),
    });
    await expect(pairedCodexLogin(owner, { sessionId })).rejects.toThrow(/unshared session/);
    expect(await pairedCodexLogin({ ...owner, userId: null }, "job")).toBeNull();
    expect(await pairedCodexLogin({ ...owner, userId: randomUUID() }, "job")).toBeNull();
    expect(await pairedCodexLogin({ ...owner, workspaceId: randomUUID() }, "job")).toBeNull();
    expect(await pairedCodexLogin(desktop, "job")).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("never gives another workspace's verified socket a request", async () => {
    const send = await machine(desktop, synthetic(), true, randomUUID());
    await expect(pairedCodexLogin(desktop, "job")).rejects.toThrow(/unavailable/);
    expect(send).not.toHaveBeenCalled();
  });
  it("rejects ambiguous hosts, missing grants and expired credentials", async () => {
    const denied = await machine(desktop, synthetic(), false);
    expect(await pairedCodexLogin(desktop, "job")).toBeNull();
    const expired = await machine(desktop, synthetic(-1));
    await expect(pairedCodexLogin(desktop, "job")).rejects.toThrow(/unavailable/);
    await machine(desktop);
    await expect(pairedCodexLogin(desktop, "job")).rejects.toThrow(/Multiple machines/);
    expect(denied).not.toHaveBeenCalled();
    expect(expired).toHaveBeenCalledTimes(1);
  });
  it("never supplies the token to other callers or replaces an API key", async () => {
    const send = await machine(desktop);
    await expect(pooledAgentEnv(agent, "test", null, null)).rejects.toThrow(/OPENAI_API_KEY/);
    await storeSecret("OPENAI_API_KEY", "test-key", "global", null, null);
    const env = await pooledAgentEnv(agent, "test", null, null, "job");
    expect(env.OPENAI_API_KEY).toBe("test-key");
    expect(env.OPTIO_PAIRED_CODEX).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});
