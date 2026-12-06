# Post-Quantum TLS Readiness

Kubernetes v1.33 (April 2025) is the first release built on Go 1.24. Go 1.24's `crypto/tls` includes `X25519MLKEM768` as a default TLS 1.3 key share when `Config.CurvePreferences` is nil — which Kubernetes does not override. This means on K8s >= 1.33, every Go-based control plane component (API server, kubelet, controllers) negotiates hybrid post-quantum TLS automatically.

Optio pins **Kubernetes >= 1.33** as the minimum supported version (enforced by the Helm chart's `kubeVersion` constraint) so that the Optio API pod's communication with `kube-apiserver` is PQ-hybrid by default.

## PQ status by network leg

| Leg                            | Protocol                                | PQ Status                                    | Notes                                                                                          |
| ------------------------------ | --------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Optio API pod → kube-apiserver | TLS 1.3 (via `@kubernetes/client-node`) | **PQ-hybrid on K8s >= 1.33**                 | Go 1.24 enables X25519MLKEM768 automatically; the Node.js client connects to a Go-based server |
| Web browser → Optio Web UI     | TLS 1.3 (via ingress/load balancer)     | Depends on ingress controller and client     | Configure your ingress controller and TLS termination to support PQ key exchange               |
| Web browser → Optio API        | TLS 1.3 (via ingress/load balancer)     | Depends on ingress controller and client     | Same as above                                                                                  |
| Optio API → PostgreSQL         | TLS (optional, per connection string)   | Not PQ by default                            | Chart's PostgreSQL 16: P-384, classical; see [In-cluster PostgreSQL](#in-cluster-postgresql)   |
| Optio API → Redis              | TLS (optional, per connection string)   | **PQ-hybrid with the chart's Redis**         | Chart's Redis 7.4 on OpenSSL 3.5: X25519MLKEM768; see [In-cluster Redis](#in-cluster-redis)    |
| Agent pod → GitHub API         | TLS 1.3                                 | Depends on GitHub server support             | GitHub controls server-side TLS negotiation                                                    |
| kubelet → kube-apiserver       | mTLS 1.3                                | **PQ-hybrid on K8s >= 1.33**                 | Both sides are Go 1.24+ binaries                                                               |
| kube-apiserver → etcd          | mTLS 1.3                                | **PQ-hybrid if etcd is built with Go 1.24+** | etcd v3.6+ ships with Go 1.24                                                                  |

## In-cluster PostgreSQL

The chart's PostgreSQL 16 does its TLS 1.3 key exchange on the curve in `postgresql.tls.ecdhCurve` (PostgreSQL's `ssl_ecdh_curve`), by default `secp384r1` (P-384) instead of PostgreSQL's own default `prime256v1` (P-256). P-384 is still classical elliptic-curve Diffie-Hellman: it leaves P-256, but it is **not post-quantum** and does not protect traffic recorded today against a future quantum computer. PostgreSQL 16 takes exactly one curve there and refuses `X25519`, a list, or a hybrid name such as `X25519MLKEM768` (the server does not start); a hybrid group needs PostgreSQL 18.

An existing install gets the curve on `helm upgrade`: PostgreSQL restarts once on the same data, and every client (the API, migrations, the backup job) connects as before. `helm upgrade --reuse-values` keeps the old values and with them PostgreSQL's default curve; add `--set postgresql.tls.ecdhCurve=secp384r1`. To check:

```bash
kubectl exec -n optio deploy/optio-postgres -- sh -c \
  'echo | openssl s_client -starttls postgres -connect 127.0.0.1:5432 2>/dev/null | grep "Peer Temp Key"'
# Peer Temp Key: ECDH, secp384r1, 384 bits
```

## In-cluster Redis

Redis has no setting for TLS key-exchange groups; the OpenSSL it is linked to decides. The chart pins `redis:7.4.12-alpine3.22` by digest: Redis 7.4.12 on Alpine 3.22, whose OpenSSL 3.5 accepts the API's `X25519MLKEM768` key share, so this leg is hybrid. The same Redis on Alpine 3.21 (OpenSSL 3.3, the chart's image before) negotiates X25519. A client without ML-KEM (OpenSSL older than 3.5) still connects, on X25519 or a NIST curve. Upgrading and checking: [redis.md](redis.md#built-in-redis-image-and-tls-key-exchange). A managed or external Redis (`externalRedis.url`) negotiates whatever that service offers.

## Verification

`pq:smoke` (`apps/api/scripts/pq-smoke.ts`) handshakes with every TLS leg of the API's environment the way the API does and prints what each negotiated: Postgres (`DATABASE_URL`), Redis (`REDIS_URL`), the Kubernetes API server, and any hosts given as arguments.

```bash
# In the API pod: the legs of this deployment, plus two outside hosts
kubectl exec -n optio deploy/optio-api -- tsx scripts/pq-smoke.ts api.github.com gitlab.com

# From a checkout, against a managed database or cache before deploying on it
DATABASE_URL='postgres://…?sslmode=verify-full' REDIS_URL='rediss://…' \
  pnpm --filter @optio/api pq:smoke --require-hybrid
```

```
PQ TLS smoke test (Node v26.13.1, OpenSSL 3.5.9), hybrid required
  ✗ postgres    optio-postgres:5432        TLSv1.3  prime256v1  classical
  ✓ redis       optio-redis:6379           TLSv1.3  X25519MLKEM768  hybrid
  ✓ kubernetes  10.96.0.1:443              TLSv1.3  X25519MLKEM768  hybrid
```

Each line is a host and port (never a connection URL or a credential), the protocol, the key-exchange group, and `hybrid` or `classical`. A leg that does not use TLS (a `redis://` URL, a `DATABASE_URL` without an `sslmode`) prints `TLS off`: it is not counted as hybrid and not as a failure. The exit code is 1 when a leg could not be measured (unreachable, certificate not trusted, no answer within `--timeout=<ms>`, default 10000). With `--require-hybrid` it is also 1 when:

- a leg that used TLS negotiated a classical group, or one this Node cannot name (`group not reported by this Node`, verdict `unknown`: before Node 26, `getEphemeralKeyInfo()` is empty for a hybrid group, so run the check on the Node the API runs on);
- a leg configured for TLS did not get it (a Postgres that refuses TLS while `DATABASE_URL` asks for it prints `TLS required but not started`);
- no TLS handshake was measured at all (no legs, or only legs configured without TLS): a check that measured nothing has not passed.

When `REDIS_URL` mixes `redis://` and `rediss://` entries the API uses TLS for all of them, and so does the check. A setting it cannot use (a malformed `REDIS_URL`, a missing CA file) is one report line that names the setting and never quotes it. Each probe completes the handshake and closes the connection in order, so the server logs no failed handshake. It authenticates to nothing and writes nothing.

What keeps these legs from regressing in code is `apps/api/src/services/tls-defaults.test.ts`: it fails when the pinned Node stops negotiating `X25519MLKEM768` with itself, and when the TLS options built for Postgres (`parseSslConfig`) or Redis (`redisTlsOptions`), or the options `db/client.ts` and `redis-config.ts` construct their clients with, gain an `ecdhCurve`, `ciphers` or `maxVersion`. It does not see a Postgres or Redis client constructed somewhere else with its own TLS options, and neither does `pq:smoke`, which connects with the same built options: new TLS clients belong in those two modules.

The check by hand, for the Kubernetes leg alone:

From inside the Optio API pod on a K8s 1.33+ cluster:

```bash
kubectl exec deploy/optio-api -- node -e '
const https = require("https");
const fs = require("fs");
const req = https.get({
  hostname: "kubernetes.default.svc",
  port: 443,
  path: "/version",
  ca: fs.readFileSync("/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"),
  headers: { Authorization: "Bearer " + fs.readFileSync("/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8") },
}, (res) => {
  console.log("TLS group:", res.socket.getEphemeralKeyInfo?.()?.name);
  res.on("data", () => {});
});
req.on("error", console.error);
'
# Expected on K8s 1.33+: TLS group: x25519_mlkem768
```

## References

- [Kubernetes Blog: Post-Quantum Cryptography in Kubernetes](https://kubernetes.io/blog/2025/07/18/pqc-in-k8s/)
- [Go 1.24 release notes — crypto/tls](https://go.dev/doc/go1.24#cryptotls)
