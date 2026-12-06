import net from "node:net";
import tls from "node:tls";
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, beforeAll } from "vitest";
import { Agent, request } from "undici";

vi.mock("../logger.js", () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));
vi.mock("../telemetry/metrics.js", () => ({ recordTlsHandshake: vi.fn() }));

import { logger } from "../logger.js";
import { recordTlsHandshake } from "../telemetry/metrics.js";
import {
  classifyLeg,
  groupLabel,
  initTlsObservability,
  logTlsStackInfo,
  protocolLabel,
  redisTlsPorts,
  stopTlsObservability,
} from "./tls-observability.js";
import {
  startLoopbackPostgres,
  startLoopbackSilent,
  startLoopbackTls,
  trustLoopbackTls,
  type LoopbackServer,
} from "../test-utils/loopback-tls.js";

const recorded = vi.mocked(recordTlsHandshake);
const info = vi.mocked(logger.info);

/** Handshake with `port` the way ioredis and node-fetch do (TLS from the first byte), then close. */
function connectTls(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: "127.0.0.1", port, ...trustLoopbackTls() }, () => {
      socket.end();
      // Our listener runs after the caller's own secureConnect callback.
      setImmediate(resolve);
    });
    socket.on("error", reject);
  });
}

describe("tls-observability", () => {
  let classical: LoopbackServer;
  let hybrid: LoopbackServer;

  beforeAll(async () => {
    classical = await startLoopbackTls({ ecdhCurve: "prime256v1" });
    hybrid = await startLoopbackTls({ ecdhCurve: "X25519MLKEM768" });
  });
  afterAll(async () => {
    await classical.close();
    await hybrid.close();
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    stopTlsObservability();
  });

  it("logs Node version, OpenSSL version, and PQ readiness", () => {
    logTlsStackInfo();
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeVersion: process.version,
        opensslVersion: process.versions.openssl,
        pqReady: expect.any(Boolean),
      }),
      "TLS stack",
    );
  });

  it("labels a classical and a hybrid server by leg, protocol and group", async () => {
    initTlsObservability({ kubernetes: null, redisPorts: [classical.port] });
    await connectTls(classical.port);
    await connectTls(hybrid.port);

    expect(recorded.mock.calls).toEqual([
      ["redis", "TLSv1.3", "prime256v1"],
      ["https", "TLSv1.3", "X25519MLKEM768"],
    ]);
    expect(info).toHaveBeenCalledWith(
      { leg: "redis", protocol: "TLSv1.3", group: "prime256v1", hybrid: false },
      "TLS key exchange on a leg",
    );
    expect(info).toHaveBeenCalledWith(
      { leg: "https", protocol: "TLSv1.3", group: "X25519MLKEM768", hybrid: true },
      "TLS key exchange on a leg",
    );
  });

  it("names the Kubernetes API server by its address and port", async () => {
    initTlsObservability({
      kubernetes: { host: "127.0.0.1", port: hybrid.port },
      redisPorts: [],
    });
    await connectTls(hybrid.port);
    await connectTls(classical.port);
    expect(recorded.mock.calls).toEqual([
      ["kubernetes", "TLSv1.3", "X25519MLKEM768"],
      ["https", "TLSv1.3", "prime256v1"],
    ]);
  });

  it("never lets an observer error reach the connection or the process", async () => {
    initTlsObservability({ kubernetes: null, redisPorts: [] });
    recorded.mockImplementationOnce(() => {
      throw new Error("metrics broke");
    });
    // Without the guard the throw escapes the socket's secureConnect emit:
    // an uncaught exception, which the API's handler turns into an exit.
    const uncaught = vi.fn();
    process.prependListener("uncaughtException", uncaught);
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = tls.connect(
          { host: "127.0.0.1", port: classical.port, ...trustLoopbackTls() },
          () => {
            setImmediate(() => {
              // Still open and usable after the observer threw.
              expect(socket.destroyed).toBe(false);
              socket.end("ping", () => resolve());
            });
          },
        );
        socket.on("error", reject);
      });
      await new Promise((r) => setImmediate(r));
    } finally {
      process.removeListener("uncaughtException", uncaught);
    }
    expect(recorded).toHaveBeenCalledTimes(1);
    expect(uncaught).not.toHaveBeenCalled();
    // The next connection is observed as usual.
    await connectTls(classical.port);
    expect(recorded).toHaveBeenCalledTimes(2);
  });

  it("counts every connection but logs a leg's group once", async () => {
    initTlsObservability({ kubernetes: null, redisPorts: [] });
    await connectTls(classical.port);
    await connectTls(classical.port);
    await connectTls(classical.port);
    expect(recorded).toHaveBeenCalledTimes(3);
    expect(info.mock.calls.filter((c) => c[1] === "TLS key exchange on a leg")).toHaveLength(1);
  });

  it("sees undici's connections (fetch) on the same channel", async () => {
    initTlsObservability({ kubernetes: null, redisPorts: [] });
    const dispatcher = new Agent({ connect: trustLoopbackTls() });
    const controller = new AbortController();
    // The loopback server speaks no HTTP: the handshake is all this waits for.
    const pending = request(`https://127.0.0.1:${hybrid.port}/`, {
      dispatcher,
      signal: controller.signal,
    }).catch(() => undefined);
    await vi.waitFor(() => expect(recorded).toHaveBeenCalled());
    controller.abort();
    await pending;
    await dispatcher.destroy();
    expect(recorded.mock.calls).toEqual([["https", "TLSv1.3", "X25519MLKEM768"]]);
  });

  it("records nothing for a plain socket or a Postgres-style TLS upgrade", async () => {
    initTlsObservability({ kubernetes: null, redisPorts: [] });
    const silent = await startLoopbackSilent();
    const pg = await startLoopbackPostgres("S", { ecdhCurve: "prime256v1" });
    try {
      await new Promise<void>((resolve, reject) => {
        const s = net.connect(silent.port, "127.0.0.1", () => {
          s.destroy();
          resolve();
        });
        s.on("error", reject);
      });
      // What postgres.js does: SSLRequest on a plain socket, then tls.connect({ socket }).
      await new Promise<void>((resolve, reject) => {
        const raw = net.connect(pg.port, "127.0.0.1", () => {
          const req = Buffer.alloc(8);
          req.writeUInt32BE(8, 0);
          req.writeUInt32BE(80877103, 4);
          raw.write(req);
          raw.once("data", () => {
            const secure = tls.connect({ socket: raw, ...trustLoopbackTls() }, () => {
              expect(secure.getEphemeralKeyInfo()).toMatchObject({ name: "prime256v1" });
              secure.end();
              setImmediate(resolve);
            });
            secure.on("error", reject);
          });
        });
        raw.on("error", reject);
      });
    } finally {
      await silent.close();
      await pg.close();
    }
    expect(recorded).not.toHaveBeenCalled();
  });

  it("records no address, port or host: only the fixed label names", async () => {
    initTlsObservability({
      kubernetes: { host: "127.0.0.1", port: classical.port },
      redisPorts: [hybrid.port],
    });
    await connectTls(classical.port);
    await connectTls(hybrid.port);
    const recordedText = JSON.stringify([recorded.mock.calls, info.mock.calls]);
    for (const leak of ["127.0.0.1", "localhost", "idp.example.test", String(classical.port)]) {
      expect(recordedText).not.toContain(leak);
    }
    expect(recordedText).not.toContain(String(hybrid.port));
    for (const [fields] of info.mock.calls) {
      expect(Object.keys(fields as object).sort()).toEqual(["group", "hybrid", "leg", "protocol"]);
    }
  });

  it("keeps the group and protocol labels to a fixed set", () => {
    const groups = new Set(
      [
        "X25519MLKEM768",
        "x25519mlkem768",
        "secp384r1",
        "X25519",
        "brainpoolP512r1",
        "MLKEM1024",
        "api.github.com",
        "a".repeat(500),
        "",
        undefined,
        null,
      ].map(groupLabel),
    );
    expect([...groups].sort()).toEqual(
      ["X25519", "X25519MLKEM768", "other", "secp384r1", "unknown"].sort(),
    );
    expect(
      new Set(["TLSv1.3", "TLSv1.2", "TLSv1.1", "SSLv3", "", null].map(protocolLabel)),
    ).toEqual(new Set(["TLSv1.3", "TLSv1.2", "other"]));
  });

  it("names legs by endpoint, and never a shared HTTPS port by host name alone", () => {
    const byAddress = { kubernetes: { host: "10.96.0.1", port: 443 }, redisPorts: [6379] };
    expect(classifyLeg("10.96.0.1", 443, byAddress)).toBe("kubernetes");
    expect(classifyLeg("::ffff:10.96.0.1", 443, byAddress)).toBe("kubernetes");
    expect(classifyLeg("140.82.112.6", 443, byAddress)).toBe("https");
    expect(classifyLeg("10.0.0.7", 6379, byAddress)).toBe("redis");
    const byName = (port: number) => ({
      kubernetes: { host: "k8s.example", port },
      redisPorts: [],
    });
    expect(classifyLeg("192.0.2.1", 6443, byName(6443))).toBe("kubernetes");
    expect(classifyLeg("192.0.2.1", 443, byName(443))).toBe("https");
    expect(redisTlsPorts(["rediss://:pw@a:6380", "rediss://b"], true)).toEqual([6380, 6379]);
    expect(redisTlsPorts(["redis://a:6380"], false)).toEqual([]);
  });
});
