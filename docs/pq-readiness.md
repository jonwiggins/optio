# Post-Quantum TLS Readiness

Kubernetes v1.33 (April 2025) is the first release built on Go 1.24. Go 1.24's `crypto/tls` includes `X25519MLKEM768` as a default TLS 1.3 key share when `Config.CurvePreferences` is nil — which Kubernetes does not override. This means on K8s >= 1.33, every Go-based control plane component (API server, kubelet, controllers) negotiates hybrid post-quantum TLS automatically.

Optio pins **Kubernetes >= 1.33** as the minimum supported version (enforced by the Helm chart's `kubeVersion` constraint) so that the Optio API pod's communication with `kube-apiserver` is PQ-hybrid by default.

## PQ status by network leg

"Hybrid" is the TLS 1.3 group `X25519MLKEM768`. The Optio API runs on the
pinned Node 26.13.1, whose bundled OpenSSL 3.5.9 offers that group by default,
and no code or chart setting restricts groups, so a leg the API opens is
hybrid whenever the server picks it. The "Today" column was measured on
2026-12-05 with that Node and the chart's pinned images.

| Leg                                         | Today                                        | Notes                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Optio API pod → kube-apiserver              | **Hybrid on K8s >= 1.33**                    | Go 1.24 enables X25519MLKEM768 automatically; measured against a v1.34.1 API server                                                                                                                                                                                                         |
| kubelet → kube-apiserver                    | **PQ-hybrid on K8s >= 1.33**                 | Both sides are Go 1.24+ binaries                                                                                                                                                                                                                                                            |
| kube-apiserver → etcd                       | **PQ-hybrid if etcd is built with Go 1.24+** | etcd v3.6+ ships with Go 1.24                                                                                                                                                                                                                                                               |
| Browser, CLI, mobile apps → the public edge | Depends on the ingress or load balancer      | The chart sets no TLS policy on the Ingress. See [The public edge](#the-public-edge)                                                                                                                                                                                                        |
| Ingress → Optio API / web                   | No TLS                                       | Plain HTTP on the cluster network, as is pod → API                                                                                                                                                                                                                                          |
| Optio API → in-cluster PostgreSQL           | **Not hybrid: P-256**                        | PostgreSQL 16 accepts one classical curve (`ssl_ecdh_curve`, default `prime256v1`); a client that offers only the hybrid is refused                                                                                                                                                         |
| Optio API → in-cluster Redis                | **Not hybrid: X25519**                       | The pinned `redis:7-alpine` image has OpenSSL 3.3.7, which predates ML-KEM; a client that offers only the hybrid is refused                                                                                                                                                                 |
| Optio API → managed PostgreSQL / Redis      | Depends on the service                       | See [Managed PostgreSQL and Redis](#managed-postgresql-and-redis)                                                                                                                                                                                                                           |
| Optio API → other services                  | Hybrid where the peer offers it              | See [Peers](#peers)                                                                                                                                                                                                                                                                         |
| git over HTTPS (agent pods, the API)        | **Not hybrid**                               | `git` in both images links GnuTLS (`libcurl-gnutls`), not Node's OpenSSL. To `gitlab.com`, which gives Node the hybrid, it negotiated classical ECDHE                                                                                                                                       |
| CLI / Optio Local daemon → Optio API        | Depends on the user's Node and the edge      | The CLI allows Node 20 and later; the hybrid needs a Node built on OpenSSL 3.5+ (`node -p process.versions.openssl`)                                                                                                                                                                        |
| iOS / Android app → Optio API               | Depends on the OS and the edge               | Apple: iOS 26 advertises X25519MLKEM768 automatically ([122756](https://support.apple.com/en-us/122756)); the app's deployment target is iOS 17, and nothing earlier than 26 was measured. Android was not measured. Both apps accept plain `http://` server URLs, which have no TLS at all |

Release images, the Helm chart and the offline kit are not signed
(docs/cryptography.md, "Releases are unsigned"): the authenticity of a pulled
image rests on the registry account and the TLS connection to the registry.

### Peers

What each server chose when Node 26.13.1 offered the hybrid with default
options, on 2026-12-05. Servers change; re-run the check in
docs/cryptography.md section 6 rather than trusting this list.

| Group chosen                      | Hosts                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `X25519MLKEM768` (hybrid)         | `api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`, `accounts.google.com`, `oauth2.googleapis.com`, `fcm.googleapis.com`, `api.push.apple.com`, `sts.amazonaws.com`, `bedrock-runtime.us-east-1.amazonaws.com`, `git-codecommit.us-east-1.amazonaws.com`, `gitlab.com`, `api.linear.app`, `api.atlassian.com`, `sentry.io`, `api.datadoghq.com` |
| `X25519` (classical)              | `api.github.com`, `github.com`, `codeload.github.com`, `ghcr.io`, `slack.com`, `api.cursor.com`, `api.usepylon.com`                                                                                                                                                                                                                                                     |
| `prime256v1` (classical)          | `api.pagerduty.com`                                                                                                                                                                                                                                                                                                                                                     |
| `secp384r1` (classical)           | `login.microsoftonline.com`                                                                                                                                                                                                                                                                                                                                             |
| `X25519` over TLS 1.2 (classical) | `registry.npmjs.org`                                                                                                                                                                                                                                                                                                                                                    |

Nothing in Optio can change what a peer chooses. GitHub is the one that
matters most: Git tokens and source cross it.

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

The API offers the hybrid to whatever `DATABASE_URL` and `REDIS_URL` point at;
the service picks. To see what the API's own Node negotiates with each, from
inside the API pod (it reads the two URLs from the pod's environment, sends no
credentials and prints none; certificate verification is off for the probe
because only the group is read):

```bash
kubectl exec deploy/optio-api -n optio -- node -e '
const net = require("net"), tls = require("tls");
const report = (name, s) => (console.log(name, s.getProtocol(), s.getEphemeralKeyInfo().name), s.destroy());
const opts = (u) => ({ servername: net.isIP(u.hostname) ? undefined : u.hostname, rejectUnauthorized: false });
const pg = new URL(process.env.DATABASE_URL);
const raw = net.connect(Number(pg.port || 5432), pg.hostname, () => raw.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])));
raw.once("data", (d) => {
  if (String(d) !== "S") return console.log("PostgreSQL: no TLS"), raw.destroy();
  const s = tls.connect({ socket: raw, ...opts(pg) }, () => report("PostgreSQL:", s));
});
const rd = new URL(process.env.REDIS_URL.split(",")[0]);
if (rd.protocol !== "rediss:") console.log("Redis: no TLS");
else {
  const s = tls.connect({ host: rd.hostname, port: Number(rd.port || 6379), ...opts(rd) }, () => report("Redis:", s));
}
'
```

`PostgreSQL: TLSv1.3 X25519MLKEM768` is hybrid. The chart's own PostgreSQL 16
prints `prime256v1` and its Redis prints `X25519`. In cluster mode the first
seed node of `REDIS_URL` is probed.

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
  managed Redis or ElastiCache; run the probe.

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
  ✗ redis       optio-redis:6379           TLSv1.3  X25519  classical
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
# Expected on K8s 1.33+: TLS group: X25519MLKEM768
```

## References

- [Kubernetes Blog: Post-Quantum Cryptography in Kubernetes](https://kubernetes.io/blog/2025/07/18/pqc-in-k8s/)
- [Go 1.24 release notes — crypto/tls](https://go.dev/doc/go1.24#cryptotls)
- [OpenSSL 3.5 NEWS](https://github.com/openssl/openssl/blob/openssl-3.5/NEWS.md): ML-KEM support, and X25519MLKEM768 in the default key shares
- [AWS: security policies for Application Load Balancers](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/describe-ssl-policies.html)
- [Apple: Prepare your network for quantum-secure encryption in TLS](https://support.apple.com/en-us/122756)
