# Durable trigger delivery

**Work → Trigger history** (`/work/deliveries`) shows pending, started, failed and
skipped deliveries. A successful delivery means its work was created; execution
may still be queued or running. Private delivery history follows work ownership.
Only an actor allowed to run the work can retry a failed dispatch.

Signed workspace receivers verify and normalize events, then persist them in
`trigger_events` **before** returning success. If persistence fails, the receiver
returns an error so the sender can retry. Provider delivery IDs deduplicate
receipts; sources without an ID use a digest of their normalized payload. Slack
retry headers do not suppress a delivery that was never persisted.

A background worker matches events and creates one `trigger_occurrences` row per
matching trigger. Matching errors retry with backoff. Schedule advancement and
creation of its occurrence commit in the same transaction; a failed insert rolls
both back. The scheduler keeps its existing missed-tick behavior: after downtime
it creates the due occurrence and advances to the next future tick, rather than
replaying every missed cron interval.

Each occurrence's UUID is also the created run, Local terminal or persistent
agent message ID. If dispatch crashes after creating the target, the next attempt
recovers that same target. Postgres row locks coordinate replicas. Dispatch is
serialized within each API process to bound database connections while a receipt
transaction holds a lock and the target writes on another connection. BullMQ
wakes the poller; Postgres owns the pending work.

Dispatch failures retry up to eight times with exponential backoff, capped at
five minutes. A firing that an [agent team](agent-teams.md)'s limits refuse fails at
once with that reason, and its sender gets `202 { queued: false, deliveryId }`. Failed occurrences remain available for an explicit retry, using
the original identity. Deleted or disabled triggers/targets are skipped. Ownership changes also skip pending dispatch, so it cannot silently run with a different owner’s credentials. History retains the original name; manual retry checks current ownership too. Ticket
trigger occurrences deduplicate by trigger plus ticket source and external ID.
The trigger's `last_fired_at` now records actual dispatch, not schedule advancement.

A scheduled Task runs once per ticket at a time. When a firing carries a ticket
(a Linear, Jira, GitHub, Sentry or ticket event) and the Task already has an
unfinished run for that ticket, nothing starts: the occurrence is `skipped`, with
the run that holds the ticket in its result. The run records the ticket in
`tasks.trigger_ticket` (`linear:ENG-123`), and a unique index over unfinished runs
keeps two near-simultaneous events from both starting one. A completed, failed or
cancelled run doesn't block a new one, so assigning the issue again for follow-up
work starts a run. Retrying a finished run still starts it; if a newer run holds
the ticket by then, the retried one gives the ticket up. Set `oncePerTicket: false` in the trigger's config to start a
run on every firing. Self-secret endpoints answer a skipped delivery with
`202 { skipped: true, reason }`.

Generic and per-trigger self-secret webhook endpoints still return the existing
run/task/terminal response on immediate success. If dispatch fails after durable
acceptance, they return `202 { queued: true, deliveryId }`. To make sender retries
idempotent, supply an `Idempotency-Key` header (scoped to that trigger); without
one, each authenticated request is a new firing. This header does not replace
signature or shared-secret authentication.

Completed payloads are cleared after one day. Completed receipt identities and
history are retained for 90 days, so deduplication is bounded by that retention.
Pending and failed deliveries retain their payload for recovery. The history API
never returns payloads or trigger secrets. GitHub's auxiliary ticket/PR event
handling retains its existing receipt path; this durable queue covers trigger
fan-out.

## Authenticating incoming hooks

New generic webhooks in the web UI start with a random signing key. Copy
it before saving. To secure an existing hook, edit its work and choose
**Generate signing key**. **Replace signing key** rotates it on save.
An ordinary edit keeps the current key. API clients set `config.secret`
through the trigger API. A read returns `hasSecret` when a key is set.

Send `X-Optio-Signature` as the hex HMAC-SHA256 of the exact HTTP body,
using the literal key text as the HMAC key. Serialize JSON once, then sign
and send those same bytes, including any trailing newline.

### Requiring signatures across a deployment

By default, existing unsigned hooks and API-created hooks without keys keep
working. On a deployment that allows them, **Allow unsigned requests** opts
out for a new hook. Anyone who knows that URL can start work.

To require signatures, first configure a key and update the sender for every
generic hook you use. Then set Helm `webhook.requireSigned: true` or set
`OPTIO_REQUIRE_SIGNED_WEBHOOKS=true` on the API and web containers. The API
enforces this at delivery time. Generic hooks without a key return HTTP 401
and start no work, even if created by a manifest, MCP or an older client.
You can still save these hooks and add keys later. Other webhook providers
keep their own authentication rules.

### Storage upgrade

On upgrade, the database migration hashes existing Pylon, Alertmanager,
Datadog and Jenkins tokens. The API encrypts generic signing keys at startup
before serving requests. Existing senders keep their secrets. Use the normal
Recreate deployment so old API instances do not read the new storage formats.
Older API versions cannot read them. To roll back, restore the matching
pre-upgrade backup. Protect that backup as it still contains plaintext keys.
