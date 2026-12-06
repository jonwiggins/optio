# Post-Quantum TLS Readiness

Kubernetes v1.33 (April 2025) is the first release built on Go 1.24. Go 1.24's `crypto/tls` includes `X25519MLKEM768` as a default TLS 1.3 key share when `Config.CurvePreferences` is nil — which Kubernetes does not override. This means on K8s >= 1.33, every Go-based control plane component (API server, kubelet, controllers) negotiates hybrid post-quantum TLS automatically.

Optio pins **Kubernetes >= 1.33** as the minimum supported version (enforced by the Helm chart's `kubeVersion` constraint) so that the Optio API pod's communication with `kube-apiserver` is PQ-hybrid by default.

## PQ status by network leg

"Hybrid" is the TLS 1.3 group `X25519MLKEM768`. The Optio API runs on the
pinned Node (`.node-version`; 26.13.1 with OpenSSL 3.5.9 when this was measured), which offers that group by default,
and no code restricts the groups of a connection the API opens, so such a leg is
hybrid whenever the server picks it. The "Today" column was measured on
2026-12-05 with that Node and the chart's pinned images (the in-cluster
PostgreSQL and Redis rows on 2026-12-06, with the images and arguments the
chart now renders).

| Leg                                           | Today                                        | Notes                                                                                                                                                                                                                                                                                           |
| --------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Optio API pod → kube-apiserver                | **Hybrid on K8s >= 1.33**                    | Go 1.24 enables X25519MLKEM768 automatically; measured against a v1.34.1 API server                                                                                                                                                                                                             |
| kubelet → kube-apiserver                      | **PQ-hybrid on K8s >= 1.33**                 | Both sides are Go 1.24+ binaries                                                                                                                                                                                                                                                                |
| kube-apiserver → etcd                         | **PQ-hybrid if etcd is built with Go 1.24+** | etcd v3.6+ ships with Go 1.24                                                                                                                                                                                                                                                                   |
| Browser, CLI, mobile apps → the public edge   | Depends on the ingress or load balancer      | The chart sets no TLS policy on the Ingress. See [The public edge](#the-public-edge)                                                                                                                                                                                                            |
| Ingress → Optio API / web                     | No TLS                                       | Plain HTTP on the cluster network, as is pod → API                                                                                                                                                                                                                                              |
| Optio API → in-cluster PostgreSQL             | **Hybrid** (PostgreSQL 18, the default)      | PostgreSQL 18 with `ssl_groups=X25519MLKEM768:X25519:secp384r1` (`postgresql.tls.groups`). An install kept on 16 (`postgresql.majorVersion: "16"`, or upgraded with `--reuse-values`) is **classical: P-384**. See [In-cluster PostgreSQL](#in-cluster-postgresql)                              |
| Optio API → in-cluster Redis                  | **Hybrid**                                   | The pinned Redis 7.4.12 on Alpine 3.22 (OpenSSL 3.5) picks it. An install upgraded with `--reuse-values` keeps its earlier image and a classical group (X25519 on the image pinned before); use `--reset-then-reuse-values` or set `redis.image.tag`. See [In-cluster Redis](#in-cluster-redis) |
| Optio API → managed PostgreSQL / Redis        | Depends on the service                       | See [Managed PostgreSQL and Redis](#managed-postgresql-and-redis)                                                                                                                                                                                                                               |
| Optio API → other services                    | Hybrid where the peer offers it              | See [Peers](#peers)                                                                                                                                                                                                                                                                             |
| git over HTTPS (agent pods, the API)          | **Not hybrid**                               | `git` in both images links GnuTLS (`libcurl-gnutls`), not Node's OpenSSL. To `gitlab.com`, which gives Node the hybrid, it negotiated classical ECDHE                                                                                                                                           |
| Agent pod → model provider and other services | Depends on the tool                          | Each harness and CLI in the pod brings its own TLS stack. OpenCode and `curl` offer classical groups only; the others measured offer the hybrid. See [Agent pods](#agent-pods)                                                                                                                  |
| CLI / Optio Local daemon → Optio API          | Depends on the user's Node and the edge      | The CLI allows Node 20 and later; the hybrid needs a Node built on OpenSSL 3.5+ (`node -p process.versions.openssl`)                                                                                                                                                                            |
| iOS / Android app → Optio API                 | Depends on the OS and the edge               | Apple: iOS 26 advertises X25519MLKEM768 automatically ([122756](https://support.apple.com/en-us/122756)); the app's deployment target is iOS 17, and nothing earlier than 26 was measured. Android was not measured. Both apps accept plain `http://` server URLs, which have no TLS at all     |

Release images, the Helm chart and the offline kit are not signed
(docs/cryptography.md, "Releases are unsigned", which also says what the
images' unsigned provenance attestation is): the authenticity of a pulled
image rests on the registry account and the TLS connection to the registry.

### Peers

What each server chose when that Node offered the hybrid with default
options, on 2026-12-05. Servers change; re-run it rather than trusting this
list: `pq:smoke` takes hosts as arguments ([Verification](#verification)).

| Group chosen                      | Hosts                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `X25519MLKEM768` (hybrid)         | `api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`, `accounts.google.com`, `oauth2.googleapis.com`, `fcm.googleapis.com`, `api.push.apple.com`, `sts.amazonaws.com`, `bedrock-runtime.us-east-1.amazonaws.com`, `git-codecommit.us-east-1.amazonaws.com`, `gitlab.com`, `api.linear.app`, `api.atlassian.com`, `sentry.io`, `api.datadoghq.com` |
| `X25519` (classical)              | `api.github.com`, `github.com`, `codeload.github.com`, `ghcr.io`, `slack.com`, `api.cursor.com`, `api.usepylon.com`                                                                                                                                                                                                                                                     |
| `prime256v1` (classical)          | `api.pagerduty.com`                                                                                                                                                                                                                                                                                                                                                     |
| `secp384r1` (classical)           | `login.microsoftonline.com`                                                                                                                                                                                                                                                                                                                                             |
| `X25519` over TLS 1.2 (classical) | `registry.npmjs.org`                                                                                                                                                                                                                                                                                                                                                    |

Nothing in Optio can change what a peer chooses. GitHub is the one that
matters most: Git tokens and source cross it.

### Agent pods

An agent pod's traffic does not go through the API's Node. Each harness and
CLI negotiates with its own TLS stack, and the harness → model provider leg
carries prompts, source and the model credential. This is what each tool put
in its ClientHello, read by a listener inside an agent container with no
network (every name resolved to the listener, no handshake completed, dummy
credentials). Measured 2026-12-06 in a locally built base agent image
(`images/base.Dockerfile`, built 2026-11-22), whose harnesses are whatever
was current at build time:

| Tool (version in that image)          | Offers `X25519MLKEM768` with a key share | Groups offered                                                                                         |
| ------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Node (26.13.1)                        | Yes                                      | `X25519MLKEM768`, `x25519`, `secp256r1`, `x448`, `secp384r1`, `secp521r1`, two `ffdhe`                 |
| Claude Code (2.1.310)                 | Yes                                      | `X25519MLKEM768`, `x25519`, `secp256r1`, `secp384r1`                                                   |
| Codex (0.170.0)                       | Yes                                      | As Claude Code, and as Node on some connections; it also ran `git`, below                              |
| Gemini CLI (0.68.0)                   | Yes                                      | As Node                                                                                                |
| Copilot CLI (1.0.103)                 | Yes                                      | As Node. Only its calls to `api.github.com` were seen; it did not get as far as a model request        |
| `cursor-agent` (2026.11.17)           | Yes                                      | As Node, to `api2.cursor.sh`                                                                           |
| `gh` (2.103.2), `glab` (1.91.0)       | Yes                                      | `X25519MLKEM768`, `SecP256r1MLKEM768`, `SecP384r1MLKEM1024`, then four classical curves                |
| AWS CLI (2.38.6)                      | Yes                                      | As Node                                                                                                |
| **OpenCode (1.14.20)**                | **No**                                   | `x25519`, `secp256r1`, `secp384r1` only, to `api.anthropic.com`, `models.dev` and `registry.npmjs.org` |
| **`curl` (8.5.0, OpenSSL 3.0.13)**    | **No**                                   | `x25519` and other classical curves, `ffdhe`                                                           |
| **`git` over HTTPS (2.43.0, GnuTLS)** | **No**                                   | `secp256r1`, `x25519` and other classical curves, `ffdhe`                                              |

A tool that offers the hybrid gets it only from a peer that picks it
([Peers](#peers), measured from Node; which group `api2.cursor.sh` picks was
not measured). OpenCode, `curl` and `git` are classical to every peer,
including the providers the Peers table lists as hybrid. Anything else an
agent installs or runs in the pod brings its own stack and was not measured.

## The public edge

This is the widest leg (sign-in, secrets typed into the UI, tokens, terminal
streams) and it is entirely the operator's: TLS ends at the ingress controller
or load balancer, and the chart's Ingress carries no protocol, cipher or group
setting. Optio's own clients offer the hybrid when they run on a current
Node; the edge has to pick it.

### Check it

From a machine whose `openssl` is 3.5 or later (`openssl version`; macOS's
`/usr/bin/openssl` is LibreSSL and won't do), offer only the hybrid:

```bash
HOST=optio.example.com
openssl s_client -connect "$HOST:443" -servername "$HOST" -groups X25519MLKEM768 -brief </dev/null 2>&1 \
  | grep -E 'Negotiated TLS1.3 group|alert'
```

- `Negotiated TLS1.3 group: X25519MLKEM768`: the edge is hybrid.
- `... tls alert handshake failure ... SSL alert number 40`: it is not (this
  is what `api.github.com` answers today).

The command only fails that one probe: a real client that offers both gets a
classical handshake from such an edge, silently.

### AWS load balancers

Application and Network Load Balancers negotiate the hybrid only under a
security policy with `PQ` in its name, and that is not the default outside the
console. From AWS's
[ALB](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html)
and
[NLB](https://docs.aws.amazon.com/elasticloadbalancing/latest/network/describe-ssl-policies.html)
security-policy pages:

- A listener created in the **console** defaults to
  `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09`.
- A listener created by **other methods** (the AWS CLI, CloudFormation, the
  CDK) defaults to `ELBSecurityPolicy-2016-08`, which is not a PQ policy.
- "Security policies with PQ in their names offer hybrid post-quantum key
  exchange"; they support `X25519MLKEM768`, `SecP256r1MLKEM768` and
  `SecP384r1MLKEM1024`, on TLS 1.3 connections only.

The AWS Load Balancer Controller is one of those other methods: its
`alb.ingress.kubernetes.io/ssl-policy` annotation defaults to
`ELBSecurityPolicy-2016-08`
([Ingress annotations](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/guide/ingress/annotations/)),
and so does `service.beta.kubernetes.io/aws-load-balancer-ssl-negotiation-policy`
for an NLB's TLS listener
([Service annotations](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/guide/service/annotations/)).
So an ALB made from the chart's Ingress has no PQ policy until one is named:

```yaml
ingress:
  annotations:
    alb.ingress.kubernetes.io/ssl-policy: ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09
```

That policy accepts TLS 1.2 as well as TLS 1.3, and "a client that connects
to a PQ policy with TLS 1.2 uses a classical key exchange group" (AWS, same
page). If your listener is already on a TLS 1.3-only policy, the PQ policy
that keeps it so is `ELBSecurityPolicy-TLS13-1-3-PQ-2025-09`.

The chart's block for `/api/internal/*` on the public edge is a path rule in
the Ingress (sent to the web, which answers 404), so an ALB applies it too.

For a listener that already exists, set its security policy to the same name
and run the check above. (We have not run an ALB through this; the names and
defaults are AWS's, as cited.)

### nginx-family ingress controllers

nginx takes its groups from OpenSSL: `ssl_ecdh_curve` defaults to `auto`, "a
list built into the OpenSSL library"
([nginx docs](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_ecdh_curve)),
and OpenSSL 3.5 changed that list "to include and prefer hybrid PQC KEM groups"
([OpenSSL 3.5 NEWS](https://github.com/openssl/openssl/blob/openssl-3.5/NEWS.md)).
So the controller needs two things:

1. **An nginx running on OpenSSL 3.5 or later.** `nginx -V` in the controller
   pod prints it. Measured: stock `nginx:stable` (1.30.8, OpenSSL 3.5.9)
   negotiates `X25519MLKEM768` with no TLS setting beyond the certificate. The
   ingress-nginx `controller:v1.15.1` image reports
   `built with OpenSSL 3.5.5`; we did not run a handshake against a running
   ingress-nginx controller, so check yours.
2. **A curve list that is `auto` or includes the hybrid.** In ingress-nginx
   that is the ConfigMap key `ssl-ecdh-curve`, default `auto`
   ([ConfigMap docs](https://kubernetes.github.io/ingress-nginx/user-guide/nginx-configuration/configmap/#ssl-ecdh-curve)).
   If yours is set to an explicit list, add the hybrid to the front:
   `X25519MLKEM768:X25519:prime256v1`. Measured on nginx 1.30.8: with that list
   the hybrid is negotiated; with `prime256v1:secp384r1` a hybrid-only client
   is refused.

Other controllers and CDNs in front of the edge were not measured: run the
check against the public URL, which tests whatever answers first.

## Managed PostgreSQL and Redis

The API offers the hybrid to whatever `DATABASE_URL` and `REDIS_URL` point at,
when they ask for TLS at all; the service picks the group. The check is
`pq:smoke` ([Verification](#verification)): it connects the way the API does,
so a `DATABASE_URL` whose `sslmode` leaves TLS off is reported as `TLS off`
and not as a group, and every `REDIS_URL` entry is covered. Run it from a
checkout against the service before deploying on it, or in the API pod
afterwards. The chart's own PostgreSQL reports `X25519MLKEM768` (`hybrid`) on 18,
`secp384r1` (`classical`) on 16, and its Redis `X25519MLKEM768` (`hybrid`).

What decides it on the server:

- **PostgreSQL before 18**: `ssl_ecdh_curve` is a single curve. On 16 the
  hybrid's name is rejected (`ECDH: unrecognized curve name: X25519MLKEM768`),
  so 16 cannot be made hybrid by configuration. 17 was not tested.
- **PostgreSQL 18**: the setting is `ssl_groups`, a colon-separated list whose
  default is `X25519:prime256v1`
  ([PostgreSQL 18 docs](https://www.postgresql.org/docs/18/runtime-config-connection.html)):
  still classical by default. Measured on 18.7 (OpenSSL 3.5.9): the default
  negotiates `X25519`, and `ssl_groups=X25519MLKEM768:X25519:prime256v1`
  negotiates the hybrid. Whether a managed service lets you set it is the
  service's to say; we did not test any.
- **Redis**: the TLS library the server is built with. We did not test a
  managed Redis or ElastiCache; run `pq:smoke` against yours.

## In-cluster PostgreSQL

The chart's PostgreSQL is 18 by default (`postgresql.majorVersion: "18"`). It does its TLS 1.3 key exchange with the groups in `postgresql.tls.groups` (PostgreSQL 18's `ssl_groups`), by default `X25519MLKEM768:X25519:secp384r1`: the hybrid post-quantum group first, so the API (Node 26, OpenSSL 3.5), the migrations and the backup job get `X25519MLKEM768`, and a client without ML-KEM falls back to X25519 or P-384. PostgreSQL 18's own default (`X25519:prime256v1`) is classical; the chart's list is what makes this leg hybrid.

An install whose volume holds a PostgreSQL 16 database is upgraded to 18 on `helm upgrade`, by the pod itself (a dump with 16, a restore into a new 18 database; the 16 database is kept on the volume): see [postgres-18.md](postgres-18.md) for the downtime, the disk it needs, and how to go back. Two cases stay on 16 and stay **classical**: `postgresql.majorVersion: "16"` (the opt-out), and `helm upgrade --reuse-values`, which keeps the previous chart's values (no 18 image); use `--reset-then-reuse-values`. On 16 the exchange is on the one curve in `postgresql.tls.ecdhCurve` (PostgreSQL 16's `ssl_ecdh_curve`), by default `secp384r1` (P-384) instead of PostgreSQL's own default `prime256v1` (P-256): still classical elliptic-curve Diffie-Hellman, **not post-quantum**, with no protection for traffic recorded today against a future quantum computer. PostgreSQL 16 takes exactly one curve there and refuses `X25519`, a list, or a hybrid name such as `X25519MLKEM768` (the server does not start).

To check:

```bash
kubectl exec -n optio deploy/optio-postgres -c postgres -- sh -c \
  'echo | openssl s_client -starttls postgres -connect 127.0.0.1:5432 2>/dev/null | grep "Negotiated TLS1.3 group"'
# Negotiated TLS1.3 group: X25519MLKEM768     (on 16: no such line; "Peer Temp Key: ECDH, secp384r1, 384 bits")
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
  ✓ postgres    optio-postgres:5432        TLSv1.3  X25519MLKEM768  hybrid
  ✓ redis       optio-redis:6379           TLSv1.3  X25519MLKEM768  hybrid
  ✓ kubernetes  10.96.0.1:443              TLSv1.3  X25519MLKEM768  hybrid
```

Each line is a host and port (never a connection URL or a credential), the protocol, the key-exchange group, and `hybrid` or `classical`. A leg that does not use TLS (a `redis://` URL, a `DATABASE_URL` without an `sslmode`) prints `TLS off`: it is not counted as hybrid and not as a failure. The exit code is 1 when a leg could not be measured (unreachable, certificate not trusted, no answer within `--timeout=<ms>`, default 10000). With `--require-hybrid` it is also 1 when:

- a leg that used TLS negotiated a classical group, or one this Node cannot name (`group not reported by this Node`, verdict `unknown`: before Node 26, `getEphemeralKeyInfo()` is empty for a hybrid group, so run the check on the Node the API runs on);
- a leg configured for TLS did not get it (a Postgres that refuses TLS while `DATABASE_URL` asks for it prints `TLS required but not started`);
- no TLS handshake was measured at all (no legs, or only legs configured without TLS): a check that measured nothing has not passed.

When `REDIS_URL` mixes `redis://` and `rediss://` entries the API uses TLS for all of them, and so does the check. A setting it cannot use (a malformed `REDIS_URL`, a missing CA file) is one report line that names the setting and never quotes it. Each probe completes the handshake and closes the connection in order, so the server logs no failed handshake. It authenticates to nothing and writes nothing.

What keeps these legs from regressing in code is `apps/api/src/services/tls-defaults.test.ts`: it fails when the pinned Node stops negotiating `X25519MLKEM768` with itself, and when the TLS options built for Postgres (`parseSslConfig`) or Redis (`redisTlsOptions`), or the options `db/client.ts` and `redis-config.ts` construct their clients with, gain an `ecdhCurve`, `ciphers` or `maxVersion`. It does not see a Postgres or Redis client constructed somewhere else with its own TLS options, and neither does `pq:smoke`, which connects with the same built options: new TLS clients belong in those two modules.

The check by hand, for the Kubernetes leg alone, from inside the Optio API pod
on a K8s 1.33+ cluster (`pq:smoke` reports the same leg):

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
# Expected on K8s 1.33+: TLS group: X25519MLKEM768
```

## Watching it in production

`pq:smoke` is a check you run; the API also watches its own connections. For
every TLS connection it opens from the first byte it reads the negotiated
protocol and group once, when the handshake completes (never per request),
and:

- counts it in `optio_tls_handshakes_total{leg, protocol, group}` on the
  metrics endpoint (`OPTIO_METRICS_PORT`, [prometheus.md](prometheus.md)) or
  through OTLP ([observability.md](observability.md));
- logs `TLS key exchange on a leg` at `info` with `leg`, `protocol`, `group`
  and `hybrid` the first time an API process sees a leg with that protocol and
  group.

`leg` is `redis` (a connection to the port of a `REDIS_URL` entry; a Redis
Cluster node announced on another port, or reached through
`REDIS_CLUSTER_NAT_MAP` at another port, counts as `https`), `kubernetes` (the API server of the
kubeconfig, by address and port; a kubeconfig that names it by host on port 443
cannot be told apart from other HTTPS peers, and those connections count as
`https`), or `https` (every other TLS peer: model providers, GitHub, webhooks,
`fetch`, `node:https`, and an LDAP directory over LDAPS). `group` is one of the names in the tables above
(`X25519MLKEM768`, `X25519`, `prime256v1`, `secp384r1`, …), `other` for a group
outside that list, or `unknown` when the handshake names none; `protocol` is
`TLSv1.3`, `TLSv1.2` or `other`. No host, address, port, URL or credential is
recorded. To see a classical leg:

```promql
sum by (leg, group) (rate(optio_tls_handshakes_total{group!~".*MLKEM.*"}[1h]))
```

**Postgres is not counted**, nor LDAP with StartTLS. Each client opens a plain
socket and then starts TLS on it, which Node announces on no channel; seeing it
would mean patching the client. Check the Postgres leg with `pq:smoke`.

## References

- [Kubernetes Blog: Post-Quantum Cryptography in Kubernetes](https://kubernetes.io/blog/2025/07/18/pqc-in-k8s/)
- [Go 1.24 release notes — crypto/tls](https://go.dev/doc/go1.24#cryptotls)
- [OpenSSL 3.5 NEWS](https://github.com/openssl/openssl/blob/openssl-3.5/NEWS.md): ML-KEM support, and X25519MLKEM768 in the default key shares
- [AWS: security policies for Application Load Balancers](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html)
- [Apple: Prepare your network for quantum-secure encryption in TLS](https://support.apple.com/en-us/122756)
