/**
 * Runs `scripts/pq-smoke.ts` as an operator would (`tsx scripts/pq-smoke.ts`,
 * the `pq:smoke` package script) against loopback servers, and checks what
 * it prints and how it exits. Above all: whatever the environment holds, a
 * password in it never reaches stdout or stderr, and a setting the script
 * cannot use becomes a report line, not a stack trace.
 *
 * Nothing of the machine reaches a run. Its environment is built here from
 * nothing but PATH (no DATABASE_URL, REDIS_URL or KUBECONFIG of the test
 * runner's); its HOME is an empty directory, so the Kubernetes leg is "not
 * checked" unless the test supplies a kubeconfig; and it never reads a
 * `.env`: the script's `import "dotenv/config"` is pointed at a file that
 * does not exist, and its working directory is a temporary one, not
 * `apps/api`, where a developer's own `.env` may sit. That directory holds a
 * `.env` of its own, naming servers of this test, to prove it is not read.
 * Every address a run can reach is a loopback server started here.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  startLoopbackPostgres,
  startLoopbackTls,
  type LoopbackServer,
} from "../test-utils/loopback-tls.js";

const API_DIR = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = path.join(API_DIR, "scripts", "pq-smoke.ts");
/** `--import tsx`, by path: the run's working directory is not inside the package. */
const TSX_LOADER = pathToFileURL(path.join(API_DIR, "node_modules/tsx/dist/loader.mjs")).href;
const MARKER = "hunter2-MARKER-s3cret";
const RUN_TIMEOUT = 60_000;

let home: string;
let cwd: string;
let tlsServer: LoopbackServer;
let postgresRefusing: LoopbackServer;
let postgresTls: LoopbackServer;
beforeAll(async () => {
  home = mkdtempSync(path.join(tmpdir(), "pq-smoke-test-"));
  cwd = path.join(home, "cwd");
  mkdirSync(cwd);
  tlsServer = await startLoopbackTls();
  postgresRefusing = await startLoopbackPostgres("N");
  postgresTls = await startLoopbackPostgres("S");
  // A .env where dotenv looks by default (the working directory). Present
  // for every run; none may see it.
  writeFileSync(
    path.join(cwd, ".env"),
    [
      `DATABASE_URL=postgres://optio:${MARKER}@127.0.0.1:${postgresTls.port}/optio?sslmode=require`,
      `REDIS_URL=rediss://:${MARKER}@127.0.0.1:${tlsServer.port}`,
      "REDIS_TLS_REJECT_UNAUTHORIZED=false",
      "",
    ].join("\n"),
  );
});
afterAll(async () => {
  await Promise.all([tlsServer.close(), postgresRefusing.close(), postgresTls.close()]);
  rmSync(home, { recursive: true, force: true });
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  /** stdout and stderr together: what a terminal or a CI log would hold. */
  output: string;
}

/** Where `dotenv/config` is told to look instead of `<cwd>/.env`: nowhere. */
function noDotenv(): Record<string, string> {
  const missing = path.join(home, "no-such-dir", ".env");
  return { DOTENV_CONFIG_PATH: missing, DOTENV_PATH: missing };
}

function pqSmoke(
  env: Record<string, string>,
  args: string[] = [],
  { dotenv = noDotenv() }: { dotenv?: Record<string, string> } = {},
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", TSX_LOADER, SCRIPT, "--timeout=5000", ...args],
      {
        cwd,
        // The whole environment of the run: nothing is inherited but PATH.
        env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...dotenv, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr, output: stdout + stderr }));
  });
}

/** The report line of a leg, with its column padding collapsed. */
function line(run: Run, name: string): string[] {
  return run.stdout
    .split("\n")
    .filter((l) => new RegExp(`^  \\S ${name}\\s`).test(l))
    .map((l) => l.trim().replace(/\s{2,}/g, "  "));
}

function expectNoLeak(run: Run) {
  expect(run.output).not.toContain(MARKER);
  for (const part of MARKER.split("-")) expect(run.output).not.toContain(part);
  // No stack trace, no uncaught error.
  expect(run.output).not.toMatch(/^\s+at /m);
  expect(run.stderr).toBe("");
}

describe("pq:smoke runs in these tests", () => {
  it(
    "see nothing of a .env in the working directory",
    async () => {
      const run = await pqSmoke({});
      expect(line(run, "postgres")).toEqual([]);
      expect(line(run, "redis")).toEqual([]);
      expect(run.stdout).toContain("not checked: postgres (DATABASE_URL is not set)");
      expect(run.stdout).toContain("not checked: redis (REDIS_URL is not set)");
      expect(run.stdout).toContain("not checked: kubernetes");
      expect(run.stdout).toContain("0 hybrid, 0 classical, 0 without TLS, 0 not measured");
      expect(run.code).toBe(0);
      expectNoLeak(run);

      // The same run without the guard does read that file (its servers are
      // this test's own): the guard is what keeps a .env out, not luck.
      const unguarded = await pqSmoke({}, [], { dotenv: {} });
      expect(line(unguarded, "postgres")).toEqual([
        `✓ postgres  127.0.0.1:${postgresTls.port}  TLSv1.3  X25519MLKEM768  hybrid`,
      ]);
      expect(line(unguarded, "redis")).toEqual([
        `✓ redis  127.0.0.1:${tlsServer.port}  TLSv1.3  X25519MLKEM768  hybrid`,
      ]);
      expectNoLeak(unguarded);
    },
    RUN_TIMEOUT,
  );

  it(
    "inherit no connection setting from the test runner",
    async () => {
      // What a developer's shell or a CI job's services may hold (here they
      // name this test's own servers).
      const kubeconfig = path.join(home, "runner-kubeconfig");
      writeFileSync(
        kubeconfig,
        [
          "apiVersion: v1",
          "kind: Config",
          "current-context: test",
          "contexts: [{ name: test, context: { cluster: test, user: test } }]",
          `clusters: [{ name: test, cluster: { server: "https://127.0.0.1:${tlsServer.port}", insecure-skip-tls-verify: true } }]`,
          "users: [{ name: test, user: {} }]",
          "",
        ].join("\n"),
      );
      vi.stubEnv(
        "DATABASE_URL",
        `postgres://optio:${MARKER}@127.0.0.1:${postgresTls.port}/optio?sslmode=require`,
      );
      vi.stubEnv("REDIS_URL", `rediss://:${MARKER}@127.0.0.1:${tlsServer.port}`);
      vi.stubEnv("REDIS_TLS_REJECT_UNAUTHORIZED", "false");
      vi.stubEnv("KUBECONFIG", kubeconfig);
      try {
        const run = await pqSmoke({});
        expect(run.stdout).toContain("not checked: postgres (DATABASE_URL is not set)");
        expect(run.stdout).toContain("not checked: redis (REDIS_URL is not set)");
        expect(run.stdout).toContain("not checked: kubernetes");
        expect(run.stdout).toContain("0 hybrid, 0 classical, 0 without TLS, 0 not measured");
        expectNoLeak(run);
      } finally {
        vi.unstubAllEnvs();
      }
    },
    RUN_TIMEOUT,
  );
});

describe("pq:smoke with a Redis environment it cannot use", () => {
  const cases: Array<[string, Record<string, string>, string]> = [
    [
      "a REDIS_URL that is not a URL (an unencoded / in the password)",
      { REDIS_URL: `rediss://default:hunter2/${MARKER}@cache.internal:6379` },
      "a REDIS_URL entry is not a redis:// or rediss:// URL",
    ],
    [
      "a REDIS_URL with no scheme and no @",
      { REDIS_URL: MARKER },
      "a REDIS_URL entry is not a redis:// or rediss:// URL",
    ],
    [
      "a REDIS_URL with another scheme",
      { REDIS_URL: `https://default:${MARKER}@cache.internal:6379` },
      "a REDIS_URL entry is not a redis:// or rediss:// URL",
    ],
    ["an empty REDIS_URL", { REDIS_URL: "", REDIS_PASSWORD: MARKER }, "REDIS_URL is empty"],
    [
      "several URLs without REDIS_MODE=cluster",
      { REDIS_URL: `rediss://:${MARKER}@a.internal:6379,rediss://:${MARKER}@b.internal:6379` },
      "REDIS_URL lists 2 nodes; set REDIS_MODE=cluster for a Redis Cluster",
    ],
    [
      "a bad REDIS_TLS_MIN_VERSION",
      { REDIS_URL: `rediss://:${MARKER}@cache.internal:6379`, REDIS_TLS_MIN_VERSION: MARKER },
      "REDIS_TLS_MIN_VERSION must be TLSv1.2 or TLSv1.3",
    ],
    [
      "a missing REDIS_CA_CERT_PATH",
      {
        REDIS_URL: `rediss://:${MARKER}@cache.internal:6379`,
        REDIS_CA_CERT_PATH: `/nonexistent/${MARKER}/ca.crt`,
      },
      "the REDIS_CA_CERT_PATH file could not be read (ENOENT)",
    ],
    [
      "a bad REDIS_MODE",
      { REDIS_URL: `rediss://:${MARKER}@cache.internal:6379`, REDIS_MODE: MARKER },
      "REDIS_MODE is not valid",
    ],
  ];

  // Each case is its own run of the script with an environment of its own: at once, not ~1 s
  // after another.
  it.concurrent.each(cases)(
    "%s: one report line, exit 1, nothing of the value",
    async (_name, env, text) => {
      const run = await pqSmoke(env);
      expect(line(run, "redis")).toEqual([`✗ redis  (unknown)  error: ${text}`]);
      expect(run.code).toBe(1);
      expectNoLeak(run);
    },
    RUN_TIMEOUT,
  );
});

describe("pq:smoke never prints a credential", () => {
  it(
    "from a DATABASE_URL it cannot parse or whose CA file is missing",
    async () => {
      const bad = await pqSmoke({ DATABASE_URL: `postgres://optio:${MARKER}@` });
      expect(line(bad, "postgres")).toEqual([
        "✗ postgres  (unknown)  error: DATABASE_URL is not a URL",
      ]);
      expect(bad.code).toBe(1);
      expectNoLeak(bad);

      const noCa = await pqSmoke({
        DATABASE_URL: `postgres://optio:${MARKER}@127.0.0.1:${postgresTls.port}/optio?sslmode=verify-full&sslrootcert=/nonexistent/${MARKER}.crt`,
      });
      expect(line(noCa, "postgres")).toEqual([
        `✗ postgres  127.0.0.1:${postgresTls.port}  error: the sslrootcert file could not be read (ENOENT)`,
      ]);
      expect(noCa.code).toBe(1);
      expectNoLeak(noCa);
    },
    RUN_TIMEOUT,
  );

  it(
    "from working Postgres and Redis URLs, or from host arguments",
    async () => {
      const run = await pqSmoke(
        {
          DATABASE_URL: `postgres://optio:${MARKER}@127.0.0.1:${postgresTls.port}/optio?sslmode=require&password=${MARKER}`,
          REDIS_URL: `rediss://default:${MARKER}@127.0.0.1:${tlsServer.port}`,
          REDIS_TLS_REJECT_UNAUTHORIZED: "false",
        },
        [
          "--require-hybrid",
          // Reached, but its certificate is not trusted: an error line.
          `https://user:${MARKER}@127.0.0.1:${tlsServer.port}/path?token=${MARKER}`,
          `user:${MARKER}@not a host`,
          `ftp://user:${MARKER}@127.0.0.1`,
        ],
      );
      expect(line(run, "postgres")).toEqual([
        `✓ postgres  127.0.0.1:${postgresTls.port}  TLSv1.3  X25519MLKEM768  hybrid`,
      ]);
      expect(line(run, "redis")).toEqual([
        `✓ redis  127.0.0.1:${tlsServer.port}  TLSv1.3  X25519MLKEM768  hybrid`,
      ]);
      const hostLines = line(run, "host");
      expect(hostLines[0]).toContain(
        `✗ host  127.0.0.1:${tlsServer.port}  error: self-signed certificate`,
      );
      expect(hostLines.slice(1)).toEqual([
        "✗ host  (unknown)  error: not a host, host:port or https:// URL",
        "✗ host  127.0.0.1  error: only https:// URLs or host:port",
      ]);
      expect(run.stdout).toContain("not checked: kubernetes");
      expect(run.code).toBe(1);
      expectNoLeak(run);
    },
    RUN_TIMEOUT,
  );

  it(
    "from a kubeconfig it cannot read, and it probes the cluster of one it can",
    async () => {
      const broken = path.join(home, "broken-kubeconfig");
      writeFileSync(broken, `users:\n  - name: u\n    user: {token: "${MARKER}\n  bad: [\n`);
      const bad = await pqSmoke({ KUBECONFIG: broken });
      expect(line(bad, "kubernetes")).toEqual([
        "✗ kubernetes  (unknown)  error: the kubeconfig or its CA file could not be read",
      ]);
      expect(bad.code).toBe(1);
      expectNoLeak(bad);

      const working = path.join(home, "kubeconfig");
      writeFileSync(
        working,
        [
          "apiVersion: v1",
          "kind: Config",
          "current-context: test",
          "contexts: [{ name: test, context: { cluster: test, user: test } }]",
          `clusters: [{ name: test, cluster: { server: "https://127.0.0.1:${tlsServer.port}", insecure-skip-tls-verify: true } }]`,
          `users: [{ name: test, user: { token: "${MARKER}" } }]`,
          "",
        ].join("\n"),
      );
      const ok = await pqSmoke({ KUBECONFIG: working }, ["--require-hybrid"]);
      expect(line(ok, "kubernetes")).toEqual([
        `✓ kubernetes  127.0.0.1:${tlsServer.port}  TLSv1.3  X25519MLKEM768  hybrid`,
      ]);
      expect(ok.code).toBe(0);
      expectNoLeak(ok);
    },
    RUN_TIMEOUT,
  );
});

describe("pq:smoke --require-hybrid and legs without TLS", () => {
  it(
    "fails a Postgres that refuses the TLS its DATABASE_URL requires, and says so",
    async () => {
      const env = {
        DATABASE_URL: `postgres://optio:${MARKER}@127.0.0.1:${postgresRefusing.port}/optio?sslmode=verify-full&sslrootcert=${fileURLToPath(new URL("../test-utils/saml/idp-cert.pem", import.meta.url))}`,
      };
      const expected = [
        `postgres  127.0.0.1:${postgresRefusing.port}  TLS required but not started (the server refused the SSLRequest)`,
      ];

      const required = await pqSmoke(env, ["--require-hybrid"]);
      expect(line(required, "postgres")).toEqual(expected.map((l) => `✗ ${l}`));
      expect(required.stdout).toContain("0 hybrid, 0 classical, 0 without TLS, 1 refused TLS");
      expect(required.stdout).toContain("1 leg(s) FAILED");
      expect(required.code).toBe(1);
      expectNoLeak(required);

      const reportOnly = await pqSmoke(env);
      expect(line(reportOnly, "postgres")).toEqual(expected.map((l) => `· ${l}`));
      expect(reportOnly.code).toBe(0);
      expectNoLeak(reportOnly);
    },
    RUN_TIMEOUT,
  );

  it(
    "does not fail, or count as hybrid, a leg configured without TLS next to a measured one",
    async () => {
      const run = await pqSmoke(
        {
          // No sslmode: the API connects in the clear, whatever the server offers.
          DATABASE_URL: `postgres://optio:${MARKER}@127.0.0.1:${postgresTls.port}/optio`,
          REDIS_URL: `rediss://:${MARKER}@127.0.0.1:${tlsServer.port}`,
          REDIS_TLS_REJECT_UNAUTHORIZED: "false",
        },
        ["--require-hybrid"],
      );
      expect(line(run, "postgres")).toEqual([
        `· postgres  127.0.0.1:${postgresTls.port}  TLS off (no sslmode in DATABASE_URL that turns TLS on)`,
      ]);
      expect(line(run, "redis")).toEqual([
        `✓ redis  127.0.0.1:${tlsServer.port}  TLSv1.3  X25519MLKEM768  hybrid`,
      ]);
      expect(run.stdout).toContain("1 hybrid, 0 classical, 1 without TLS, 0 not measured");
      expect(run.code).toBe(0);
      expectNoLeak(run);
    },
    RUN_TIMEOUT,
  );

  it(
    "fails when it measured nothing: no legs at all, or only legs configured without TLS",
    async () => {
      const NOTHING =
        "FAILED: no TLS handshake was measured, so --require-hybrid has nothing to pass";

      const none = await pqSmoke({}, ["--require-hybrid"]);
      expect(none.stdout).toContain("not checked: postgres");
      expect(none.stdout).toContain("not checked: redis");
      expect(none.stdout).toContain("not checked: kubernetes");
      expect(none.stdout).toContain(NOTHING);
      expect(none.code).toBe(1);

      const plaintext = {
        DATABASE_URL: `postgres://optio:${MARKER}@127.0.0.1:${postgresTls.port}/optio`,
        REDIS_URL: `redis://:${MARKER}@127.0.0.1:${tlsServer.port}`,
      };
      const allOff = await pqSmoke(plaintext, ["--require-hybrid"]);
      expect(line(allOff, "postgres")).toEqual([
        `· postgres  127.0.0.1:${postgresTls.port}  TLS off (no sslmode in DATABASE_URL that turns TLS on)`,
      ]);
      expect(line(allOff, "redis")).toEqual([
        `· redis  127.0.0.1:${tlsServer.port}  TLS off (redis:// URL)`,
      ]);
      expect(allOff.stdout).toContain("0 hybrid, 0 classical, 2 without TLS, 0 not measured");
      expect(allOff.stdout).toContain(NOTHING);
      expect(allOff.code).toBe(1);
      expectNoLeak(allOff);

      // Without the flag it is a report, and a report of nothing is not a failure.
      for (const env of [{}, plaintext]) {
        const report = await pqSmoke(env);
        expect(report.stdout).not.toContain("FAILED");
        expect(report.code).toBe(0);
        expectNoLeak(report);
      }
    },
    RUN_TIMEOUT,
  );

  it(
    "fails a classical leg only when hybrid is required",
    async () => {
      const classical = await startLoopbackTls({ ecdhCurve: "X25519" });
      try {
        const env = {
          REDIS_URL: `rediss://:${MARKER}@127.0.0.1:${classical.port}`,
          REDIS_TLS_REJECT_UNAUTHORIZED: "false",
        };
        const expected = `redis  127.0.0.1:${classical.port}  TLSv1.3  X25519  classical`;
        const required = await pqSmoke(env, ["--require-hybrid"]);
        expect(line(required, "redis")).toEqual([`✗ ${expected}`]);
        expect(required.code).toBe(1);
        const reportOnly = await pqSmoke(env);
        expect(line(reportOnly, "redis")).toEqual([`· ${expected}`]);
        expect(reportOnly.code).toBe(0);
        expectNoLeak(required);
        expectNoLeak(reportOnly);
      } finally {
        await classical.close();
      }
    },
    RUN_TIMEOUT,
  );
});

describe("pq:smoke with a REDIS_URL that mixes redis:// and rediss://", () => {
  it(
    "probes every entry with TLS, as the API connects them",
    async () => {
      const second = await startLoopbackTls();
      try {
        const run = await pqSmoke(
          {
            REDIS_MODE: "cluster",
            REDIS_URL: `redis://:${MARKER}@127.0.0.1:${tlsServer.port},rediss://:${MARKER}@127.0.0.1:${second.port}`,
            REDIS_TLS_REJECT_UNAUTHORIZED: "false",
          },
          ["--require-hybrid"],
        );
        expect(line(run, "redis")).toEqual([
          `✓ redis  127.0.0.1:${tlsServer.port}  TLSv1.3  X25519MLKEM768  hybrid`,
          `✓ redis  127.0.0.1:${second.port}  TLSv1.3  X25519MLKEM768  hybrid`,
        ]);
        expect(run.code).toBe(0);
        expectNoLeak(run);
      } finally {
        await second.close();
      }
    },
    RUN_TIMEOUT,
  );
});
