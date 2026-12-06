import diagnosticsChannel from "node:diagnostics_channel";
import net from "node:net";
import tls from "node:tls";
import { KubeConfig } from "@kubernetes/client-node";
import { logger } from "../logger.js";
import { recordTlsHandshake } from "../telemetry/metrics.js";
import { isHybridGroup } from "./tls-probe.js";

/**
 * Log the TLS stack info at API startup: Node version, OpenSSL version,
 * and whether the OpenSSL version supports post-quantum key exchange.
 */
export function logTlsStackInfo(): void {
  const opensslVersion = process.versions.openssl ?? "unknown";
  // OpenSSL >= 3.5.0 ships X25519MLKEM768 by default
  const pqReady = compareVersions(opensslVersion, "3.5.0") >= 0;

  logger.info(
    {
      nodeVersion: process.version,
      opensslVersion,
      pqReady,
    },
    "TLS stack",
  );
}

/**
 * Which TLS leg of the API a connection is (docs/pq-readiness.md, "Watching
 * it in production"). `https` is every other TLS peer: undici / `fetch`,
 * `node:https`, LDAPS. Postgres is absent: postgres.js starts TLS on a socket it
 * already opened (the SSLRequest upgrade), which Node announces on no
 * channel, so that leg is left to `pq:smoke`.
 */
export type TlsLegName = "kubernetes" | "redis" | "https";

/** What a connection is compared with to name its leg. Ports and an address only. */
export interface TlsLegEndpoints {
  /** The Kubernetes API server the API talks to, or null when there is none. */
  kubernetes: { host: string; port: number } | null;
  /** The ports of the `REDIS_URL` entries when Redis uses TLS, else empty. */
  redisPorts: readonly number[];
}

/**
 * Group names a label may carry: the ones OpenSSL 3.5 negotiates by default
 * or on request. Anything else is `other`; a handshake that names none (a
 * TLS 1.2 RSA exchange, a Node too old to name a hybrid) is `unknown`.
 */
const KNOWN_GROUPS = new Map(
  [
    "X25519MLKEM768",
    "SecP256r1MLKEM768",
    "SecP384r1MLKEM1024",
    "X25519",
    "X448",
    "prime256v1",
    "secp384r1",
    "secp521r1",
    "ffdhe2048",
    "ffdhe3072",
    "ffdhe4096",
    "ffdhe6144",
    "ffdhe8192",
  ].map((g) => [g.toLowerCase(), g] as const),
);

/** The `group` label for a negotiated group name: one of a fixed set. */
export function groupLabel(name: string | null | undefined): string {
  if (!name) return "unknown";
  return KNOWN_GROUPS.get(name.toLowerCase()) ?? "other";
}

/** The `protocol` label for `getProtocol()`: one of a fixed set. */
export function protocolLabel(protocol: string | null | undefined): string {
  return protocol === "TLSv1.3" || protocol === "TLSv1.2" ? protocol : "other";
}

function bareAddress(address: string): string {
  const a = address.replace(/^\[|\]$/g, "").toLowerCase();
  return a.startsWith("::ffff:") && net.isIPv4(a.slice(7)) ? a.slice(7) : a;
}

/**
 * The leg of a connection to `remoteAddress:remotePort`. The Kubernetes API
 * server is recognised by its address and port when the kubeconfig names it
 * by address (in a pod it does: `KUBERNETES_SERVICE_HOST`), and by its port
 * alone when it names a host, unless that port is 443, which every HTTPS
 * peer shares (such a server is counted under `https`).
 * Redis is recognised by the port of a `REDIS_URL` entry: a Redis Cluster
 * node announced on another port, or reached through `REDIS_CLUSTER_NAT_MAP`
 * at another port, is counted under `https`. Everything else is `https`.
 */
export function classifyLeg(
  remoteAddress: string | undefined,
  remotePort: number | undefined,
  endpoints: TlsLegEndpoints,
): TlsLegName {
  const kube = endpoints.kubernetes;
  if (kube && remotePort === kube.port) {
    const byAddress = net.isIP(kube.host) !== 0;
    if (
      byAddress ? !!remoteAddress && bareAddress(remoteAddress) === kube.host : kube.port !== 443
    ) {
      return "kubernetes";
    }
  }
  if (remotePort !== undefined && endpoints.redisPorts.includes(remotePort)) return "redis";
  return "https";
}

/**
 * The Kubernetes API server of `KubeConfig.loadFromDefault()`, what the
 * container runtime and `pq:smoke` use, as host and port; null when there is
 * none or the kubeconfig can't be read. Only compared with, never recorded.
 */
export function kubernetesEndpoint(): TlsLegEndpoints["kubernetes"] {
  try {
    const kc = new KubeConfig();
    kc.loadFromDefault();
    const cluster = kc.getCurrentCluster();
    // With no kubeconfig and no service account the library invents this one.
    if (!cluster || (cluster.name === "cluster" && cluster.server === "http://localhost:8080")) {
      return null;
    }
    const url = new URL(cluster.server);
    if (url.protocol !== "https:") return null;
    return { host: bareAddress(url.hostname), port: Number(url.port) || 443 };
  } catch {
    return null;
  }
}

/** The ports of `urls` (`REDIS_URL` entries) when Redis uses TLS. */
export function redisTlsPorts(urls: readonly string[], tlsEnabled: boolean): number[] {
  if (!tlsEnabled) return [];
  const ports = new Set<number>();
  for (const u of urls) {
    try {
      ports.add(Number(new URL(u).port) || 6379);
    } catch {
      // redis-config.ts refuses such a URL at boot.
    }
  }
  return [...ports];
}

let endpoints: TlsLegEndpoints = { kubernetes: null, redisPorts: [] };
let subscribed = false;
const logged = new Set<string>();

function onSecureConnect(this: tls.TLSSocket): void {
  try {
    const leg = classifyLeg(this.remoteAddress, this.remotePort, endpoints);
    const protocol = protocolLabel(this.getProtocol());
    const group = groupLabel((this.getEphemeralKeyInfo() as { name?: string } | null)?.name);
    recordTlsHandshake(leg, protocol, group);
    const key = `${leg} ${protocol} ${group}`;
    if (!logged.has(key)) {
      // Bounded by legs × protocols × groups: a line the first time each is seen.
      logged.add(key);
      logger.info(
        { leg, protocol, group, hybrid: isHybridGroup(group) },
        "TLS key exchange on a leg",
      );
    }
  } catch {
    // Observing a connection never breaks it.
  }
}

function onClientSocket(message: unknown): void {
  const socket = (message as { socket?: unknown } | null)?.socket;
  // TLS from the first byte only: a plain socket (Postgres before its
  // upgrade, `redis://`) is not a TLS leg.
  if (socket instanceof tls.TLSSocket) socket.once("secureConnect", onSecureConnect);
}

/**
 * Watch the TLS connections the API opens: Node publishes every client
 * socket on `net.client.socket`, and for one that is TLS from its first
 * byte (Redis over `rediss://`, the Kubernetes client, undici / `fetch`)
 * this reads the negotiated protocol and group once, when its handshake
 * completes. Each is counted in `optio_tls_handshakes_total{leg,protocol,group}`
 * and logged at info the first time a leg shows a protocol and group. No
 * host, address, port or URL is recorded: the leg name is all.
 */
export function initTlsObservability(legEndpoints: TlsLegEndpoints): void {
  endpoints = legEndpoints;
  if (subscribed) return;
  subscribed = true;
  diagnosticsChannel.subscribe("net.client.socket", onClientSocket);
}

/** Stop watching and forget what was logged (tests). */
export function stopTlsObservability(): void {
  if (subscribed) diagnosticsChannel.unsubscribe("net.client.socket", onClientSocket);
  subscribed = false;
  logged.clear();
}

/**
 * Compare two semver-like version strings (e.g. "3.5.0" vs "3.4.1").
 * Returns negative if a < b, 0 if equal, positive if a > b.
 */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na !== nb) return na - nb;
  }
  return 0;
}
