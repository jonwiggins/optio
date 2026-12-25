import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { freshCodexCredentials, hasCodexCredentials } from "../local/codex-credentials.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  spawn,
}));

const now = Math.floor(Date.now() / 1000);
function access(exp: number, account = "synthetic") {
  const claims = {
    aud: ["https://api.openai.com/v1"],
    "https://api.openai.com/auth": { chatgpt_account_id: account },
    exp,
  };
  return "e30." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".test";
}

function appServer(...answers: unknown[]) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  spawn.mockReturnValueOnce(child);
  const calls: unknown[] = [];
  child.stdin.on("data", (chunk) => {
    const { id, params, method } = JSON.parse(chunk.toString());
    if (method === "initialized") return;
    const response = method === "initialize" ? {} : answers.shift();
    if (method === "getAuthStatus") calls.push(params);
    if (response === undefined) return;
    queueMicrotask(() => {
      child.stdout.write('{"method":"notification"}\n');
      const line = JSON.stringify({ id, result: response }) + "\n";
      child.stdout.write(line.slice(0, 5));
      child.stdout.write(line.slice(5));
    });
  });
  return { child, calls };
}

afterEach(() => vi.clearAllMocks());

describe("Local Codex access", () => {
  it("probes a ChatGPT login without requesting tokens or renewal", async () => {
    const { calls } = appServer({ authMethod: "chatgpt" });
    expect(await hasCodexCredentials()).toBe(true);
    expect(calls).toEqual([{ includeToken: false, refreshToken: false }]);
  });

  it("keeps a current login and releases only its access token and expiry", async () => {
    const authToken = access(now + 7200);
    const { calls, child } = appServer({
      authMethod: "chatgpt",
      authToken,
      refreshToken: "unused",
    });
    expect(await freshCodexCredentials()).toEqual({
      accessToken: authToken,
      expiresAt: new Date((now + 7200) * 1000).toISOString(),
    });
    expect(calls).toEqual([{ includeToken: true, refreshToken: false }]);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("shares a single renewal for simultaneous deployments without caching the credential", async () => {
    const authToken = access(now + 7200);
    const { calls } = appServer(
      { authMethod: "chatgpt", authToken: access(now + 30) },
      { authMethod: "chatgpt", authToken },
    );
    const [one, two] = await Promise.all([freshCodexCredentials(), freshCodexCredentials()]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(one?.accessToken).toBe(authToken);
    expect(two).toEqual(one);
    expect(calls).toEqual([
      { includeToken: true, refreshToken: false },
      { includeToken: true, refreshToken: true },
    ]);
    appServer({ authMethod: null });
    expect(await freshCodexCredentials()).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("refuses a changed account and credentials still stale after one renewal", async () => {
    for (const authToken of [access(now + 7200, "other"), access(now - 10)]) {
      const { calls } = appServer(
        { authMethod: "chatgpt", authToken: access(now - 30) },
        { authMethod: "chatgpt", authToken },
      );
      expect(await freshCodexCredentials()).toBeNull();
      expect(calls).toHaveLength(2);
    }
  });

  it("never forwards another sign-in method or the raw error text", async () => {
    for (const answer of [
      { authMethod: "apikey", authToken: access(now + 7200) },
      { authMethod: "chatgpt", authToken: "not-an-access-token" },
      { error: "private details" },
    ]) {
      appServer(answer);
      expect(await freshCodexCredentials()).toBeNull();
    }
  });

  it("ends a silent probe", async () => {
    const { child } = appServer();
    expect(await freshCodexCredentials(10)).toBeNull();
    expect(child.kill).toHaveBeenCalledOnce();
  });
});
