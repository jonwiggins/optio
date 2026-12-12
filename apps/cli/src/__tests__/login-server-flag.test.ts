import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The only thing replaced is the keyboard: the program, the commands, the
// sign-in flow and the config / credentials files are the real ones.
const answers = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock("../utils/prompt.js", () => ({
  createPrompter: () => ({
    ask: async () => answers.list.shift() ?? "",
    close: () => {},
  }),
}));

import { createProgram } from "../program.js";
import { saveConfig, type Config } from "../config/config-store.js";
import { saveCredentials, type Credentials } from "../config/credentials-store.js";
import { configPath, credentialsPath } from "../config/paths.js";

const NAMED = "https://optio.example.com";
const OTHER = "https://other.example.net";
const user = { id: "u-1", email: "alice@example.com", displayName: "Alice" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Run the CLI as a shell would: `optio <argv…>`. */
async function optio(...argv: string[]): Promise<void> {
  await createProgram().parseAsync(["node", "optio", ...argv]);
}

const readConfig = () => JSON.parse(readFileSync(configPath(), "utf-8")) as Config;
const readCredentials = () => JSON.parse(readFileSync(credentialsPath(), "utf-8")) as Credentials;

describe("--server on login and logout (issue #905)", () => {
  let dir: string;
  let originalFetch: typeof globalThis.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  let stderr: string;
  const env = { ...process.env };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "optio-cli-login-"));
    process.env.XDG_CONFIG_HOME = dir;
    delete process.env.OPTIO_SERVER;
    delete process.env.OPTIO_TOKEN;
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    answers.list = [];
    stderr = "";
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}: ${stderr}`);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    process.env = { ...env };
    rmSync(dir, { recursive: true, force: true });
  });

  function ldapAnswers(token: string): void {
    answers.list = ["alice", "s3cret"];
    fetchMock.mockResolvedValueOnce(json({ token, tokenId: "key-new", user }));
  }

  /** A machine already signed in to OTHER, which is the current host. */
  function signedInToOther(): void {
    saveConfig({
      currentHost: "other.example.net",
      hosts: { "other.example.net": { server: OTHER } },
    });
    saveCredentials({
      hosts: { "other.example.net": { token: "pat-other", tokenId: "key-other", user } },
    });
  }

  for (const argv of [
    ["login", "--server", NAMED, "--provider", "ldap"],
    ["--server", NAMED, "login", "--provider", "ldap"],
    ["login", "--provider", "ldap", `--server=${NAMED}/`],
  ]) {
    it(`optio ${argv.join(" ")} signs in to the named server`, async () => {
      ldapAnswers("pat-named");

      await optio(...argv);

      expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([`${NAMED}/api/auth/ldap/login`]);
      expect(readConfig()).toEqual({
        currentHost: "optio.example.com",
        hosts: { "optio.example.com": { server: NAMED } },
      });
      expect(readCredentials().hosts["optio.example.com"]).toMatchObject({ token: "pat-named" });
    });
  }

  it("--server beats OPTIO_SERVER: the password goes to the named server only", async () => {
    process.env.OPTIO_SERVER = OTHER;
    ldapAnswers("pat-named");

    await optio("login", "--server", NAMED, "--provider", "ldap");

    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([`${NAMED}/api/auth/ldap/login`]);
  });

  it("falls back to OPTIO_SERVER, and still refuses with neither", async () => {
    process.env.OPTIO_SERVER = NAMED;
    ldapAnswers("pat-named");
    await optio("login", "--provider", "ldap");
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([`${NAMED}/api/auth/ldap/login`]);

    delete process.env.OPTIO_SERVER;
    fetchMock.mockClear();
    await expect(optio("login", "--provider", "ldap")).rejects.toThrow(/No server specified/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("signing in to a second server keeps the first server's token and sends it nowhere", async () => {
    signedInToOther();
    ldapAnswers("pat-named");

    await optio("login", "--server", NAMED, "--provider", "ldap");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${NAMED}/api/auth/ldap/login`);
    expect(JSON.stringify(init)).not.toContain("pat-other");
    expect(readConfig()).toEqual({
      currentHost: "optio.example.com",
      hosts: { "other.example.net": { server: OTHER }, "optio.example.com": { server: NAMED } },
    });
    expect(readCredentials().hosts).toMatchObject({
      "other.example.net": { token: "pat-other", tokenId: "key-other" },
      "optio.example.com": { token: "pat-named", tokenId: "key-new" },
    });
  });

  for (const argv of [
    ["logout", "--server", NAMED],
    ["--server", NAMED, "logout"],
  ]) {
    it(`optio ${argv.join(" ")} signs out of the named server, not the current one`, async () => {
      // Signed in to both; OTHER is the server in use, NAMED the one to leave.
      saveConfig({
        currentHost: "other.example.net",
        hosts: { "other.example.net": { server: OTHER }, "optio.example.com": { server: NAMED } },
      });
      saveCredentials({
        hosts: {
          "other.example.net": { token: "pat-other", tokenId: "key-other", user },
          "optio.example.com": { token: "pat-named", tokenId: "key-new", user },
        },
      });
      fetchMock.mockResolvedValueOnce(json({ ok: true }));

      await optio(...argv);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${NAMED}/api/auth/api-keys/key-new`);
      expect(init.headers).toEqual({ Authorization: "Bearer pat-named" });
      expect(readConfig()).toEqual({
        currentHost: "other.example.net",
        hosts: { "other.example.net": { server: OTHER } },
      });
      expect(readCredentials().hosts).toEqual({
        "other.example.net": { token: "pat-other", tokenId: "key-other", user },
      });
    });
  }

  it("optio logout with no --server signs out of the current server", async () => {
    signedInToOther();
    fetchMock.mockResolvedValueOnce(json({ ok: true }));

    await optio("logout");

    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([`${OTHER}/api/auth/api-keys/key-other`]);
    expect(readCredentials().hosts).toEqual({});
  });
});
