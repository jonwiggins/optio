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

async function loadRedisTlsOptions(env: Record<string, string>) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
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
      hybrid: true,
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
          hybrid: true,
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
