import { afterEach, describe, expect, it } from "vitest";
import {
  startLoopbackPostgres,
  startLoopbackSilent,
  startLoopbackTls,
  trustLoopbackTls,
  type LoopbackServer,
} from "../test-utils/loopback-tls.js";
import {
  describeResult,
  isHybridGroup,
  classifyKeyExchange,
  legFails,
  nothingMeasured,
  planHostLeg,
  planKubernetesLeg,
  planPostgresLeg,
  planRedisLegs,
  probeTlsLeg,
  redisConfigErrorText,
  type LegResult,
  type PlannedLeg,
  type TlsLeg,
} from "./tls-probe.js";

const servers: LoopbackServer[] = [];
async function started(server: Promise<LoopbackServer>): Promise<LoopbackServer> {
  const s = await server;
  servers.push(s);
  return s;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

function loopbackLeg(port: number, start: TlsLeg["start"] = "tls"): TlsLeg {
  return { name: "test", host: "127.0.0.1", port, start, options: trustLoopbackTls() };
}

function legOf(planned: PlannedLeg): TlsLeg {
  if (!("leg" in planned)) throw new Error(`not a probe: ${JSON.stringify(planned)}`);
  return planned.leg;
}

describe("isHybridGroup", () => {
  it("accepts the hybrid groups and nothing else", () => {
    expect(isHybridGroup("X25519MLKEM768")).toBe(true);
    expect(isHybridGroup("SecP256r1MLKEM768")).toBe(true);
    expect(isHybridGroup("SecP384r1MLKEM1024")).toBe(true);
    for (const group of ["X25519", "prime256v1", "secp384r1", "MLKEM768", "", null, undefined]) {
      expect(isHybridGroup(group)).toBe(false);
    }
  });
});

describe("probeTlsLeg", () => {
  it("reports the hybrid group of a default handshake", async () => {
    const server = await started(startLoopbackTls());
    const result = await probeTlsLeg(loopbackLeg(server.port), 5000);
    expect(result).toEqual({
      status: "tls",
      protocol: "TLSv1.3",
      group: "X25519MLKEM768",
      verdict: "hybrid",
    });
    expect(describeResult(result)).toBe("TLSv1.3  X25519MLKEM768  hybrid");
  });

  it("reports a classical group when the server offers no hybrid", async () => {
    const server = await started(startLoopbackTls({ ecdhCurve: "X25519" }));
    const result = await probeTlsLeg(loopbackLeg(server.port), 5000);
    expect(result).toEqual({
      status: "tls",
      protocol: "TLSv1.3",
      group: "X25519",
      verdict: "classical",
    });
    expect(describeResult(result)).toBe("TLSv1.3  X25519  classical");
  });

  it("reports a classical group when the leg's own options restrict it", async () => {
    const server = await started(startLoopbackTls());
    const leg = loopbackLeg(server.port);
    leg.options = { ...leg.options, ecdhCurve: "prime256v1" };
    expect(await probeTlsLeg(leg, 5000)).toMatchObject({
      group: "prime256v1",
      verdict: "classical",
    });
  });

  it("reports a handshake with no ephemeral key exchange as classical", async () => {
    const server = await started(startLoopbackTls());
    const leg = loopbackLeg(server.port);
    leg.options = { ...leg.options, maxVersion: "TLSv1.2", ciphers: "AES256-GCM-SHA384" };
    const result = await probeTlsLeg(leg, 5000);
    expect(result).toEqual({
      status: "tls",
      protocol: "TLSv1.2",
      group: "no ephemeral key exchange",
      verdict: "classical",
    });
    expect(describeResult(result)).toBe("TLSv1.2  no ephemeral key exchange  classical");
  });

  it("names a TLS 1.2 finite-field DHE handshake, and calls it classical", async () => {
    const server = await started(startLoopbackTls({ dhparam: "auto" }));
    const leg = loopbackLeg(server.port);
    leg.options = { ...leg.options, maxVersion: "TLSv1.2", ciphers: "DHE-RSA-AES256-GCM-SHA384" };
    const result = await probeTlsLeg(leg, 5000);
    expect(result).toEqual({
      status: "tls",
      protocol: "TLSv1.2",
      group: "DHE (2048-bit finite field)",
      verdict: "classical",
    });
    expect(describeResult(result)).toBe("TLSv1.2  DHE (2048-bit finite field)  classical");
  });

  it("finishes the handshake and closes in order: the server sees an end, no error", async () => {
    const direct = await started(startLoopbackTls());
    const postgres = await started(startLoopbackPostgres("S"));
    const refusing = await started(startLoopbackPostgres("N"));
    for (let i = 0; i < 5; i++) {
      await probeTlsLeg(loopbackLeg(direct.port), 5000);
      await probeTlsLeg(loopbackLeg(postgres.port, "postgres"), 5000);
      await probeTlsLeg(loopbackLeg(refusing.port, "postgres"), 5000);
    }
    const ends = Array.from({ length: 5 }, () => "end");
    expect(direct.log).toEqual(ends);
    expect(postgres.log).toEqual(ends);
    expect(refusing.log).toEqual(ends);
  });

  it("asks Postgres for TLS first and measures the upgraded connection", async () => {
    const hybrid = await started(startLoopbackPostgres("S"));
    expect(await probeTlsLeg(loopbackLeg(hybrid.port, "postgres"), 5000)).toMatchObject({
      status: "tls",
      group: "X25519MLKEM768",
      verdict: "hybrid",
    });
    // What PostgreSQL 16 does: one classical curve.
    const classical = await started(startLoopbackPostgres("S", { ecdhCurve: "prime256v1" }));
    expect(await probeTlsLeg(loopbackLeg(classical.port, "postgres"), 5000)).toMatchObject({
      status: "tls",
      group: "prime256v1",
      verdict: "classical",
    });
  });

  it("reports a Postgres that refuses the TLS its URL requires as refused, not as TLS off", async () => {
    const server = await started(startLoopbackPostgres("N"));
    // Planned from a URL, as the script does: a Postgres leg is only probed
    // when its sslmode turns TLS on.
    const planned = planPostgresLeg(`postgres://optio:pw@db.internal/optio?sslmode=verify-full`);
    const result = await probeTlsLeg(
      { ...legOf(planned), host: "127.0.0.1", port: server.port },
      5000,
    );
    expect(result).toEqual({ status: "refused", reason: "the server refused the SSLRequest" });
    expect(describeResult(result)).toBe(
      "TLS required but not started (the server refused the SSLRequest)",
    );
    expect(legFails(result, true)).toBe(true);
    expect(legFails(result, false)).toBe(false);
  });

  it("reports an error for an unexpected SSLRequest reply", async () => {
    const server = await started(startLoopbackPostgres("E"));
    expect(await probeTlsLeg(loopbackLeg(server.port, "postgres"), 5000)).toEqual({
      status: "error",
      error: "unexpected reply to the Postgres SSLRequest",
    });
  });

  it("reports a certificate it cannot verify as an error", async () => {
    const server = await started(startLoopbackTls());
    const leg = loopbackLeg(server.port);
    leg.options = {};
    const result = await probeTlsLeg(leg, 5000);
    expect(result.status).toBe("error");
    expect(describeResult(result)).toMatch(/^error: .*self-signed certificate/);
  });

  it("gives up at the deadline when the peer never answers", async () => {
    const server = await started(startLoopbackSilent());
    const began = Date.now();
    for (const start of ["tls", "postgres"] as const) {
      expect(await probeTlsLeg(loopbackLeg(server.port, start), 200)).toEqual({
        status: "error",
        error: "timed out after 200ms",
      });
    }
    expect(Date.now() - began).toBeLessThan(4000);
  });

  it("reports a refused connection as an error", async () => {
    const server = await startLoopbackSilent();
    await server.close();
    const result = await probeTlsLeg(loopbackLeg(server.port), 5000);
    expect(result.status).toBe("error");
  });
});

describe("legFails and nothingMeasured", () => {
  const tlsResult = (group: string, verdict: "hybrid" | "classical" | "unknown"): LegResult => ({
    status: "tls",
    protocol: "TLSv1.3",
    group,
    verdict,
  });
  const hybrid = tlsResult("X25519MLKEM768", "hybrid");
  const classical = tlsResult("X25519", "classical");
  const unknown = tlsResult("group not reported by this Node", "unknown");
  const off: LegResult = { status: "off", reason: "redis:// URL" };
  const refused: LegResult = { status: "refused", reason: "the server refused the SSLRequest" };
  const error: LegResult = { status: "error", error: "timed out after 100ms" };
  const all = [hybrid, classical, unknown, off, refused, error];

  it("fails an unmeasured leg always; a classical, unidentified or refused one when hybrid is required", () => {
    expect(all.map((r) => legFails(r, false))).toEqual([false, false, false, false, false, true]);
    expect(all.map((r) => legFails(r, true))).toEqual([false, true, true, false, true, true]);
  });

  it("says nothing was measured when no leg handshook", () => {
    expect(nothingMeasured([])).toBe(true);
    expect(nothingMeasured([off, off])).toBe(true);
    expect(nothingMeasured([off, refused, error])).toBe(true);
    expect(nothingMeasured([off, hybrid])).toBe(false);
    expect(nothingMeasured([classical])).toBe(false);
  });
});

describe("classifyKeyExchange", () => {
  it("names a named group and judges it", () => {
    expect(classifyKeyExchange("TLSv1.3", { type: "TLSGroup", name: "X25519MLKEM768" })).toEqual({
      group: "X25519MLKEM768",
      verdict: "hybrid",
    });
    expect(classifyKeyExchange("TLSv1.2", { type: "ECDH", name: "X25519", size: 253 })).toEqual({
      group: "X25519",
      verdict: "classical",
    });
  });

  it("calls TLS 1.3 with no group name unknown, never hybrid or key-exchange-free", () => {
    // What Node 24 returns for a TLS 1.3 handshake with a hybrid group.
    for (const info of [{}, null, { type: undefined, name: undefined, size: undefined }]) {
      expect(classifyKeyExchange("TLSv1.3", info)).toEqual({
        group: "group not reported by this Node",
        verdict: "unknown",
      });
    }
  });

  it("names finite-field DHE and static RSA under TLS 1.2 as classical", () => {
    expect(classifyKeyExchange("TLSv1.2", { type: "DH", size: 2048 })).toEqual({
      group: "DHE (2048-bit finite field)",
      verdict: "classical",
    });
    expect(classifyKeyExchange("TLSv1.2", { type: "DH" })).toEqual({
      group: "DHE (finite field)",
      verdict: "classical",
    });
    expect(classifyKeyExchange("TLSv1.2", {})).toEqual({
      group: "no ephemeral key exchange",
      verdict: "classical",
    });
  });
});

describe("redisConfigErrorText", () => {
  it("names the setting and passes nothing of the message through", () => {
    const cases: Array<[string, string]> = [
      [
        "REDIS_URL entry is not a URL: rediss://default:hunter2/***@cache.internal:6379",
        "a REDIS_URL entry is not a redis:// or rediss:// URL",
      ],
      [
        "REDIS_URL entry must use redis:// or rediss:// (got hunter2:)",
        "a REDIS_URL entry is not a redis:// or rediss:// URL",
      ],
      ["REDIS_URL is empty", "REDIS_URL is empty"],
      [
        "REDIS_URL lists 2 nodes; set REDIS_MODE=cluster for a Redis Cluster",
        "REDIS_URL lists 2 nodes; set REDIS_MODE=cluster for a Redis Cluster",
      ],
      [
        "REDIS_TLS_MIN_VERSION must be TLSv1.2 or TLSv1.3 (got hunter2)",
        "REDIS_TLS_MIN_VERSION must be TLSv1.2 or TLSv1.3",
      ],
      ['REDIS_MODE must be "standalone" or "cluster" (got "hunter2")', "REDIS_MODE is not valid"],
      ["something new that quotes hunter2", "the Redis configuration was rejected"],
    ];
    for (const [message, text] of cases)
      expect(redisConfigErrorText(new Error(message))).toBe(text);
    const enoent = Object.assign(new Error("ENOENT: no such file, open '/hunter2/ca.crt'"), {
      code: "ENOENT",
    });
    expect(redisConfigErrorText(enoent)).toBe(
      "the REDIS_CA_CERT_PATH file could not be read (ENOENT)",
    );
    expect(redisConfigErrorText("hunter2")).toBe("the Redis configuration was rejected");
  });
});

describe("planning legs", () => {
  const SECRET = "hunter2-s3cret";

  it("plans Postgres from DATABASE_URL without its credentials", () => {
    const planned = planPostgresLeg(
      `postgres://optio:${SECRET}@db.internal:6543/optio?sslmode=require`,
    );
    expect(planned).toEqual({
      name: "postgres",
      address: "db.internal:6543",
      leg: {
        name: "postgres",
        host: "db.internal",
        port: 6543,
        start: "postgres",
        options: { rejectUnauthorized: false },
      },
    });
    expect(JSON.stringify(planned)).not.toContain(SECRET);
  });

  it("reports Postgres without an sslmode as TLS off, and never probes it", () => {
    for (const query of ["", "?sslmode=disable", "?sslmode=allow"]) {
      const planned = planPostgresLeg(`postgres://optio:${SECRET}@db.internal/optio${query}`);
      expect(planned).toEqual({
        name: "postgres",
        address: "db.internal:5432",
        off: "no sslmode in DATABASE_URL that turns TLS on",
      });
    }
  });

  it("does not echo a DATABASE_URL it cannot parse, or a missing CA file's URL", () => {
    const bad = planPostgresLeg(`postgres://optio:${SECRET}@`);
    expect(bad).toEqual({
      name: "postgres",
      address: "(unknown)",
      invalid: "DATABASE_URL is not a URL",
    });
    const missingCa = planPostgresLeg(
      `postgres://optio:${SECRET}@db.internal/optio?sslmode=verify-full&sslrootcert=/nonexistent/ca.crt`,
    );
    expect(missingCa).toEqual({
      name: "postgres",
      address: "db.internal:5432",
      invalid: "the sslrootcert file could not be read (ENOENT)",
    });
    expect(JSON.stringify(missingCa)).not.toContain(SECRET);
  });

  it("plans a rediss:// URL as a TLS probe and a redis:// one as TLS off", () => {
    const tlsLeg = planRedisLegs([`rediss://default:${SECRET}@cache.internal:6380`], {
      minVersion: "TLSv1.3",
    });
    expect(tlsLeg).toEqual([
      {
        name: "redis",
        address: "cache.internal:6380",
        leg: {
          name: "redis",
          host: "cache.internal",
          port: 6380,
          start: "tls",
          options: { minVersion: "TLSv1.3" },
        },
      },
    ]);
    const plain = planRedisLegs([`redis://:${SECRET}@localhost`], undefined);
    expect(plain).toEqual([{ name: "redis", address: "localhost:6379", off: "redis:// URL" }]);
    expect(JSON.stringify([tlsLeg, plain])).not.toContain(SECRET);
  });

  it("probes every entry of a mixed REDIS_URL with TLS, as the API connects them", () => {
    // redis-config builds TLS options when any entry is rediss:// and gives
    // them to every cluster node.
    const planned = planRedisLegs(
      [`redis://:${SECRET}@a.internal:6379`, `rediss://:${SECRET}@b.internal:6380`],
      { minVersion: "TLSv1.3" },
    );
    expect(planned.map((p) => [p.address, "leg" in p ? p.leg.start : "off"])).toEqual([
      ["a.internal:6379", "tls"],
      ["b.internal:6380", "tls"],
    ]);
    expect(JSON.stringify(planned)).not.toContain(SECRET);
  });

  it("plans the Kubernetes API server from a kubeconfig server URL", () => {
    expect(legOf(planKubernetesLeg("https://10.96.0.1", {}))).toMatchObject({
      host: "10.96.0.1",
      port: 443,
      start: "tls",
    });
    expect(planKubernetesLeg("https://[fd00::1]:6443", {})).toMatchObject({
      address: "[fd00::1]:6443",
      leg: { host: "fd00::1", port: 6443 },
    });
    expect(planKubernetesLeg("http://localhost:8080", {})).toEqual({
      name: "kubernetes",
      address: "localhost:8080",
      off: "the cluster's server is not https",
    });
  });

  it("plans a host argument as host, host:port or an https URL, host and port only", () => {
    expect(planHostLeg("api.github.com")).toMatchObject({ address: "api.github.com:443" });
    expect(planHostLeg("gitlab.com:8443")).toMatchObject({ address: "gitlab.com:8443" });
    expect(planHostLeg("[::1]:8443")).toMatchObject({ address: "[::1]:8443" });
    const fromUrl = planHostLeg(`https://user:${SECRET}@example.com/path?token=${SECRET}`);
    expect(fromUrl).toMatchObject({ address: "example.com:443", leg: { options: {} } });
    expect(JSON.stringify(fromUrl)).not.toContain(SECRET);
    expect(planHostLeg("http://example.com")).toMatchObject({
      invalid: "only https:// URLs or host:port",
    });
    expect(planHostLeg("")).toMatchObject({ address: "(unknown)" });
  });
});
