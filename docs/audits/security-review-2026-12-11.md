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
- Existing generic hooks with no signing key still accept unsigned requests.
  Set a key for sensitive work. Replace weak caller-chosen secrets and rotate
  any that may have been exposed through earlier database copies.
- The workspace dependency audit verified its existing Zod patch. The Pi
  audit and working-tree secret scan passed. The OpenClaw image retains
  [22 accepted node-tar advisories](../../scripts/audit-openclaw-image.mjs)
  for version 7.5.24. Avoid unpacking untrusted archives with that image.
  The compatibility exception remains open.
