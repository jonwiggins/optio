/**
 * Post-quantum TLS smoke test: which key-exchange group does each TLS leg of
 * this API's environment negotiate?
 *
 *   pnpm --filter @optio/api pq:smoke                       # report
 *   pnpm --filter @optio/api pq:smoke --require-hybrid      # fail on a classical leg
 *   pnpm --filter @optio/api pq:smoke api.github.com gitlab.com:443
 *   kubectl exec -n optio deploy/optio-api -- tsx scripts/pq-smoke.ts   # in the API pod
 *
 * It reads the environment the API server reads and connects the way the
 * server does (same TLS options, nothing added):
 *
 *  - Postgres: `DATABASE_URL` (SSLRequest, then TLS, when its `sslmode`
 *    turns TLS on);
 *  - Redis: every `REDIS_URL` entry that is `rediss://` (`REDIS_TLS_*`,
 *    `REDIS_CA_CERT_PATH`);
 *  - the Kubernetes API server of the default kubeconfig or the pod's
 *    service account, when there is one;
 *  - any `host`, `host:port` or `https://` URL given as an argument.
 *
 * Each leg prints its host and port, the protocol, the negotiated group and
 * `hybrid` (X25519MLKEM768 or a sibling) or `classical`. A leg configured
 * without TLS is reported as `TLS off`: it is neither hybrid nor a failure.
 * Credentials and connection URLs are never printed, in errors either: a
 * setting that cannot be used is named, never quoted.
 *
 * Exit code 1 when a leg could not be measured, or, with `--require-hybrid`,
 * when a leg that used TLS negotiated a classical group or a leg configured
 * for TLS did not get it (Postgres refusing the SSLRequest), or no leg used
 * TLS at all (nothing was measured). A handshake whose group this Node
 * cannot name (TLS 1.3 on a Node older than 26) is `unknown`, which is not
 * hybrid. `--timeout=<ms>` bounds each leg (default 10000). A probed
 * connection completes its handshake and is closed in order, so the server
 * logs no failed handshake. No authentication is attempted and
 * nothing is written anywhere.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { KubeConfig } from "@kubernetes/client-node";
import {
  describeResult,
  fileErrorCode,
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
} from "../src/services/tls-probe.js";

function usage(): never {
  console.log("usage: pq:smoke [--require-hybrid] [--timeout=<ms>] [host[:port] ...]");
  process.exit(2);
}

const args = process.argv.slice(2);
let requireHybrid = false;
let timeoutMs = 10_000;
const hosts: string[] = [];
for (const arg of args) {
  if (arg === "--require-hybrid") requireHybrid = true;
  else if (arg.startsWith("--timeout=")) {
    timeoutMs = Number(arg.slice("--timeout=".length));
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) usage();
  } else if (arg.startsWith("-")) usage();
  else hosts.push(arg);
}

/** The cluster the container runtime would talk to (`KubeConfig.loadFromDefault`), if any. */
function kubernetesLeg(): PlannedLeg | null {
  try {
    const kc = new KubeConfig();
    kc.loadFromDefault();
    const cluster = kc.getCurrentCluster();
    // With no kubeconfig and no service account the library invents this one.
    if (!cluster || (cluster.name === "cluster" && cluster.server === "http://localhost:8080")) {
      return null;
    }
    const ca = cluster.caData
      ? Buffer.from(cluster.caData, "base64")
      : cluster.caFile
        ? readFileSync(cluster.caFile)
        : undefined;
    // Verified as the Kubernetes client verifies it: against the cluster's CA,
    // unless the kubeconfig says insecure-skip-tls-verify.
    return planKubernetesLeg(cluster.server, {
      ...(ca ? { ca } : {}),
      rejectUnauthorized: !cluster.skipTLSVerify,
    });
  } catch (err) {
    // A YAML error quotes the lines around it, which can hold a token.
    const code = fileErrorCode(err);
    return {
      name: "kubernetes",
      address: "(unknown)",
      invalid: `the kubeconfig or its CA file could not be read${code ? ` (${code})` : ""}`,
    };
  }
}

/**
 * The Redis legs of this environment. `redis-config.ts` validates the
 * environment when it loads and throws on one it cannot use, so it is loaded
 * here, where that becomes a report line instead of a stack trace.
 */
async function redisLegs(): Promise<PlannedLeg[]> {
  try {
    const config = await import("../src/services/redis-config.js");
    return planRedisLegs(config.redisConnectionUrls, config.redisTlsOptions);
  } catch (err) {
    return [{ name: "redis", address: "(unknown)", invalid: redisConfigErrorText(err) }];
  }
}

async function main() {
  console.log(
    `PQ TLS smoke test (Node ${process.version}, OpenSSL ${process.versions.openssl})` +
      (requireHybrid ? ", hybrid required" : ""),
  );

  const planned: PlannedLeg[] = [];
  const skipped: string[] = [];
  if (process.env.DATABASE_URL !== undefined) {
    planned.push(planPostgresLeg(process.env.DATABASE_URL));
  } else skipped.push("postgres (DATABASE_URL is not set)");
  if (process.env.REDIS_URL !== undefined) planned.push(...(await redisLegs()));
  else skipped.push("redis (REDIS_URL is not set)");
  const kube = kubernetesLeg();
  if (kube) planned.push(kube);
  else skipped.push("kubernetes (no kubeconfig or service account)");
  planned.push(...hosts.map(planHostLeg));

  const results = await Promise.all(
    planned.map(async (p): Promise<LegResult> => {
      if ("off" in p) return { status: "off", reason: p.off };
      if ("invalid" in p) return { status: "error", error: p.invalid };
      return probeTlsLeg(p.leg, timeoutMs);
    }),
  );

  const nameWidth = Math.max(...planned.map((p) => p.name.length), 4);
  const addressWidth = Math.max(...planned.map((p) => p.address.length), 4);
  const count = { hybrid: 0, classical: 0, unknown: 0, off: 0, refused: 0, error: 0 };
  let failed = 0;
  planned.forEach((p, i) => {
    const r = results[i]!;
    const kind = r.status === "tls" ? r.verdict : r.status;
    count[kind]++;
    const fails = legFails(r, requireHybrid);
    if (fails) failed++;
    const mark = fails ? "✗" : kind === "hybrid" ? "✓" : "·";
    console.log(
      `  ${mark} ${p.name.padEnd(nameWidth)}  ${p.address.padEnd(addressWidth)}  ${describeResult(r)}`,
    );
  });
  for (const s of skipped) console.log(`  · not checked: ${s}`);

  console.log(
    `\n${count.hybrid} hybrid, ${count.classical} classical, ` +
      (count.unknown ? `${count.unknown} with an unidentified group, ` : "") +
      `${count.off} without TLS, ` +
      (count.refused ? `${count.refused} refused TLS, ` : "") +
      `${count.error} not measured`,
  );
  if (failed) console.log(`${failed} leg(s) FAILED`);
  const empty = requireHybrid && nothingMeasured(results);
  if (empty) {
    console.log("FAILED: no TLS handshake was measured, so --require-hybrid has nothing to pass");
  }
  process.exit(failed || empty ? 1 : 0);
}

main().catch((err) => {
  // Not the message: an error nobody planned for may quote what it choked on.
  console.error(`pq:smoke failed (${err instanceof Error ? err.name : "error"})`);
  process.exit(1);
});
