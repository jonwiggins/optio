import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { codexTokenInfo } from "@optio/shared";
import { scrubSpawnEnv } from "./terminal-manager.js";

interface Access {
  accessToken: string;
  expiresAt: string;
}

// Ask Codex over a private stdio pipe. It owns storage and renewal on
// this machine. Neither stderr nor server errors are safe to log.
function queryCodex(includeToken: boolean, timeoutMs: number): Promise<Access | boolean | null> {
  return new Promise((resolve) => {
    const windows = process.platform === "win32";
    const child = spawn(
      windows ? process.env.ComSpec || "cmd.exe" : "codex",
      windows ? ["/d", "/s", "/c", "codex app-server"] : ["app-server"],
      {
        cwd: homedir(),
        env: scrubSpawnEnv(process.env),
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    let settled = false;
    let buffer = "";
    let expected = 1;
    let renewingAccount: string | undefined;
    const done = (value: Access | boolean | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve(value);
    };
    const timer = setTimeout(() => done(), timeoutMs);
    child.on("error", () => done());
    child.on("close", () => done());
    child.stdin.on("error", () => done());
    child.stdout.on("error", () => done());
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
    function request(refreshToken: boolean) {
      send({ id: ++expected, method: "getAuthStatus", params: { includeToken, refreshToken } });
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 256 * 1024) return done();
      let index;
      while (!settled && (index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        try {
          const msg = JSON.parse(line);
          if (msg.id !== expected || msg.method !== undefined) continue;
          if (msg.error || !msg.result) return done();
          if (expected === 1) {
            send({ method: "initialized" });
            request(false);
            continue;
          }
          if (msg.result.authMethod !== "chatgpt") return done();
          if (!includeToken) return done(true);
          const accessToken = msg.result.authToken;
          if (typeof accessToken !== "string") return done();
          const { accountId, expiresAt } = codexTokenInfo(accessToken);
          if (renewingAccount !== undefined && renewingAccount !== accountId) return done();
          if (expiresAt <= Date.now() + 10 * 60_000) {
            if (renewingAccount !== undefined) return done();
            renewingAccount = accountId;
            request(true);
            continue;
          }
          return done({ accessToken, expiresAt: new Date(expiresAt).toISOString() });
        } catch {
          return done();
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "optio", version: "0" } } });
  });
}

export async function hasCodexCredentials(): Promise<boolean> {
  return (await queryCodex(false, 5_000)) === true;
}

// Multiple paired clusters can ask at the same time. Let Codex renew once,
// and drop the in-memory result immediately after the callers receive it.
let pending: Promise<Access | null> | undefined;
export function freshCodexCredentials(timeoutMs = 30_000): Promise<Access | null> {
  pending ??= queryCodex(true, timeoutMs)
    .then((value) => (typeof value === "object" ? value : null))
    .finally(() => {
      pending = undefined;
    });
  return pending;
}
