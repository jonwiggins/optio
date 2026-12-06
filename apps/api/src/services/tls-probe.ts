/**
 * Measures which TLS key-exchange group a connection negotiates: the engine
 * of `scripts/pq-smoke.ts` (`pnpm --filter @optio/api pq:smoke`).
 *
 * A leg is one TLS connection the API makes (Postgres, Redis, the Kubernetes
 * API, any `host:port`). Planning a leg turns a connection URL into the
 * address to print and the TLS options to connect with; the address is host
 * and port only, so a URL's credentials never reach the output. Probing a
 * leg handshakes and reports the protocol and the group, and whether the
 * group is a hybrid post-quantum one (X25519MLKEM768 and its siblings). A
 * leg that does not use TLS is reported as that, never as a pass.
 *
 * Only `node:net` / `node:tls`; every probe ends by its deadline.
 */
import net from "node:net";
import tls from "node:tls";
import { parseSslConfig } from "../db/ssl.js";

/**
 * TLS options a leg adds to Node's defaults (a CA, verification, a version
 * floor): the part `TlsOptions` (what `parseSslConfig` returns) and
 * `ConnectionOptions` (what ioredis takes) share. The whole object is handed
 * to `tls.connect`, so whatever the API's builders put in it is measured.
 */
type LegTlsOptions = tls.SecureContextOptions &
  tls.CommonConnectionOptions &
  Pick<tls.ConnectionOptions, "checkServerIdentity">;

export interface TlsLeg {
  /** What the leg is, for the report: `postgres`, `redis`, `kubernetes`, `host`. */
  name: string;
  host: string;
  port: number;
  /**
   * `tls`: TLS from the first byte. `postgres`: the server is asked with an
   * SSLRequest first and may refuse.
   */
  start: "tls" | "postgres";
  options: LegTlsOptions;
}

/** A leg to probe, or one that is known not to use TLS and why. */
export type PlannedLeg =
  | { name: string; address: string; leg: TlsLeg }
  | { name: string; address: string; off: string }
  | { name: string; address: string; invalid: string };

export type LegResult =
  | { status: "tls"; protocol: string; group: string | null; hybrid: boolean }
  /** Configured without TLS: nothing to measure, nothing expected. */
  | { status: "off"; reason: string }
  /** Configured for TLS, but the server would not start it. */
  | { status: "refused"; reason: string }
  | { status: "error"; error: string };

/**
 * Whether a result fails the run. A leg that could not be measured always
 * does. With `requireHybrid`, so does a leg that used TLS with a classical
 * group and one that is configured for TLS and did not get it; a leg
 * configured without TLS never fails (and never counts as hybrid).
 */
export function legFails(result: LegResult, requireHybrid: boolean): boolean {
  if (result.status === "error") return true;
  if (result.status === "refused") return requireHybrid;
  return result.status === "tls" && !result.hybrid && requireHybrid;
}

/**
 * The hybrid groups OpenSSL 3.5 can negotiate: a classical exchange and
 * ML-KEM combined, secure while either half holds. Anything else, a pure
 * ML-KEM group included, is not a hybrid.
 */
export function isHybridGroup(group: string | null | undefined): boolean {
  return !!group && /^(X25519MLKEM768|SecP256r1MLKEM768|SecP384r1MLKEM1024)$/i.test(group);
}

/** `host:port`, IPv6 in brackets. */
function formatAddress(host: string, port: number): string {
  return `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
}

function urlHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

/**
 * The Postgres leg as `db/client.ts` connects it: `parseSslConfig` decides
 * whether TLS is used and with which options.
 */
export function planPostgresLeg(databaseUrl: string): PlannedLeg {
  const name = "postgres";
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return { name, address: "(unknown)", invalid: "DATABASE_URL is not a URL" };
  }
  const host = urlHost(url);
  const port = url.port ? Number(url.port) : 5432;
  const address = formatAddress(host, port);
  let options: LegTlsOptions | undefined;
  try {
    options = parseSslConfig(databaseUrl);
  } catch (err) {
    return {
      name,
      address,
      invalid: `the sslrootcert file could not be read (${fileErrorCode(err) ?? "error"})`,
    };
  }
  if (!options) return { name, address, off: "no sslmode in DATABASE_URL that turns TLS on" };
  return { name, address, leg: { name, host, port, start: "postgres", options } };
}

/**
 * The Redis legs as `redis-config.ts` connects them: one per `REDIS_URL`
 * entry, with the module's TLS options. One `rediss://` entry turns TLS on
 * for every entry (the options go to each cluster node alike), so a
 * `redis://` entry next to it is probed with TLS too.
 */
export function planRedisLegs(
  urls: readonly string[],
  tlsOptions: LegTlsOptions | undefined,
): PlannedLeg[] {
  const name = "redis";
  const tlsOn = tlsOptions !== undefined || urls.some((raw) => /^rediss:/i.test(raw.trim()));
  return urls.map((raw): PlannedLeg => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { name, address: "(unknown)", invalid: "REDIS_URL entry is not a URL" };
    }
    const host = urlHost(url);
    const port = url.port ? Number(url.port) : 6379;
    const address = formatAddress(host, port);
    if (!tlsOn) return { name, address, off: "redis:// URL" };
    return { name, address, leg: { name, host, port, start: "tls", options: tlsOptions ?? {} } };
  });
}

/** The Kubernetes API server of a kubeconfig cluster entry (`https://host[:port]`). */
export function planKubernetesLeg(server: string, options: LegTlsOptions): PlannedLeg {
  const name = "kubernetes";
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return { name, address: "(unknown)", invalid: "the cluster's server is not a URL" };
  }
  const host = urlHost(url);
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const address = formatAddress(host, port);
  if (url.protocol !== "https:") return { name, address, off: "the cluster's server is not https" };
  return { name, address, leg: { name, host, port, start: "tls", options } };
}

/**
 * A host given on the command line: `host`, `host:port`, `[v6]:port`, or an
 * `https://` URL (only its host and port are used). Port 443 by default.
 */
export function planHostLeg(arg: string): PlannedLeg {
  const name = "host";
  let url: URL;
  try {
    url = new URL(arg.includes("://") ? arg : `https://${arg}`);
  } catch {
    return { name, address: "(unknown)", invalid: "not a host, host:port or https:// URL" };
  }
  const host = urlHost(url);
  if (!host) return { name, address: "(unknown)", invalid: "no host" };
  if (url.protocol !== "https:") {
    return { name, address: host, invalid: "only https:// URLs or host:port" };
  }
  const port = url.port ? Number(url.port) : 443;
  return {
    name,
    address: formatAddress(host, port),
    leg: { name, host, port, start: "tls", options: {} },
  };
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0];
}

/** `ENOENT`, `EACCES`, … of a failed file read; nothing else of the error. */
export function fileErrorCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^E[A-Z]+$/.test(code) ? code : null;
}

/**
 * Why `redis-config.ts` refused the environment, in words that are safe to
 * print. Its own messages can quote the value they reject, and a rejected
 * `REDIS_URL` is quoted with only part of its password masked, so nothing of
 * a message is passed through except text known to hold no value.
 */
export function redisConfigErrorText(err: unknown): string {
  const code = fileErrorCode(err);
  if (code) return `the REDIS_CA_CERT_PATH file could not be read (${code})`;
  const message = err instanceof Error ? err.message : "";
  if (message === "REDIS_URL is empty") return message;
  const nodes = /^REDIS_URL lists (\d+) nodes;/.exec(message);
  if (nodes) {
    return `REDIS_URL lists ${nodes[1]} nodes; set REDIS_MODE=cluster for a Redis Cluster`;
  }
  if (message.startsWith("REDIS_URL entry")) {
    return "a REDIS_URL entry is not a redis:// or rediss:// URL";
  }
  if (message.startsWith("REDIS_TLS_MIN_VERSION must be")) {
    return "REDIS_TLS_MIN_VERSION must be TLSv1.2 or TLSv1.3";
  }
  const variable = /^(REDIS_MODE|OPTIO_QUEUE_PREFIX|REDIS_CLUSTER_NAT_MAP) /.exec(message);
  if (variable) return `${variable[1]} is not valid`;
  return "the Redis configuration was rejected";
}

/**
 * The key-exchange group of a finished handshake, or null when there was no
 * ephemeral exchange (static RSA under TLS 1.2).
 */
export function negotiatedGroup(socket: tls.TLSSocket): string | null {
  const info = socket.getEphemeralKeyInfo();
  return info && "name" in info && typeof info.name === "string" ? info.name : null;
}

/** Postgres `SSLRequest`: length 8, code 80877103. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);

/**
 * Connect, handshake, report, close. Never rejects, and settles within
 * `timeoutMs` whatever the peer does.
 */
export function probeTlsLeg(leg: TlsLeg, timeoutMs: number): Promise<LegResult> {
  return new Promise((resolve) => {
    let settled = false;
    let secure: tls.TLSSocket | undefined;
    const tcp = net.connect({ host: leg.host, port: leg.port });

    const finish = (result: LegResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      secure?.destroy();
      tcp.destroy();
      resolve(result);
    };
    const deadline = setTimeout(
      () => finish({ status: "error", error: `timed out after ${timeoutMs}ms` }),
      timeoutMs,
    );
    const fail = (err: unknown) => finish({ status: "error", error: errorText(err) });

    const handshake = () => {
      tcp.removeAllListeners("data");
      tcp.removeAllListeners("close");
      try {
        secure = tls.connect({
          socket: tcp,
          // What tls.connect derives from `host` when it opens the socket itself.
          servername: net.isIP(leg.host) ? undefined : leg.host,
          ...leg.options,
        });
      } catch (err) {
        fail(err);
        return;
      }
      secure.once("error", fail);
      secure.once("close", () => fail(new Error("closed during the TLS handshake")));
      secure.once("secureConnect", () => {
        const group = negotiatedGroup(secure!);
        finish({
          status: "tls",
          protocol: secure!.getProtocol() ?? "unknown",
          group,
          hybrid: isHybridGroup(group),
        });
      });
    };

    tcp.once("error", fail);
    tcp.once("close", () => fail(new Error("closed before TLS started")));
    tcp.once("connect", () => {
      if (leg.start === "tls") {
        handshake();
        return;
      }
      tcp.once("data", (reply: Buffer) => {
        const answer = String.fromCharCode(reply[0] ?? 0);
        if (answer === "S") handshake();
        else if (answer === "N") {
          // Only planned when DATABASE_URL turns TLS on: the API could not connect.
          finish({ status: "refused", reason: "the server refused the SSLRequest" });
        } else fail(new Error("unexpected reply to the Postgres SSLRequest"));
      });
      tcp.write(SSL_REQUEST);
    });
  });
}

/** One report line: `name  host:port  what was negotiated`. */
export function describeResult(result: LegResult): string {
  if (result.status === "off") return `TLS off (${result.reason})`;
  if (result.status === "refused") return `TLS required but not started (${result.reason})`;
  if (result.status === "error") return `error: ${result.error}`;
  const group = result.group ?? "no ephemeral key exchange";
  return `${result.protocol}  ${group}  ${result.hybrid ? "hybrid" : "classical"}`;
}
