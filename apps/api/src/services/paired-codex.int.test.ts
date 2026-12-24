import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/client.js";
import { runCredentials, secrets, sessionShares, users, workspaceMembers } from "../db/schema.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import { createSession, endSession, listSessionChatEvents } from "./interactive-session-service.js";
import { registerHost } from "./local-host-service.js";
import * as relay from "./local-relay.js";
import { redactorForRun, registerRunSecrets, runSecretValues } from "./log-redaction.js";
import { deliverCodexCredentials, pairedCodexLogin } from "./paired-codex.js";
import { pooledAgentEnv } from "./pooled-agent-env.js";
import {
  attributeRunCredentials,
  credentialFingerprint,
  withRunCredentials,
} from "./run-credentials.js";
import { storeSecret } from "./secret-service.js";
import { runHarnessSession } from "./session-harness-service.js";

const pod = vi.hoisted(() => ({ startRun: vi.fn(), attachRun: vi.fn() }));
vi.mock("./container-service.js", async (importOriginal) => {
  const { FakeContainerRuntime } = await import("@optio/container-runtime");
  const runtime = Object.assign(new FakeContainerRuntime(), pod);
  return {
    ...(await importOriginal<typeof import("./container-service.js")>()),
    getRuntime: () => runtime,
  };
});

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
  it.each(["true", "false"])(
    "signs in a repo session, masks and records the login (live terminal: %s)",
    async (live) => {
      // The fake runtime makes the pod, never a Job in the developer's cluster.
      vi.stubEnv("OPTIO_STATEFULSET_ENABLED", "false");
      vi.stubEnv("OPTIO_AGENT_TERMINAL", live);
      vi.stubEnv("OPTIO_LOG_REDACT_SECRETS", "true");
      vi.stubEnv("OPTIO_RECORD_RUN_CREDENTIALS", "true");
      const token = synthetic();
      await machine(desktop, token);
      const session = await createSession({
        agentRuntime: "codex",
        repoUrl: "https://github.com/it-org/paired",
      });
      pod.startRun.mockReset().mockResolvedValue({ pid: 123, output: "" });
      pod.attachRun.mockReset().mockImplementation(async () => {
        const output = new PassThrough();
        const text = "leaked " + token;
        const rows =
          live === "true"
            ? [{ type: "working" }, { type: "text", text }, { type: "done" }]
            : [{ type: "item.completed", item: { type: "agent_message", text } }];
        output.end(rows.map((r) => JSON.stringify(r) + "\n").join(""));
        return { output, exit: Promise.resolve({ kind: "exited", code: 0 }), close() {} };
      });
      try {
        await runHarnessSession(session.id, "check the project");
        const lines: string[] = pod.startRun.mock.calls[0][1].script.split("\n");
        expect(lines.some((line) => line.includes("terminal.mjs"))).toBe(live === "true");
        expect(lines.filter((line) => line.includes(token))).toEqual([
          expect.stringMatching(/^exec 8< /),
        ]);
        const saved = JSON.stringify(await listSessionChatEvents(session.id));
        expect(saved).toContain("leaked [redacted:CODEX_ACCESS_TOKEN]");
        expect(saved).not.toContain(token);
        const used = (await db.select().from(runCredentials)).filter((r) => r.runId === session.id);
        expect(used).toEqual([
          expect.objectContaining({
            runKind: "session",
            kind: "model-key",
            scope: "personal",
            fingerprint: credentialFingerprint(token),
          }),
        ]);
        expect(used[0].fingerprint).toBeTruthy();
        expect(JSON.stringify(used)).not.toContain(token);
      } finally {
        await endSession(session.id);
      }
    },
  );
  it("masks and records the login of a Job run", async () => {
    vi.stubEnv("OPTIO_LOG_REDACT_SECRETS", "true");
    vi.stubEnv("OPTIO_RECORD_RUN_CREDENTIALS", "true");
    const token = synthetic();
    await machine(desktop, token);
    const id = randomUUID();
    const env = await withRunCredentials(async () => {
      attributeRunCredentials({ kind: "job-run", id, workspaceId: null, userId: null });
      return pooledAgentEnv(agent, "test", null, null, "job");
    });
    await registerRunSecrets(id, runSecretValues(env));
    expect((await redactorForRun(id))?.redact(token)).toBe("[redacted:CODEX_ACCESS_TOKEN]");
    const used = (await db.select().from(runCredentials)).filter((r) => r.runId === id);
    expect(used.map((r) => r.fingerprint)).toEqual([credentialFingerprint(token)]);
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
