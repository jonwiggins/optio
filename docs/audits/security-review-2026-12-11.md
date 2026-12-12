# Security review, 11 December 2026

This review follows up on the [October audit](security-audit-2026-10-26.md).
It covers inbound triggers and Local hooks, with regression checks for identity,
workspace access, WebSockets, pod privileges and Git credentials. It covers
the working tree and local test services. Deployed infrastructure, mobile
clients and production credentials were outside the review.

## Changes

- Generic webhook senders must sign the exact HTTP body. The receiver
  previously verified a serialization of parsed JSON. The tests cover UTF-8,
  whitespace, malformed signatures and a signature for different bytes.
- The database previously held trigger secrets in plaintext. Pylon,
  Alertmanager, Datadog and Jenkins now store SHA-256 digests. Generic HMAC
  keys use AES-256-GCM bound to the trigger ID and participate in key rotation
  and restore checks. The API refuses delivery if a configured key is missing.
  Tests cover migration, concurrent startup, edits, rotation, redaction and
  deletion.
- The Local daemon previously relied on loopback and a terminal ID. Each
  terminal now receives a random 32-byte token. The hook sends it in a header,
  and the daemon checks it before accepting session, transcript or attention
  updates. Processes in that terminal share its environment and remain trusted.

## Deployment and remaining risk

- Follow the [upgrade and rollback notes](../trigger-delivery.md#authenticating-incoming-hooks).
  Upgrade the Local CLI and restart the daemon when active terminals can be
  stopped safely.
- On the second pass, the web UI started generating signing keys by default.
  Deployments can [require signatures](../trigger-delivery.md#requiring-signatures-across-a-deployment)
  for all generic hooks. Until enabled, keyless hooks still accept unsigned
  requests. Replace weak caller-chosen secrets and rotate
  any that may have been exposed through earlier database copies.
- The workspace dependency audit verified its existing Zod patch. The Pi
  audit and working-tree secret scan passed. The OpenClaw image retains
  [22 accepted node-tar advisories](../../scripts/audit-openclaw-image.mjs)
  for version 7.5.24. Avoid unpacking untrusted archives with that image.
  The compatibility exception remains open.

## Follow-up verification

The second pass started from the merge of #952. The browser test creates and
edits a signed trigger, checks that reads omit the key and verifies a delivery
with the original key. The API test checks that the deployment policy blocks
a keyless trigger before any work starts. Helm tests cover both containers.
The sign-in, credential storage, outbound URL, proxy and browser origin
regression suites passed.

A separate lockfile for OpenClaw 2026.12.9 still brought in tar 7.5.22
under npm. Its production audit reported three high and thirteen moderate
findings. The deployed dependency pins and exception list are unchanged.
