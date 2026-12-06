import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { storeLogin } from "../auth/store-login.js";
import { buildClient } from "../api/client.js";

/**
 * The stored token belongs to the server it was issued by. A command pointed
 * at another server (`--server`, OPTIO_SERVER) must not carry it there.
 */
describe("ApiClient credentials follow the server", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "optio-cli-creds-"));
    for (const k of ["XDG_CONFIG_HOME", "OPTIO_TOKEN", "OPTIO_SERVER"]) saved[k] = process.env[k];
    process.env.XDG_CONFIG_HOME = dir;
    delete process.env.OPTIO_TOKEN;
    delete process.env.OPTIO_SERVER;
    storeLogin("https://optio.example.com", {
      token: "optio_pat_stored",
      tokenId: "key-1",
      user: { id: "u-1", email: "me@example.com", displayName: "Me" },
    });
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("uses the stored token for the server it was issued by", () => {
    expect(buildClient({}).getToken()).toBe("optio_pat_stored");
    expect(buildClient({ server: "https://optio.example.com/" }).getToken()).toBe(
      "optio_pat_stored",
    );
  });

  it("sends no stored token to a server given with --server", () => {
    const client = buildClient({ server: "https://other.example.net" });
    expect(client.serverUrl).toBe("https://other.example.net");
    expect(client.getToken()).toBeUndefined();
  });

  it("sends no stored token to a server named by OPTIO_SERVER", () => {
    process.env.OPTIO_SERVER = "https://other.example.net";
    expect(buildClient({}).getToken()).toBeUndefined();
  });

  it("sends no stored token to the same host over another scheme or port", () => {
    expect(buildClient({ server: "http://optio.example.com" }).getToken()).toBeUndefined();
    expect(buildClient({ server: "https://optio.example.com:8443" }).getToken()).toBeUndefined();
  });

  it("uses the token stored for the server named, not the current one", () => {
    storeLogin("https://second.example.org", {
      token: "optio_pat_second",
      tokenId: "key-2",
      user: { id: "u-2", email: "me@example.org", displayName: "Me" },
    });
    // second.example.org is now current; the first server keeps its own token.
    expect(buildClient({ server: "https://optio.example.com" }).getToken()).toBe(
      "optio_pat_stored",
    );
    expect(buildClient({}).getToken()).toBe("optio_pat_second");
  });

  it("still takes an explicit token for any server", () => {
    expect(
      buildClient({ server: "https://other.example.net", apiKey: "optio_pat_x" }).getToken(),
    ).toBe("optio_pat_x");
  });
});
