# Cryptography in Optio

This document inventories every cryptographic primitive Optio uses, explains key
management, and describes the post-quantum migration posture. It is the single
reference for procurement security reviews, compliance audits, and engineering
decision-making around cryptographic changes.

---

## 1. Primitive inventory

Two columns say what a quantum computer would change, because the two risks
are different:

- **Harvest now, decrypt later (HNDL)**: can traffic or ciphertext recorded
  today be decrypted later? This applies to key exchange and public-key
  encryption, and it applies from the day the data is recorded.
- **Forgery**: can a signature or certificate be forged? This matters only
  while the key is still trusted, and nothing recorded earlier is affected.

"None" means the primitive is symmetric or a hash, where 256-bit keys and
digests keep about 128 bits of strength against Grover's algorithm.

### At rest, tokens and MACs

| Purpose                               | Algorithm                                                              | Key / output size                        | Implementation                                     | HNDL | Forgery |
| ------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------- | ---- | ------- |
| Secrets at rest                       | AES-256-GCM (NIST SP 800-38D)                                          | 256-bit key, 96-bit IV, 128-bit auth tag | `node:crypto` via `secret-service.ts`              | None | None    |
| Session token storage                 | SHA-256 of random 32-byte token                                        | 256-bit hash                             | `session-service.ts`                               | None | None    |
| WebSocket upgrade tokens              | SHA-256 of random 32-byte token                                        | 256-bit hash, 30-second TTL              | `session-service.ts`                               | None | None    |
| Internal API auth (pod ↔ API)         | HMAC-SHA256 with replay protection                                     | 256-bit secret                           | `hmac-auth-service.ts`                             | None | None    |
| Webhook signing (outbound)            | HMAC-SHA256                                                            | Per-webhook secret                       | `webhook-service.ts` via `crypto/signer.ts`        | None | None    |
| Webhook verification (inbound GitHub) | HMAC-SHA256 + `timingSafeEqual`                                        | GitHub-configured secret                 | `tickets.ts` via `crypto/signer.ts`                | None | None    |
| Credential secret derivation          | SHA-256 of `"{key}:credential-secret"`                                 | 256-bit derived key                      | `credential-secret-service.ts`                     | None | None    |
| Database backups                      | `pg_dump` custom format with a SHA-256 file next to it; not encrypted  | 256-bit digest                           | `helm/optio/files/optio-backup.sh`                 | None | None    |
| Mobile token storage                  | Android: AES-256-GCM, Android Keystore key. iOS: Keychain, this device | 256-bit key (Android)                    | `TokenCipher.kt` (Android), `Keychain.swift` (iOS) | None | None    |

A backup is not encrypted by Optio: the sealed columns stay AES-256-GCM
ciphertext inside the dump and everything else in it is plain. Its SHA-256
file detects damage, not substitution. Who can read a dump is decided by the
bucket or volume it is stored in (docs/backup.md). That is not a quantum
question, but it belongs in this inventory.

### Signatures and public-key encryption

Every algorithm here is chosen by the other party, and none of them is
post-quantum.

| Purpose                            | Algorithm                                                                                                          | Implementation                                                          | HNDL                         | Forgery                                 | Who chooses the algorithm                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | ---------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub App JWT                     | RS256 (RSA with SHA-256), JWT valid 10 minutes                                                                     | `github-app-service.ts` via `crypto/signer.ts`                          | None (a signature)           | Exposed (RSA)                           | GitHub: "Your JWT must be signed using the `RS256` algorithm" ([GitHub docs](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app)) |
| FCM service-account JWT (Android)  | RS256 with the Google service account's RSA key                                                                    | `fcm-auth.ts`                                                           | None (a signature)           | Exposed (RSA)                           | Google                                                                                                                                                                                                                |
| APNs provider token (iOS)          | ES256 (ECDSA P-256)                                                                                                | `apns-transport.ts` via the `apns2` package                             | None (a signature)           | Exposed (P-256)                         | Apple                                                                                                                                                                                                                 |
| OIDC ID token verification         | Whatever the provider's JWKS key declares; issuer and audience checked, no algorithm allowlist                     | `oauth/oidc.ts` via `jose`                                              | None (a signature)           | Exposed (the provider's key)            | The identity provider                                                                                                                                                                                                 |
| SAML assertion verification        | XML signature under the identity provider's certificate; an unsigned assertion is refused                          | `oauth/saml.ts` via `@node-saml/node-saml`                              | None (a signature)           | Exposed (the provider's certificate)    | The identity provider                                                                                                                                                                                                 |
| Codespaces pairing secret          | libsodium sealed box: an ephemeral X25519 key pair and NaCl's `crypto_box`, to the public key GitHub's API returns | `remote-workspaces/sealed-box.ts` via `tweetnacl`                       | **Exposed** (X25519)         | None                                    | GitHub's REST API (secrets must be sealed this way)                                                                                                                                                                   |
| Postgres TLS certificates (chart)  | RSA 4096 CA and server cert (RSA 2048 if installed earlier), 10 years, unless `postgresql.tls.existingSecret`      | `helm/optio/templates/postgres-tls.yaml`                                | None (key exchange is below) | Exposed (RSA, 10 years)                 | The chart, or the operator's certificate                                                                                                                                                                              |
| Redis TLS certificates (chart)     | Same, unless `redis.tls.existingSecret` supplies the certificate                                                   | `helm/optio/templates/redis-tls.yaml`                                   | None (key exchange is below) | Exposed (RSA, 10 years)                 | The chart, or the operator's certificate                                                                                                                                                                              |
| Envoy sidecar CA (**not in use**)  | Ed25519 self-signed X.509, 30-day validity                                                                         | `envoy-sidecar.ts` via `openssl` CLI                                    | None                         | None while the feature is off           | The secret proxy is disabled: a repo can't be saved with it on (`routes/repos.ts`) and a pod is refused with it (`repo-pool-service.ts`)                                                                              |
| Release images, chart, offline kit | **No signature.** The offline kit's `SHA256SUMS` is checked on load but is itself unsigned                         | `.github/workflows/release.yml`, `build-images.yml`, `scripts/offline/` | None                         | Nothing to forge: there is no signature | See [Releases are unsigned](#releases-are-unsigned)                                                                                                                                                                   |

### Key exchange (TLS)

HNDL lives here. "Hybrid" means `X25519MLKEM768`, which stays secure while
either X25519 or ML-KEM-768 holds. Every server certificate seen on these legs
is RSA or P-256, so the forgery column is "Exposed" throughout: no
post-quantum certificate is in use anywhere. Which peer negotiates what, and
how each was measured, is in [docs/pq-readiness.md](pq-readiness.md).

| Leg                                               | Negotiated by                                                                | Key exchange today                                                                                                                                      | HNDL                                                                        | Forgery |
| ------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------- |
| Browser, CLI, mobile apps → the public edge       | The operator's ingress controller or load balancer                           | Depends on the edge (docs/pq-readiness.md, "The public edge")                                                                                           | Exposed unless the edge is hybrid                                           | Exposed |
| iOS and Android apps → the server URL entered     | The platform's TLS (URLSession; OkHttp)                                      | Depends on the OS and the edge; both apps also accept plain `http://` URLs, which have no TLS                                                           | Exposed unless both ends are hybrid                                         | Exposed |
| CLI and Optio Local daemon → the API              | The user's own Node (`engines.node` is `>=22.12`)                            | Hybrid needs a Node built on OpenSSL 3.5 or later, and a hybrid edge                                                                                    | Exposed unless both ends are hybrid                                         | Exposed |
| API → services over `fetch`                       | Node.js bundled OpenSSL (3.5 in the pinned Node, `.node-version`)            | Hybrid when the peer offers it; classical otherwise                                                                                                     | Exposed only to classical-only peers                                        | Exposed |
| API → kube-apiserver                              | `@kubernetes/client-node` on Node's TLS                                      | Hybrid on K8s >= 1.33                                                                                                                                   | None beyond the hybrid                                                      | Exposed |
| API → in-cluster Postgres                         | Node's TLS; the server is PostgreSQL 18 (16 when pinned)                     | **Hybrid**: X25519MLKEM768 (`postgresql.tls.groups`). On 16 (`majorVersion: "16"`, or `--reuse-values`): classical P-384, `postgresql.tls.ecdhCurve`    | None beyond the hybrid; **Exposed** on 16                                   | Exposed |
| API → in-cluster Redis                            | Node's TLS; the server is Redis 7.4.12 on Alpine 3.22 (OpenSSL 3.5)          | **Hybrid**: X25519MLKEM768. An install upgraded with `--reuse-values` keeps its earlier image and a classical group (X25519 on the image pinned before) | None beyond the hybrid; **Exposed** on the earlier image                    | Exposed |
| API → managed Postgres / Redis                    | Node's TLS; the managed service                                              | Depends on the service                                                                                                                                  | Exposed unless the service is hybrid                                        | Exposed |
| git over HTTPS (agent pods, the API's skill sync) | The image's `git`, which links GnuTLS (`libcurl-gnutls`), not Node's OpenSSL | **Classical** ECDHE                                                                                                                                     | **Exposed**                                                                 | Exposed |
| Agent pod → model provider and other services     | Each harness's or tool's own TLS stack, not the API's Node                   | Varies by tool: OpenCode and `curl` offer classical groups only; the others measured offer the hybrid (docs/pq-readiness.md, "Agent pods")              | **Exposed** for OpenCode and `curl`; otherwise only to classical-only peers | Exposed |

### Implementation notes

- **Crypto abstraction layer**: `apps/api/src/services/crypto/signer.ts` defines `Signer` and `Verifier` interfaces with implementations: `Rs256Signer`, `HmacSha256Signer`, `HmacSha256Verifier`. `MlDsa65Signer` is a placeholder that throws; nothing constructs it (see [Crypto-agility](#crypto-agility)).
- **Timing-safe comparison**: Used in session validation, WebSocket token lookup, webhook verification, and internal HMAC auth — all via `crypto.timingSafeEqual()`.
- **Replay protection**: Both inbound GitHub webhooks (`tickets.ts`, 5-minute window) and internal pod auth (`hmac-auth-service.ts`, 5-minute window) validate timestamps to prevent replay attacks.
- **No TLS group is pinned on the API's side**: no code restricts the key-exchange groups or ciphers of a connection the API opens. `REDIS_TLS_MIN_VERSION` and Postgres's `ssl_min_protocol_version=TLSv1.3` only set the protocol floor. The one group setting in the chart is on the server side of the in-cluster Postgres, next.
- **In-cluster Postgres key exchange**: the chart starts PostgreSQL 18 with `ssl_groups=X25519MLKEM768:X25519:secp384r1` (`postgresql.tls.groups`), so the TLS 1.3 key exchange is the hybrid `X25519MLKEM768`, with X25519 and P-384 for a client without ML-KEM. An existing 16 database is upgraded to 18 on `helm upgrade` ([postgres-18.md](postgres-18.md)). An install kept on PostgreSQL 16 (`postgresql.majorVersion: "16"`, or upgraded with `--reuse-values`) uses `ssl_ecdh_curve=secp384r1` (`postgresql.tls.ecdhCurve`): P-384, classical ECDH and **not PQ-safe**; PostgreSQL 16 cannot use a hybrid group. See [pq-readiness.md](pq-readiness.md#in-cluster-postgresql).
- **In-cluster Redis key exchange**: the chart's Redis image (7.4.12 on Alpine 3.22, OpenSSL 3.5) negotiates the hybrid `X25519MLKEM768` with the API; Redis has no group setting, so the image's OpenSSL decides. See [pq-readiness.md](pq-readiness.md#in-cluster-redis).

---

## 2. Data classifications and shelf lives

Every entry in the `secrets` table is encrypted with AES-256-GCM. The table below
matches each secret type to its expected shelf life and Mosca calculation.

### Mosca framework

The Mosca inequality determines when to begin migration:

> If **x + y > z**, you must migrate now.

Where:

- **x** = security shelf life (how long the data must remain confidential)
- **y** = migration time (how long it takes to deploy new crypto)
- **z** = time until a cryptographically relevant quantum computer (CRQC) exists

Current industry estimates place **z** at 10–15 years (2035–2040). Optio's
migration time (**y**) is estimated at 1–2 years for each primitive.

| Secret type                              | Example                   | Shelf life (x)              | x + y     | Migrate now? | Notes                                                              |
| ---------------------------------------- | ------------------------- | --------------------------- | --------- | ------------ | ------------------------------------------------------------------ |
| API keys (`ANTHROPIC_API_KEY`)           | Anthropic API key         | Short (rotatable, < 1 year) | 2–3 years | No           | Rotate regularly; HNDL risk is low                                 |
| OAuth tokens (`CLAUDE_CODE_OAUTH_TOKEN`) | Claude subscription token | Short (< 90 days)           | 1–2 years | No           | Auto-expires; cannot be used retroactively                         |
| GitHub tokens (`GITHUB_TOKEN`)           | PAT or installation token | Short (rotatable)           | 2–3 years | No           | Should be rotated periodically                                     |
| Webhook secrets                          | HMAC signing keys         | Medium (1–3 years typical)  | 3–5 years | No           | Only protects integrity, not confidentiality                       |
| Encryption key (`OPTIO_ENCRYPTION_KEY`)  | Master AES-256 key        | Long (life of deployment)   | 10+ years | Monitor      | AES-256 remains PQ-safe; risk is key exposure, not algorithm break |
| GitHub App private key                   | RSA PEM                   | Medium (1–3 years)          | 3–5 years | No           | JWTs expire in 10 minutes; HNDL value is minimal                   |
| Session tokens                           | User auth tokens          | Short (30-day TTL)          | 1–2 years | No           | Only hash is stored; token is ephemeral                            |

**Conclusion**: No secret type currently triggers the Mosca inequality for
immediate migration. AES-256-GCM (the only long-shelf-life primitive at rest)
is PQ-safe, and nothing asymmetric wraps data at rest. The GitHub App RSA key
signs; it does not encrypt, so it has no HNDL exposure at all, only a forgery
exposure while the key is trusted. The HNDL exposure is in transit: these
same secrets cross the TLS legs in section 1 when they are typed into the UI,
sent to a provider or read from the database, and a leg that is not hybrid
can be recorded today.

---

## 3. Key management

### `OPTIO_ENCRYPTION_KEY`

- **Generation**: `openssl rand -hex 32` (256 bits of entropy).
- **Storage**: Kubernetes Secret (`helm/optio/templates/secrets.yaml`), set via
  `encryption.key` in Helm values.
- **Parsing** (`secret-service.ts`):
  - If the value is a 64-character hex string: decoded directly as 32 bytes.
  - Otherwise: SHA-256 hashed to derive a 32-byte key. This fallback exists for
    convenience but hex input is strongly preferred: the key is then only as
    strong as the value given, and the API (and the rotation script) logs one
    warning per process at startup, never with the value. Move such an install
    to a generated key by [rotating](#rotating-the-encryption-key), not by
    replacing the value.
- **Weak key detection**: At startup, `getEncryptionKey()` rejects known-weak
  values (`"change-me-in-production"`, `"changeme"`, `"test"`, `"secret"`,
  `"password"`, `"default"`) and throws an error.
- **Previous key** (`OPTIO_ENCRYPTION_KEY_PREVIOUS`, Helm
  `encryption.previousKey`): only while a rotation is under way. A value the
  current key doesn't open is tried with the previous key; nothing is ever
  sealed with it. Unset (the default), nothing changes.
- **Rotation**: see [Rotating the encryption key](#rotating-the-encryption-key).

#### Rotating the encryption key

Use this after a suspected exposure of the key (the Kubernetes Secret, the
Helm values, a backup of either), or on a schedule. Nothing changes until an
operator runs it.

What the key protects: every value sealed in the database, listed in one
place, `apps/api/src/services/encrypted-columns.ts` (stored secrets, model
provider credentials, connection secrets, webhook signing secrets, trigger signing keys, repo Slack
webhooks, sign-in client secrets and remote workspace tokens). Rotation
re-seals all of them under a new key, each with the AAD its service uses.

1. **Generate the new key**: `openssl rand -hex 32`. Keep the old one at hand
   for the steps below, and away from the new one.
2. **Run the API with both keys.** Set `encryption.key` to the new key and
   `encryption.previousKey` to the old one, then `helm upgrade` (the API
   restarts on the changed Secret). With `existingSecrets`, put the new key
   under the key `OPTIO_ENCRYPTION_KEY` points at and add
   `OPTIO_ENCRYPTION_KEY_PREVIOUS` with the old one. Wait until every API
   replica runs the new configuration (`kubectl rollout status`): a replica
   with only the old key can't read what the rotation writes. From here on,
   new values are sealed with the new key and old ones keep opening.
3. **Count first**, in an API pod:
   ```bash
   kubectl exec -n optio deploy/optio-api -- tsx scripts/rotate-encryption-key.ts --dry-run
   ```
4. **Rotate**:
   ```bash
   kubectl exec -n optio deploy/optio-api -- tsx scripts/rotate-encryption-key.ts
   ```
   It walks each kind of value in primary key order, in batches
   (`--batch-size`, default 200), each batch one transaction that locks its
   rows, so the API keeps running. A value already under the new key is left
   alone: if the run stops part way (a lost connection, a pod restart), run it
   again and it continues. It then checks every value and records the
   rotation in the action log (`secrets.key_rotated`, counts only). It never
   prints a value. Exit status: `0` every value opens with the new key; `1`
   some are still under the old key (run it again); `2` it couldn't start or
   stopped; `3` none is left under the old key, but some values open with
   neither key (named in the output: damaged, or sealed under yet another
   key; re-enter those). `--verify` repeats the check alone.
5. **Retire the old key.** Empty `encryption.previousKey` (with
   `existingSecrets`, remove `OPTIO_ENCRYPTION_KEY_PREVIOUS`) and
   `helm upgrade`. The chart always renders the variable, empty when unset,
   so the old key doesn't linger in the Secret. Then confirm with the restore
   check, which now uses the new key alone:
   ```bash
   kubectl exec -n optio deploy/optio-api -- tsx scripts/check-encryption-key.ts
   ```

Also changed by a new key, and expected after an exposure: run credentials
for the controller, per-pod git credential keys and the derived
`OPTIO_CREDENTIAL_SECRET` are all derived from `OPTIO_ENCRYPTION_KEY`, so
agent runs in flight when the API restarts in step 2 lose them; let them
finish before, or retry them after. An explicit `credentialSecret` is not
derived: change it too if it sat next to the exposed key.

What rotation does not do:

- **Exposed values stay exposed.** If the database or a dump may have been
  read together with the old key, the stored credentials themselves are out:
  revoke and replace them at their providers (Git tokens, model provider
  keys, webhook secrets, sign-in client secrets). Rotation protects the
  values from here on.
- **Older backups** (docs/backup.md) stay sealed under the old key. A dump
  is only usable with the key it was made with: keep the old key with the
  dumps made before the rotation, or expire those dumps, and take a fresh
  backup afterwards.
- **What the PostgreSQL 18 upgrade kept** (docs/postgres-18.md): the old
  PostgreSQL 16 database (`pgdata-16`) and its dump
  (`pg-upgrade/dump-16.sql`) on the database's volume hold the secrets
  sealed under the key of the time and every role's password hash. Remove
  them ("After the upgrade" there) when you rotate, if you have not already.

For developers: a feature that stores a new sealed column adds one entry to
`ENCRYPTED_COLUMNS` in `encrypted-columns.ts` (the same AAD its service
uses) and a value of it to the seeding in `database-restore-check.int.test.ts`
and `encryption-key-rotation.int.test.ts`; the restore check and the rotation
then cover it.

### `OPTIO_CREDENTIAL_SECRET`

- **Derivation** (`credential-secret-service.ts`):
  - If `OPTIO_CREDENTIAL_SECRET` env var is set: used directly.
  - Otherwise: derived as `SHA-256("{OPTIO_ENCRYPTION_KEY}:credential-secret")`.
- **Helm template** (`secrets.yaml`, `.Values.credentialSecret` overrides the derivation):
  ```yaml
  OPTIO_CREDENTIAL_SECRET: { { printf "%s:credential-secret" .Values.encryption.key | sha256sum } }
  ```
  This ensures the Helm-deployed value matches the runtime derivation.
- **Purpose**: signs the API's credential endpoint. Agent pods get a per-scope key
  instead (`gitCredentialKey()` in `git-credential-scope.ts`, an HMAC of
  `OPTIO_ENCRYPTION_KEY`), so one pod's git credential can't be replayed by another.

### Webhook secrets

- **Inbound triggers** use two storage formats. Pylon, Alertmanager, Datadog
  and Jenkins send a bearer secret. Optio stores its SHA-256 digest and returns
  the secret only on creation. Use the randomly generated value. Generic
  webhook triggers with a signing key use AES-256-GCM in `trigger_signing_keys`,
  bound to the trigger ID by `trigger-signing-key|{id}`. Rotation and restore
  checks include this table.
- **Outbound webhooks** each have their own secret, stored AES-256-GCM encrypted
  in the database with AAD bound to `webhook:{url}:secret`.
- **GitHub inbound**: `GITHUB_WEBHOOK_SECRET` is stored as a global secret,
  configured during setup.

### GitHub App private key

- **Storage**: `GITHUB_APP_PRIVATE_KEY` env var, delivered via Kubernetes Secret.
- **Format**: PEM-encoded RSA private key.
- **Used for**: Signing 10-minute JWTs to obtain GitHub App installation tokens.

### Chart TLS certificates

With `postgresql.tls.enabled` / `redis.tls.enabled` (both on by default) the
chart generates, on first install, a self-signed CA (`optio-postgres-ca`,
`optio-redis-ca`) and a server certificate signed by it, in the Secrets
`<release>-postgres-tls` and `<release>-redis-tls`. Both keys are **RSA 4096**
(SHA-256 signatures), valid **3650 days**. That is the strongest Helm can make:
its `genPrivateKey` offers RSA 4096 or ECDSA P-256, nothing larger. Installs
made before this change have RSA 2048 and keep it until rotated. `helm upgrade`
reads the Secret back with `lookup` and re-emits it unchanged, so a release
keeps one CA. `helm template`, `--dry-run` and tools that render with them
(Argo CD) cannot look up and make a new certificate on every render: use your
own certificates there.

**Your own certificates** (cert-manager, for instance): a Secret with
`tls.crt`, `tls.key` and `ca.crt`, the server certificate naming
`<release>-postgres` (or `<release>-redis`), then

```yaml
postgresql:
  tls: { autoGenerateCert: false, existingSecret: optio-postgres-cert }
redis:
  tls: { autoGenerateCert: false, existingSecret: optio-redis-cert }
```

The chart then generates nothing and mounts that Secret wherever it used its
own: the server, the API's trust (`ca.crt`) and the backup job. PostgreSQL and
Redis read their certificate at start, so restart them after a renewal. Postgres
refuses to render without `existingSecret`; Redis with an empty one mounts a
Secret named `<release>-redis-tls`, which must then exist.

**Rotating the generated ones** (new CA, new key; a short interruption while
the pods restart). The release (`optio`), namespace (`optio`) and chart
(`helm/optio`) below are placeholders for yours; the upgrade takes several
seconds longer than usual while Helm generates the new RSA 4096 keys:

```bash
kubectl -n optio delete secret optio-postgres-tls optio-redis-tls
helm upgrade optio helm/optio -n optio --reuse-values
kubectl -n optio rollout restart deployment/optio-postgres deployment/optio-redis deployment/optio-api
```

---

## 4. Post-quantum posture

### Already PQ-safe

| Primitive                                       | Why it's safe                                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| AES-256-GCM (secrets at rest)                   | Grover's algorithm reduces effective security to 128 bits, still well above the security margin. No known quantum speedup for GCM authentication. |
| SHA-256 (session tokens, credential derivation) | Grover's reduces pre-image resistance to 128 bits. Collision resistance reduced to 2^128 (still sufficient).                                      |
| HMAC-SHA256 (webhooks, internal auth)           | Same SHA-256 reasoning; HMAC construction adds no quantum vulnerability.                                                                          |
| Kubernetes API TLS on K8s >= 1.33               | Go 1.24 defaults to X25519MLKEM768 hybrid key exchange. See [docs/pq-readiness.md](pq-readiness.md).                                              |
| Outbound TLS to PQ-capable servers              | Node.js / OpenSSL negotiate X25519MLKEM768 when the server supports it.                                                                           |

### In transit: what is hybrid today

Stated plainly, as measured on 2026-12-05 and, for the in-cluster Postgres
and Redis, 2026-12-06 (how: docs/pq-readiness.md):

- **Hybrid**: the API's own calls to any peer that offers `X25519MLKEM768`
  (Anthropic, OpenAI, Google, AWS, GitLab, Linear and others measured there),
  the API to kube-apiserver on K8s >= 1.33, the API to the in-cluster
  PostgreSQL 18 (the chart's default; an install on 16 is upgraded:
  docs/postgres-18.md), and the API to the in-cluster Redis (on an install
  upgraded with `--reuse-values`, only once its image is the one the chart
  now pins: docs/redis.md). In agent pods, the tools that
  offer the hybrid (Node, Claude Code, Codex, Gemini CLI, Copilot CLI,
  `cursor-agent`, `gh`, `glab`, the AWS CLI) offer it too; what they then
  negotiate with each peer was not measured per tool.
- **Not hybrid, in the chart**: the in-cluster Postgres only where it is kept
  on 16 (`postgresql.majorVersion: "16"`, or an install upgraded with
  `--reuse-values`): P-384 through `postgresql.tls.ecdhCurve`, or P-256 when
  the value is not set. Both groups are classical.
- **Not hybrid, in the images**: three things in the agent image offer
  classical groups only, to every peer, including the providers listed as
  hybrid above. They are git over HTTPS (also in the API image), OpenCode
  (its calls to the model provider carry prompts, source and the model
  credential) and `curl`. What each tool in an agent pod offers is in
  docs/pq-readiness.md, "Agent pods".
- **Not hybrid, at the peer**: GitHub (`api.github.com`, `github.com`,
  `codeload.github.com`, `ghcr.io`), Slack, Cursor, Pylon, PagerDuty,
  Microsoft Entra ID and the npm registry. Optio offers the hybrid; these
  servers pick a classical group.
- **Up to the operator**: the public edge and managed Postgres / Redis.

### Not PQ-safe today

| Primitive                                               | Exposure | Why it is not PQ-safe today                                                                                                                                                                                                                                          |
| ------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| In-cluster Postgres kept on 16 (P-384)                  | HNDL     | Only with `postgresql.majorVersion: "16"` or an upgrade with `--reuse-values`. PostgreSQL 16's `ssl_ecdh_curve` takes one classical curve: set to `X25519MLKEM768` the server logs `ECDH: unrecognized curve name`. 18, the default, is hybrid (docs/postgres-18.md) |
| In-cluster Redis on an earlier image (X25519)           | HNDL     | Only on an install upgraded with `--reuse-values`, which keeps the image it had; the image pinned before ran OpenSSL 3.3, and ML-KEM arrived in OpenSSL 3.5. `--reset-then-reuse-values` or `redis.image.tag` moves it to the hybrid image (docs/redis.md)           |
| git over HTTPS                                          | HNDL     | `git-remote-https` in the agent image (Ubuntu 24.04) and the API image (Debian bookworm) links `libcurl-gnutls`; to `gitlab.com`, which gives Node the hybrid, it negotiated classical ECDHE                                                                         |
| OpenCode and `curl` in agent pods                       | HNDL     | OpenCode's own TLS stack offers only `x25519`, `secp256r1` and `secp384r1`; `curl` uses the image's OpenSSL 3.0, which has no ML-KEM                                                                                                                                 |
| Outbound TLS to classical-only peers (GitHub and above) | HNDL     | The peer's servers choose the group                                                                                                                                                                                                                                  |
| Public edge                                             | HNDL     | Not hybrid unless the operator's ingress or load balancer is (docs/pq-readiness.md, "The public edge")                                                                                                                                                               |
| Codespaces pairing secret (X25519 sealed box)           | HNDL     | GitHub's API format                                                                                                                                                                                                                                                  |
| GitHub App JWT (RS256), FCM JWT (RS256), APNs (ES256)   | Forgery  | GitHub, Google and Apple define the token formats                                                                                                                                                                                                                    |
| OIDC and SAML sign-in                                   | Forgery  | The identity provider's keys and algorithms                                                                                                                                                                                                                          |
| Helm-generated Postgres/Redis TLS certificates          | Forgery  | Helm's key helpers make RSA (4096 at most) or P-256, and the chart asks for 3650 days. Either can take an operator's certificate (`postgresql.tls.existingSecret`, `redis.tls.existingSecret`); see [Chart TLS certificates](#chart-tls-certificates)                |
| Every public server certificate                         | Forgery  | The certificates seen on every leg are RSA or P-256                                                                                                                                                                                                                  |

The Envoy sidecar CA (Ed25519) is not in this table because the secret proxy
is disabled; it would be a forgery exposure if the feature returned.

### Releases are unsigned

Nothing Optio publishes carries a signature a consumer can verify against an
identity. The release and image workflows have no signing or attestation
step. What is and is not there, as inspected on the 0.26.11 release:

- **Images**: no signature (no cosign `.sig` or `.att` tag next to the image
  index). Each image index does carry BuildKit's default SLSA provenance
  attestation, one per platform, which `docker/build-push-action` attaches
  unasked (`docker buildx imagetools inspect <image> --format '{{json .Provenance}}'`
  shows it). It is a plain in-toto statement, not signed: it describes the
  build and authenticates nothing, because whoever could replace the image
  could replace it too.
- **Helm chart**: `helm package` and `helm push` with no provenance file. The
  OCI artifact holds the chart archive and nothing else.
- **Offline kit**: `offline/SHA256SUMS` is checked by `load-kit.sh`, but the
  file is not signed, so it shows damage and not substitution.

Whoever installs Optio trusts the registry account and the TLS connection to
it. This is a present-day gap, not a quantum one, and it is recorded here so
the inventory does not read as "not applicable".

### Context, December 2026

Two primary sources, as fetched on 2026-12-05; nothing beyond what they say
is claimed here.

- Anthropic's [lattice results](https://github.com/anthropics/formal-math/blob/main/lattices/README.md)
  include a quantum quasi-polynomial-time algorithm for search Module-LWE.
  Their README states: "The results are asymptotic, and the algorithms are
  not practical for the parameter sets of ML-KEM and ML-DSA."
- The Cryptography Incident Review Group's
  [statement of November 30, 2026](https://cirg.org/statements/1/) says "the
  reported attack falls far short of compromising the current NIST
  standards", recommends "continuing the transition to post-quantum
  cryptography", and encourages "hybrids that combine schemes based on
  different mathematical foundations".

`X25519MLKEM768` is such a hybrid (an elliptic curve and a lattice), which is
why it is the group this document measures against.

### Tracking issues

The earlier post-quantum work is under the
[`post-quantum` label](https://github.com/jonwiggins/optio/issues?q=label%3Apost-quantum).
Each of these is closed; together they put the current state in place:

- [#324](https://github.com/jonwiggins/optio/issues/324): Verify Node >= 22 and OpenSSL >= 3.5 across all container images
- [#325](https://github.com/jonwiggins/optio/issues/325): TLS observability: log and meter negotiated key-exchange group per upstream
- [#326](https://github.com/jonwiggins/optio/issues/326): TLS for in-cluster Postgres (`sslmode=verify-full`)
- [#327](https://github.com/jonwiggins/optio/issues/327): TLS for in-cluster Redis
- [#328](https://github.com/jonwiggins/optio/issues/328): Kubernetes 1.33+ as the minimum, for PQ TLS in the control plane
- [#329](https://github.com/jonwiggins/optio/issues/329): Algorithm version byte on encrypted blobs
- [#331](https://github.com/jonwiggins/optio/issues/331): The `Signer` interface for JWT and MAC operations
- [#332](https://github.com/jonwiggins/optio/issues/332): Envoy sidecar CA from RSA-2048 to Ed25519, 30-day validity
- [#333](https://github.com/jonwiggins/optio/issues/333): This document

### Crypto-agility

1. **Algorithm selectors**: `GITHUB_APP_JWT_ALG` and `OPTIO_ENVOY_CA_ALG`
   exist, and each has one usable value. `GITHUB_APP_JWT_ALG` accepts only
   `RS256` (anything else throws at the first JWT), which is also the only
   algorithm GitHub accepts. `OPTIO_ENVOY_CA_ALG` is passed to
   `openssl req -newkey` by the disabled sidecar's init script, unchecked, so
   it selects nothing in practice. `MlDsa65Signer` in
   `crypto/signer.ts` is a placeholder that throws. Node's crypto does have
   ML-DSA (`crypto.generateKeyPairSync("ml-dsa-65")`, `crypto.sign`, in the
   pinned Node); the placeholder is unimplemented because no service
   Optio signs for accepts an ML-DSA signature, not because Node lacks it.

2. **Ciphertext versioning**: `secret-service.ts` already includes algorithm
   version bytes (`ALG_AES_256_GCM_V1 = 0x01`, `ALG_AES_256_GCM_V2_AAD = 0x02`).
   This allows transparent migration to new encryption schemes without
   re-encrypting all existing data at once.

---

## 5. Compliance mapping

### CNSA 2.0 (NSA Commercial National Security Algorithm Suite 2.0)

| CNSA 2.0 requirement                    | Deadline           | Optio status                                                                                                                                                                         |
| --------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Prefer PQ algorithms for new software   | 2025               | Not met — AES-256 is in the suite; SHA-256, HMAC-SHA256 and the classical signatures in section 1 (RSA, P-256, set by other parties) are not                                         |
| Software/firmware signing: ML-DSA       | 2025               | Not met — releases are unsigned (section 4, "Releases are unsigned")                                                                                                                 |
| Web browsers/servers: ML-KEM + ML-DSA   | 2025               | Not met — the hybrid on the legs listed in section 4 is `X25519MLKEM768` (ML-KEM-768; the suite names ML-KEM-1024), the other legs are classical, and every certificate is classical |
| Traditional public-key exclusive disuse | 2033               | Not met — classical public-key algorithms remain in every place listed under "Not PQ-safe today"                                                                                     |
| Symmetric algorithms                    | No change required | Partial — AES-256 meets it. The hash does not: Optio uses SHA-256 (token hashes, key derivation, HMAC-SHA256, RS256), and the suite's hashes are SHA-384 and SHA-512                 |

The suite, in the words of the NSA-authored TLS profile
([draft-becker-cnsa2-tls-profile](https://datatracker.ietf.org/doc/draft-becker-cnsa2-tls-profile/)):
"ML-DSA-87 and ML-KEM-1024 together with SHA-384, SHA-512, AES-256, LMS, and
XMSS comprise the CNSA Suite 2.0." SHA-256 is not in that list. That is a
compliance gap and not a quantum exposure: section 4 explains why SHA-256
and HMAC-SHA256 keep about 128 bits of strength against a quantum computer.
The requirement names and deadlines in the table are carried from the earlier
version of this document and were not re-checked against NSA's own
publication.

### FIPS 140-3

Optio does **not** currently claim FIPS 140-3 compliance. Relevant considerations:

- **Node.js OpenSSL**: Node.js can be built with OpenSSL in FIPS mode
  (`--openssl-is-fips`), but the standard Node.js distribution is not FIPS-validated.
- **AES-256-GCM**: FIPS-approved algorithm (SP 800-38D).
- **SHA-256, HMAC-SHA256**: FIPS-approved (FIPS 180-4, FIPS 198-1).
- **Ed25519**: Included in FIPS 186-5 (2023), but the OpenSSL implementation
  used by the (disabled) Envoy sidecar may not be FIPS-validated.
- **RS256**: FIPS-approved (FIPS 186-4).

To achieve FIPS 140-3 compliance, Optio would need to:

1. Use a FIPS-validated Node.js build or OpenSSL provider
2. Ensure all crypto operations go through the validated module boundary
3. Restrict key sizes and algorithms to FIPS-approved values
4. Undergo formal validation (or use a validated crypto module)

---

## 6. How to verify PQ status in a running deployment

### Check TLS key exchange to upstream services

Use `tls.connect()` from inside the API pod to probe what key exchange group is
negotiated with a given upstream:

```bash
kubectl exec deploy/optio-api -n optio -- node -e '
const tls = require("tls");
const targets = [
  { host: "api.anthropic.com", port: 443 },
  { host: "api.github.com", port: 443 },
];
for (const t of targets) {
  const sock = tls.connect(t.port, t.host, { servername: t.host }, () => {
    const info = sock.getEphemeralKeyInfo?.();
    console.log(`${t.host}: group=${info?.name ?? "unknown"} proto=${sock.getProtocol()}`);
    sock.end();
  });
  sock.on("error", (e) => console.log(`${t.host}: error=${e.code}`));
}
'
```

If the upstream supports hybrid PQ, you will see `group=X25519MLKEM768` (the
name Node prints). A classical peer prints `X25519`, `prime256v1` or
`secp384r1`.

### Check with OpenSSL CLI

Run this from a machine whose `openssl` is 3.5 or later (`openssl version`),
not from the API pod: the API image's system `openssl` is Debian bookworm's
3.0.x, which answers `group 'X25519MLKEM768' cannot be set`. (Node in that
image bundles its own OpenSSL 3.5, which is why the `node` check above
works there.) macOS's `/usr/bin/openssl` is LibreSSL and does not know
`-brief`.

```bash
openssl s_client -connect api.github.com:443 -servername api.github.com \
  -groups X25519MLKEM768:X25519 -brief </dev/null 2>&1 \
  | grep -E 'Negotiated TLS1.3 group|Peer Temp Key'
```

A hybrid handshake prints `Negotiated TLS1.3 group: X25519MLKEM768`; a
classical one prints the group it fell back to, for example
`Peer Temp Key: X25519, 253 bits` (what `api.github.com` answers today).

### Check Postgres, Redis, Kubernetes and the public edge

`pq:smoke` reports the group each of the API's own TLS legs negotiates
(`DATABASE_URL`, `REDIS_URL`, the Kubernetes API server), connecting the way
the API does. The Kubernetes API server is not in the Node snippet above
because its certificate is signed by the cluster's CA, which that snippet
does not load: it would print an error, not a group. See
[docs/pq-readiness.md](pq-readiness.md), "Verification", for `pq:smoke` and
"The public edge" for the deployment's public URL. On K8s >= 1.33, the
expected group for the API server is `X25519MLKEM768`.

### Check Envoy sidecar CA algorithm

Not applicable while the secret proxy is disabled: no pod has a sidecar or
its CA. In a pod that had one, the certificate would be at
`/etc/envoy/ca/ca.crt` (`openssl x509 -in /etc/envoy/ca/ca.crt -noout -text`).

### Observability

`services/tls-observability.ts` reads the protocol and key-exchange group of
every TLS connection the API opens from its first byte (Redis over
`rediss://`, the Kubernetes API, undici / `fetch` and `node:https`), counts
them in `optio_tls_handshakes_total{leg,protocol,group}` and logs a line at
`info` the first time a leg shows a group ([pq-readiness.md, "Watching it in
production"](pq-readiness.md#watching-it-in-production)). It records no host,
address or URL. The Postgres leg, including the in-cluster one, starts TLS on an open socket that Node announces on no channel, so
it is not counted: use `pq:smoke` and the checks above for it.
