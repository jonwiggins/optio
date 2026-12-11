/**
 * The API's TLS legs get the hybrid post-quantum key exchange
 * (X25519MLKEM768) only because nothing narrows Node's defaults. These
 * tests fail when that stops being true: the pinned Node no longer
 * negotiates the hybrid with itself, or the options the API builds for
 * Postgres (`parseSslConfig`) or Redis (`redisTlsOptions`) gain a curve
 * list, a cipher list or a version ceiling.
 *
 * Loopback only. The handshakes go through `probeTlsLeg`, which hands the
 * built options to `tls.connect` whole, as postgres-js and ioredis do.
 */
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseSslConfig } from "../db/ssl.js";
import {
  LOOPBACK_TLS_CERT_PATH,
  startLoopbackPostgres,
  startLoopbackTls,
  trustLoopbackTls,
  type LoopbackServer,
} from "../test-utils/loopback-tls.js";
import {
  negotiatedGroup,
  planPostgresLeg,
  planRedisLegs,
  probeTlsLeg,
  type PlannedLeg,
} from "./tls-probe.js";

vi.mock("../logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const HYBRID = "X25519MLKEM768";
/** Options that would keep a client from offering the hybrid group. */
const RESTRICTIONS = ["ecdhCurve", "ciphers", "maxVersion"] as const;

let tlsServer: LoopbackServer;
let postgres: LoopbackServer;
beforeAll(async () => {
  tlsServer = await startLoopbackTls();
  postgres = await startLoopbackPostgres("S");
});
afterAll(async () => {
  await tlsServer.close();
  await postgres.close();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** The planned leg, pointed at a loopback server; its TLS options untouched. */
function onLoopback(planned: PlannedLeg, port: number, extra: tls.ConnectionOptions = {}) {
  if (!("leg" in planned)) throw new Error(`no TLS leg planned: ${JSON.stringify(planned)}`);
  return {
    ...planned.leg,
    host: "127.0.0.1",
    port,
    options: { ...planned.leg.options, ...extra },
  };
}

/**
 * Everything `redis-config.ts` and `db/client.ts` read from the environment.
 * Each test starts from none of it, so a developer's shell (or a CI job's
 * services) cannot change what is built here, and sets only its own.
 */
const CONNECTION_ENV = [
  "DATABASE_URL",
  "REDIS_URL",
  "REDIS_MODE",
  "REDIS_USERNAME",
  "REDIS_PASSWORD",
  "REDIS_CA_CERT_PATH",
  "REDIS_TLS_MIN_VERSION",
  "REDIS_TLS_REJECT_UNAUTHORIZED",
  "REDIS_CLUSTER_NAT_MAP",
  "OPTIO_QUEUE_PREFIX",
];
function stubConnectionEnv(env: Record<string, string>) {
  for (const key of CONNECTION_ENV) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}

async function loadRedisTlsOptions(env: Record<string, string>) {
  stubConnectionEnv(env);
  vi.resetModules();
  const config = await import("./redis-config.js");
  return { urls: config.redisConnectionUrls, options: config.redisTlsOptions };
}

describe("Node's TLS defaults", () => {
  it("a default client and a default server negotiate X25519MLKEM768 over TLS 1.3", async () => {
    const negotiated = await new Promise<{ protocol: string | null; group: string | null }>(
      (resolve, reject) => {
        const socket = tls.connect(
          { host: "127.0.0.1", port: tlsServer.port, ...trustLoopbackTls() },
          () => {
            resolve({ protocol: socket.getProtocol(), group: negotiatedGroup(socket) });
            socket.destroy();
          },
        );
        socket.on("error", reject);
      },
    );
    expect(negotiated).toEqual({ protocol: "TLSv1.3", group: HYBRID });
  });

  it("no process-wide setting narrows the curves or the versions", () => {
    expect(tls.DEFAULT_ECDH_CURVE).toBe("auto");
    expect(tls.DEFAULT_MAX_VERSION).toBe("TLSv1.3");
  });
});

describe("Postgres TLS options (parseSslConfig)", () => {
  const urls = {
    require: "postgres://optio:pw@db.internal:5432/optio?sslmode=require",
    prefer: "postgres://optio:pw@db.internal:5432/optio?sslmode=prefer",
    "verify-ca": `postgres://optio:pw@db.internal:5432/optio?sslmode=verify-ca&sslrootcert=${LOOPBACK_TLS_CERT_PATH}`,
    // The chart's own DATABASE_URL shape (helm/optio/templates/_helpers.tpl).
    "verify-full": `postgres://optio:pw@db.internal:5432/optio?sslmode=verify-full&sslrootcert=${LOOPBACK_TLS_CERT_PATH}`,
  };

  it.each(Object.entries(urls))("sslmode=%s carries no group restriction", (_mode, url) => {
    const options = parseSslConfig(url);
    expect(options).toBeDefined();
    for (const key of RESTRICTIONS) expect(options).not.toHaveProperty(key);
  });

  it.each(Object.entries(urls))("sslmode=%s negotiates the hybrid group", async (_mode, url) => {
    // The loopback certificate is trusted through sslrootcert, but is not
    // issued to db.internal: only the name check is relaxed.
    const leg = onLoopback(planPostgresLeg(url), postgres.port, {
      checkServerIdentity: () => undefined,
    });
    expect(await probeTlsLeg(leg, 10_000)).toEqual({
      status: "tls",
      protocol: "TLSv1.3",
      group: HYBRID,
      verdict: "hybrid",
    });
  });
});

describe("Redis TLS options (redis-config)", () => {
  const environments: Record<string, Record<string, string>> = {
    "the default floor": { REDIS_URL: "rediss://cache.internal:6379" },
    "REDIS_TLS_MIN_VERSION=TLSv1.2": {
      REDIS_URL: "rediss://cache.internal:6379",
      REDIS_TLS_MIN_VERSION: "TLSv1.2",
    },
    // The chart's shape: the generated CA mounted into the API pod.
    "a CA file": {
      REDIS_URL: "rediss://:pw@cache.internal:6379",
      REDIS_CA_CERT_PATH: LOOPBACK_TLS_CERT_PATH,
    },
    "verification off": {
      REDIS_URL: "rediss://cache.internal:6379",
      REDIS_TLS_REJECT_UNAUTHORIZED: "false",
    },
    "cluster mode": {
      REDIS_MODE: "cluster",
      REDIS_URL: "rediss://a.internal:6379,rediss://b.internal:6379",
    },
  };

  it.each(Object.entries(environments))(
    "%s: no group restriction, and the hybrid group is negotiated",
    async (_name, env) => {
      const { urls, options } = await loadRedisTlsOptions(env);
      expect(options).toBeDefined();
      for (const key of RESTRICTIONS) expect(options).not.toHaveProperty(key);

      for (const planned of planRedisLegs(urls, options)) {
        // The loopback certificate is not issued to cache.internal: the name
        // check is relaxed, and the certificate is trusted unless the
        // environment brought its own CA.
        const { ca, checkServerIdentity } = trustLoopbackTls();
        const leg = onLoopback(planned, tlsServer.port, {
          checkServerIdentity,
          ...(env.REDIS_CA_CERT_PATH ? {} : { ca }),
        });
        expect(await probeTlsLeg(leg, 10_000)).toEqual({
          status: "tls",
          protocol: "TLSv1.3",
          group: HYBRID,
          verdict: "hybrid",
        });
      }
    },
  );

  it("builds no TLS options for a redis:// URL", async () => {
    const { urls, options } = await loadRedisTlsOptions({ REDIS_URL: "redis://localhost:6379" });
    expect(options).toBeUndefined();
    expect(planRedisLegs(urls, options)).toEqual([
      { name: "redis", address: "localhost:6379", off: "redis:// URL" },
    ]);
  });
});

/**
 * The same guard one step later: what the clients are actually constructed
 * with. The drivers are replaced by recorders, so a restriction added where
 * the options are passed (`db/client.ts`, the ioredis and BullMQ options in
 * `redis-config.ts`) fails here even if the builders stay clean.
 */
describe("TLS options at the call sites", () => {
  afterEach(() => {
    vi.doUnmock("postgres");
    vi.doUnmock("drizzle-orm/postgres-js");
    vi.doUnmock("ioredis");
  });

  /** The TLS options a client would be given, on a loopback handshake. */
  async function expectHybrid(
    options: tls.ConnectionOptions,
    port: number,
    start: "tls" | "postgres",
  ) {
    for (const key of RESTRICTIONS) expect(options).not.toHaveProperty(key);
    const { ca, checkServerIdentity } = trustLoopbackTls();
    const result = await probeTlsLeg(
      {
        name: "call site",
        host: "127.0.0.1",
        port,
        start,
        options: { ...(options.ca ? {} : { ca }), ...options, checkServerIdentity },
      },
      10_000,
    );
    expect(result).toEqual({
      status: "tls",
      protocol: "TLSv1.3",
      group: HYBRID,
      verdict: "hybrid",
    });
  }

  it("db/client.ts hands postgres-js an ssl option with no restriction", async () => {
    const calls: Array<[string, { ssl?: tls.ConnectionOptions }]> = [];
    vi.doMock("postgres", () => ({
      default: (url: string, options: { ssl?: tls.ConnectionOptions }) => {
        calls.push([url, options]);
        return {};
      },
    }));
    vi.doMock("drizzle-orm/postgres-js", () => ({ drizzle: () => ({}) }));
    // The chart's DATABASE_URL shape.
    stubConnectionEnv({
      DATABASE_URL: `postgres://optio:pw@db.internal:5432/optio?sslmode=verify-full&sslrootcert=${LOOPBACK_TLS_CERT_PATH}`,
    });
    vi.resetModules();
    await import("../db/client.js");

    expect(calls).toHaveLength(1);
    const [url, options] = calls[0];
    expect(url).not.toContain("sslmode");
    expect(Object.keys(options)).toEqual(["ssl"]);
    await expectHybrid(options.ssl!, postgres.port, "postgres");
  });

  it.each([
    ["standalone", { REDIS_URL: "rediss://:pw@cache.internal:6379" }],
    [
      "cluster",
      { REDIS_MODE: "cluster", REDIS_URL: "rediss://:pw@a.internal:6379,redis://b.internal:6379" },
    ],
  ])(
    "redis-config (%s) hands ioredis and BullMQ a tls option with no restriction",
    async (mode, env) => {
      const constructed: unknown[][] = [];
      vi.doMock("ioredis", async () => {
        const { EventEmitter } = await import("node:events");
        class Recorder extends EventEmitter {
          constructor(...args: unknown[]) {
            super();
            constructed.push(args);
          }
        }
        return { Redis: Recorder, Cluster: Recorder, default: Recorder };
      });
      stubConnectionEnv(env);
      vi.resetModules();
      const config = await import("./redis-config.js");

      config.createRedisClient({ connectionName: "test" });
      const bullmq = config.getBullMQConnectionOptions();

      type WithTls = {
        tls?: tls.ConnectionOptions;
        redisOptions?: { tls?: tls.ConnectionOptions };
      };
      const given: Array<tls.ConnectionOptions | undefined> = constructed.map((args) => {
        const options = args[1] as WithTls;
        return mode === "cluster" ? options.redisOptions?.tls : options.tls;
      });
      // Standalone BullMQ gets plain options and opens its own connections.
      if (mode === "standalone") given.push((bullmq as WithTls).tls);
      expect(given).toHaveLength(2);
      for (const options of given) {
        expect(options).toBeDefined();
        await expectHybrid(options!, tlsServer.port, "tls");
      }
    },
  );
});
