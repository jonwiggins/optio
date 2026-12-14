# Independent updater journal

[The operation module](../scripts/update-operation.ts) is a library for a future
trusted updater. Ask Optio and Overview still provide **read-only previews**.
There is no installation endpoint, updater service, CLI enrollment command or
cluster adapter in this change. The application, model, tools and agent pods
have no access to this journal.

The library runs on Node 26. Exercise the journal with simulated adapters and a
temporary directory using `node --test scripts/update-operation.test.mjs`.
The suite includes a worker process that exits during an apply. No release,
credential, database backup or cluster is required.

## Ownership and storage

An operator must independently enroll a single Helm release. The installation
UUID identifies one cluster, namespace UID, Helm release and deployment UID.
Keep its state on one protected, durable, local POSIX volume in the updater's
own trust boundary. Restrict the directory to the updater account (mode 0700).
Keep all parent directories and the trusted binaries outside writable agent
paths. This design depends on SQLite process locks. Network filesystems,
replicated directory copies, simultaneous hosts and automatic journal
recreation are unsupported.

Use `initializeJournal(directory, installationId)` exactly once during
enrollment. `openUpdater(directory, installationId, ports)` reopens that
installation. A missing journal, lost volume or uncertain state needs operator
recovery. Never initialize a fresh volume or restore an older journal to retry
a pending update. Back up the journal as sensitive operator data.

## Approval and identity

A trusted operator interface must show and verify the exact update before
collecting a single confirmation. The dispatcher uses `accept(plan)`. A
duplicate request with identical fields returns the existing result. SQLite
atomically consumes the approval ID, writes the first audit event and
reserves the single active operation. No acknowledgment is due until this
transaction commits.

`approvalFingerprint(plan)` is SHA-256 over UTF-8 JSON with a versioned domain
and fixed field order. It binds the operation, installation, approval ID,
actor UUID, deadline in epoch milliseconds, Helm revision, both stable
version and commit pairs, rollback choice and three SHA-256 digests.

- The baseline digest binds the verified deployment identity, current chart
  and image pins, storage and database major, effective configuration,
  immutable Secret references, admission policy and protected backup target.
- The manifest digest covers `JSON.stringify(manifest)` of the parsed
  [attested release](update-manifest.md) in its signed field order.
- The render digest commits to the permitted render and its exact diff. The
  adapter must reject unexpected hooks, privileges, resources, drift, local
  images, unsupported migrations or an unverified prior revision.

The hash alone grants no authority. The trusted `authorized` adapter must look
up the exact protected approval, validate the actor and fingerprint and
recheck revocation. Require an explicitly authorized human session or a
paired OS helper with verified user presence. Reject delegated messages,
chat text and personal access tokens. Never pass bearer credentials, private
keys or signatures into the plan. Approval lasts at most 30 minutes.
Authorization for status and cancellation belongs at the trusted boundary
too. The library is unsuitable as a public request handler.

## Running and recovering

A supervisor polls `active()`, then calls `advance(id)`. Call `status(id)`
for the operation UUID, phase, versions and cancellation flag. Use `cancel(id)`
to record cancellation up to dispatch. A cancellation is acknowledged as
complete only after the runner has resolved any admission pause. Keep calling
`advance` while waiting, verifying or releasing admission. Back off on a busy
database. Close each handle after outstanding calls finish.

A separate SQLite write lock serializes attempts across processes even while
the worker awaits external calls. Process exit releases the lock. Each
attempt acquires a strictly increasing journal fence. Every state-changing
adapter must scope writes to that installation and operation, reject stale
fences at the receiving end, enforce timeouts and perform its own atomic
precondition checks. Never steal the lock from a sleeping worker or retry a
timed-out Helm dispatch. A supervisor may terminate a stuck worker and then
reconcile durable intent.

| Phase                  | Contract for the trusted adapters                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Waiting                | Honor the local update switch. Check activity across all replicas and workspaces. Resolve the current published stable release independently. Reject withdrawn or stale releases. Supply raw OCI buffers and a protected proof directory. The runner verifies the bundle and artifacts, requires reviewed compatibility and compares the inspected live baseline and render to the plan. |
| Pausing and backing up | Pause admission durably without cancelling work. Confirm the operation owns the pause and all work remains idle. Reconcile prior pause or backup attempts by operation ID. Verify a fresh off-cluster protected backup, checksum and catalog. Recheck the release, live render, idle state, approval and deadline.                                                                       |
| Applying and verifying | Persist intent before dispatch. Apply only the verified chart bytes and digest pins, enforcing the expected revision, ownership, approved diff and deadline at dispatch. On restart or lost acknowledgment, observe the installed revision and digests. Never send a second apply.                                                                                                       |
| Rolling back           | After a definitive failure of this exact target, require explicit opt-in and independent proof for this release pair, including a signed rollback policy and the verified prior artifacts. The current manifest alone cannot authorize rollback. Record intent before the sole attempt. Never restore data automatically.                                                                |
| Resuming               | Before success, verify the exact target or rollback, all replicas and image digests, application version, API, web, PostgreSQL and Redis. Release only this operation's pause. Repeated release after a lost acknowledgment must be safe.                                                                                                                                                |
| Recovery               | A failed or indeterminate observation, unsafe rollback or unsuccessful recovery keeps the installation reserved for a human. Investigate the actual release and journal before any further action.                                                                                                                                                                                       |

The private audit log joins each transition's time, operation and fence with
the immutable plan and actor. It excludes raw adapter errors, user content,
Helm values and credentials. A future deployment still requires real adapter
implementations, admission control, authorization and audit delivery, and a
disposable two-replica upgrade and recovery drill before enabling installation.
