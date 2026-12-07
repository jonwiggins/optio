# PostgreSQL 18 for the bundled database

The chart's own PostgreSQL is version 18. It is 18 for one reason above the
others: its TLS key exchange can use a **hybrid post-quantum group**.
PostgreSQL 16 takes a single classical curve (`ssl_ecdh_curve`; the chart set
P-384) and cannot be configured for one. PostgreSQL 18 has `ssl_groups`, a
list, and the chart passes

```
ssl_groups=X25519MLKEM768:X25519:secp384r1
```

so a client that offers `X25519MLKEM768` (X25519 with ML-KEM-768) gets it, and
one that does not falls back to X25519 or P-384. Optio's API (Node 26, OpenSSL
3.5), its migrations and the backup job's `pg_dump` / `pg_restore` / `psql`
all negotiate the hybrid group.

This covers the chart's PostgreSQL only (`postgresql.enabled: true`). A
managed or external database is not affected by any value here.

## What you get

| Install                                                                                                   | PostgreSQL                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A new install                                                                                             | 18.                                                                                                                                                                                                                                                                                                            |
| `helm upgrade` of an install on 16 (with a values file, `--reset-then-reuse-values`, Argo CD, Flux, Zarf) | 18: the database is **upgraded automatically** on the first start of 18 (below).                                                                                                                                                                                                                               |
| `helm upgrade --reuse-values` of an install on 16                                                         | Stays 16. `--reuse-values` keeps the previous chart's values, which have no `postgresql.majorVersion` and no PostgreSQL 18 image; the chart then runs 16. Use `--reset-then-reuse-values` (Helm 3.14+) to take the new default. `--reuse-values --set postgresql.majorVersion=18` is refused with that advice. |
| `postgresql.majorVersion: "16"`                                                                           | Stays 16, and nothing is upgraded: the opt-out.                                                                                                                                                                                                                                                                |

## Values

```yaml
postgresql:
  majorVersion: "18" # the default; "16" keeps PostgreSQL 16 and upgrades nothing
  image: # PostgreSQL 16: the server with "16", and the upgrade's dump of a 16 database with "18"
    repository: postgres
    tag: "16@sha256:…"
  image18: # PostgreSQL 18: the server with "18" (the backup job's too)
    repository: postgres
    tag: "18@sha256:…"
  tls:
    groups: "X25519MLKEM768:X25519:secp384r1" # ssl_groups (18 only); empty: PostgreSQL's default
    ecdhCurve: secp384r1 # ssl_ecdh_curve (16 only)
```

A wrong group name stops PostgreSQL from starting (`could not set group names
specified in ssl_groups`); the data is not touched. An image value with no
repository or tag fails the render. Keep `postgresql.image` a PostgreSQL 16
image: the upgrade dumps a 16 database with it, and refuses another version.

## The automatic upgrade from 16

PostgreSQL 18 cannot open a PostgreSQL 16 data directory. When the pod of
PostgreSQL 18 finds one on its volume, its init containers move the data with
a dump, before the server starts. **`pgdata` stays the 16 database until the
restored 18 one replaces it in a single atomic step**, so it is never empty or
missing, whatever happens in between:

1. **upgrade-dump**, in the PostgreSQL 16 image (`postgresql.image`, the image
   the database ran on): only if `pgdata/PG_VERSION` says 16 and no earlier
   upgrade finished. It checks that the volume has room (twice the data
   directory, a tenth more, and 512 MiB: the dump, the new database and the
   WAL the restore writes), starts PostgreSQL 16 on its Unix socket only (no
   TCP: nothing else can connect), dumps every database and every role with
   its password with `pg_dumpall` to `pg-upgrade/dump-16.sql` on the volume,
   stops the server cleanly and checks the dump is complete. It records which
   16 database the dump was made from (a checksum of its `pg_control` after
   the clean stop, which any later start of 16 changes). `pgdata` is not
   touched.
2. **upgrade-restore**, in the PostgreSQL 18 image: checks the room again
   against the dump's real size, makes a new cluster in `pg-upgrade/pgdata-18`
   exactly as the image initializes a new install (the same superuser and
   password, the same `pg_hba.conf`), starts it on its Unix socket only, with
   `max_wal_size=256MB`, restores the dump into it (stopping at the first
   error), refreshes the planner statistics, stops it cleanly and marks it
   `staged`. Then it **exchanges** it with `pgdata` in one system call
   (`renameat2(RENAME_EXCHANGE)`, GNU `mv --exchange`): `pgdata` goes from
   the 16 database to the 18 one with no moment in between. The 16 database
   is renamed `pgdata-16`, and `pg-upgrade/done` is written.
3. **check-data-version** checks that `pgdata` now holds an 18 database, and
   PostgreSQL 18 starts on it with its TLS settings.

The roles keep their passwords: the dump carries each role's password hash,
so `DATABASE_URL` and any role you made yourself work unchanged. Data
checksums are on in the new cluster (PostgreSQL 18's initdb default). Not
carried over (they live in files, not in the dump): a `postgresql.conf` or
`pg_hba.conf` edited by hand inside the old data directory, and settings made
with `ALTER SYSTEM` (`postgresql.auto.conf`). The chart passes its own
settings as arguments; set yours again on 18 if you had any. The old files
stay in `pgdata-16`.

A dump and a restore rewrite every table and rebuild every index, so the new
database does not depend on the old one's collation library (the reason it
is not `pg_upgrade`, which keeps the old files and indexes).

Neither temporary server writes a failed statement to the log
(`log_min_error_statement=panic`), and `psql` reports a restore error
tersely, without the statement: the role statements carry password hashes.

**Downtime.** The database takes no connections from the start of the dump
until the exchange: Optio is unavailable for that long, roughly the time to
dump and restore the database (on the test below, 2.4 GB of data directory
took under a minute). The API waits for the database at boot rather than
exiting, for up to 9 minutes, inside its 10-minute startup probe; a longer
upgrade restarts the API pod a few times, which is harmless.

**Before you upgrade**, take a backup anyway ([backup.md](backup.md)):

```bash
scripts/backup/backup-db.sh --namespace optio --reason pre-upgrade --to /secure/backups
```

The upgrade never deletes or changes the 16 database, but a copy off the
cluster costs nothing.

**While it runs, leave it alone**: no `helm rollback`, no
`helm upgrade --atomic` / `--rollback-on-failure` with a timeout shorter than
the upgrade, no `kubectl rollout undo`, no GitOps sync to an older revision,
and no `kubectl delete pod --force`. These throw the work away, and the next
start redoes it (below).

A forced delete can leave the old pod's containers running through their
grace period while the next pod starts on the same node and volume. Every
upgrade container and the server itself hold one lock on the volume (`flock`
on `.pg-upgrade.lock` at its root; the server holds it for its lifetime), so
the new pod's containers wait for the old ones to stop (their log says so)
and then carry on from where they left off. If the lock is still held after
10 minutes, the waiting container stops with nothing changed and the pod
restarts and waits again. The one case the lock cannot cover is the first
upgrade itself: the previous chart's server does not take the lock, so
**don't force-delete the previous chart's pod during the `helm upgrade` to
this chart**. If it keeps running while the new pod dumps the database,
whatever it writes after the dump is not in the 18 database (it is still in
`pgdata-16`).

### Safe to interrupt

A pod killed at any point (an eviction, a node restart, `kubectl delete pod`)
redoes or finishes the step it was in when it starts again:

- Until the exchange, `pgdata` is the 16 database, unchanged. A dump that
  failed or was cut short is removed (a full volume is not left full); a dump
  made from a 16 database that has run since (a rollback in between) is
  thrown away with whatever was restored from it, and made again.
- A half-restored cluster (not marked `staged`) is deleted and made again
  from the dump. It lives in `pg-upgrade/pgdata-18`, never in `pgdata`.
- A restored cluster is exchanged in without restoring again; an exchange
  that happened is finished (the rename to `pgdata-16`, `done`).

So the previous chart, or `majorVersion: "16"`, started on the volume at any
point finds either the 16 database (before the exchange: it runs on it, as
of the start of the upgrade plus anything written since) or the 18 one
(after: PostgreSQL 16 refuses to start on it, and the chart's check says
so). It never finds an empty `pgdata` to initialize.

### If the upgrade cannot finish

A failed dump or restore stops the pod in `Init:Error` /
`Init:CrashLoopBackOff`; the init container's log says why:

```bash
kubectl -n optio logs deploy/optio-postgres -c upgrade-dump
kubectl -n optio logs deploy/optio-postgres -c upgrade-restore
```

Until the exchange, **`pgdata` is still the 16 database**, so going back is
only a matter of running 16 on it:

```bash
helm upgrade optio helm/optio -n optio --reset-then-reuse-values --set postgresql.majorVersion=16
```

(or `helm rollback` to the previous chart). Fix the cause (usually room:
grow the volume), then set 18 again: a dump the 16 database has moved on
from is made again. To free the upgrade's files meanwhile:

```bash
kubectl -n optio exec deploy/optio-postgres -c postgres -- sh -c \
  'cd /var/lib/postgresql/data && test "$(cat pgdata/PG_VERSION)" = 16 && test ! -e pg-upgrade/done && rm -rf pg-upgrade && ls -la'
```

The exchange itself needs a file system with `renameat2(RENAME_EXCHANGE)`
(ext4, XFS, Btrfs, tmpfs and most block-storage CSI drivers; not NFS). On one
without it, upgrade-restore stops with `cannot exchange two directories
atomically` and `pgdata` still the 16 database: run 16 as above, and move
the data with a dump and a restore on a new volume instead
([backup.md](backup.md)).

### What you may see

All of these stop the pod before PostgreSQL starts, change nothing in
`pgdata`, and name the fix in the init container's log:

| Init container                     | Log                                                                     | What to do                                                                                                                          |
| ---------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `upgrade-dump`                     | `upgrading to PostgreSQL 18 needs about N MiB free on the volume …`     | Grow the volume (`postgresql.storage.size`, if its storage class can expand), or pin `majorVersion: "16"`.                          |
| `upgrade-dump`                     | `the dump failed (the error is above) and was removed.`                 | As above if the volume is full; otherwise "If the upgrade cannot finish".                                                           |
| `upgrade-restore`                  | `restoring needs about N MiB free on the volume …`                      | As above.                                                                                                                           |
| `upgrade-restore`                  | `the restore failed (above).`                                           | "If the upgrade cannot finish".                                                                                                     |
| `upgrade-dump`                     | `… pgdata-16 already exists: not upgrading next to it.`                 | An earlier upgrade's copy is in the way: see "Upgrading again", or pin 16.                                                          |
| `upgrade-dump`                     | `postgresql.image is PostgreSQL N …`                                    | Set `postgresql.image` back to a 16 image (a custom image of another version: pin `majorVersion: "16"` to keep running it).         |
| `check-image`                      | `postgresql.majorVersion is 18, but postgresql.image18 is PostgreSQL N` | Set `postgresql.image18` to an 18 image. (It runs first, so an 18 image that cannot be pulled stops the pod before anything moves.) |
| `check-data-version`               | `this volume holds a PostgreSQL N database …, and this image is …`      | Set `postgresql.majorVersion` to the database's version.                                                                            |
| `check-data-version`               | `… the automatic upgrade to 18 did not run: an earlier one finished`    | You went back to 16 (below) and asked for 18 again: see "Upgrading again".                                                          |
| `upgrade-dump` / `upgrade-restore` | `the temporary PostgreSQL N server did not accept connections …`        | The pod retries by itself; if it keeps failing, the server's log above it says why.                                                 |
| `upgrade-*`, `postgres`            | `….pg-upgrade.lock is still held after 600s.`                           | Another pod still runs on this volume (a forced delete?): find it on the node and let it stop. The pod retries by itself.           |

### After the upgrade

Check the version and the key exchange:

```bash
kubectl -n optio exec deploy/optio-postgres -c postgres -- sh -c \
  'psql -U optio -d optio -Atc "show server_version"; echo | openssl s_client -starttls postgres -connect 127.0.0.1:5432 2>/dev/null | grep "Negotiated TLS1.3 group"'
# 18.x
# Negotiated TLS1.3 group: X25519MLKEM768
```

**Disk.** The volume now holds the new database, the 16 database
(`pgdata-16`, its old size) and the dump (`pg-upgrade/dump-16.sql`): about
three times the database, until you remove the old two. They are kept so
that you can go back. They also hold the secrets sealed under the encryption
key of the time and every role's password hash: remove them when you are
sure you will not go back, and in any case when you rotate the encryption
key ([cryptography.md](cryptography.md#rotating-the-encryption-key)):

```bash
kubectl -n optio exec deploy/optio-postgres -c postgres -- sh -c \
  'cd /var/lib/postgresql/data && test "$(cat pgdata/PG_VERSION)" = 18 && test -e pg-upgrade/done && rm -rf pgdata-16 pg-upgrade && ls -la'
```

The release keeps `majorVersion: "18"`; nothing upgrades again.

## Staying on 16

Set `postgresql.majorVersion: "16"` (or keep upgrading with `--reuse-values`).
PostgreSQL 16 runs as before, with `ssl_ecdh_curve`, and nothing on the volume
moves. Its pod checks the data directory too: on an 18 database it refuses to
start and says to set 18, instead of PostgreSQL's own error.

## Going back to 16

Before the exchange there is nothing to move: see "If the upgrade cannot
finish". After it, until you remove `pgdata-16`, the 16 database is on the
volume as it was when the upgrade dumped it. Work done on 18 since then is
not in it (dump it first if you want to keep it; a dump made by 18 does not
restore into 16). The command below exchanges the two in one step, with the
PostgreSQL 18 image's GNU `mv` (BusyBox's cannot), and works from every state
the upgrade leaves after the exchange:

```bash
kubectl -n optio scale deploy/optio-api deploy/optio-postgres --replicas=0
kubectl -n optio wait --for=delete pod -l app=postgres --timeout=120s
kubectl -n optio run optio-pg-dirs --rm -i --restart=Never --image=postgres:18 --overrides='
{"spec":{"securityContext":{"runAsUser":999,"runAsGroup":999,"fsGroup":999},
 "containers":[{"name":"optio-pg-dirs","image":"postgres:18",
   "command":["sh","-c","cd /data && if [ ! -e pgdata-16 ] && [ -e pg-upgrade/staged ] && [ \"$(cat pg-upgrade/pgdata-18/PG_VERSION 2>/dev/null)\" = 16 ]; then mv -T pg-upgrade/pgdata-18 pgdata-16; fi; if [ \"$(cat pgdata/PG_VERSION)\" = 16 ]; then echo \"pgdata already holds the 16 database: nothing to move.\" >&2; exit 1; elif [ \"$(cat pgdata/PG_VERSION)\" = 18 ] && [ \"$(cat pgdata-16/PG_VERSION)\" = 16 ] && [ ! -e pgdata-18 ]; then mv -T --exchange pgdata pgdata-16 && mv -T pgdata-16 pgdata-18 && touch pg-upgrade/done && ls -l; else echo \"Not swapped: pgdata is not 18, pgdata-16 is not 16, or pgdata-18 exists.\" >&2; exit 1; fi"],
   "volumeMounts":[{"name":"data","mountPath":"/data"}]}],
 "volumes":[{"name":"data","persistentVolumeClaim":{"claimName":"optio-postgres-data"}}]}}'
helm upgrade optio helm/optio -n optio --reset-then-reuse-values --set postgresql.majorVersion=16
```

`helm upgrade` brings PostgreSQL and the API back, on the old database
(scaled to zero by hand, the API and PostgreSQL come back with the release's
replicas). Keep `majorVersion: "16"` in your values: the 18 database stays on
the volume as `pgdata-18` until you remove it. In an air-gapped cluster, use
your mirror of `postgresql.image18` for `--image` and `"image"`.

### Upgrading again

The upgrade runs once per volume: with `pg-upgrade/done` there, a 16 database
in `pgdata` is refused by 18, not upgraded a second time. To upgrade it again,
remove what the first upgrade left (`pg-upgrade` and `pgdata-18`) and set 18:

```bash
kubectl -n optio exec deploy/optio-postgres -c postgres -- sh -c \
  'cd /var/lib/postgresql/data && test "$(cat pgdata/PG_VERSION)" = 16 && rm -rf pg-upgrade pgdata-18 && ls -la'
helm upgrade optio helm/optio -n optio --reset-then-reuse-values --set postgresql.majorVersion=18
```

## Backups

`pg_dump` refuses a server newer than itself, so the backup job must run the
server's version. With `backup.image` left empty it does: the job uses
`postgresql.image18` for 18 and `postgresql.image` for 16. If you set
`backup.image` yourself, change it to a PostgreSQL 18 image with the upgrade.
Dumps made by 16 restore into 18 (`scripts/backup/restore-db.sh`); dumps made
by 18 do not restore into 16.

## Air-gapped installs

The offline kit and the Zarf package carry both images: 18 for the server, 16
for the upgrade of a 16 database. With your own mirror, mirror both and set
`postgresql.image18` and `postgresql.image` ([air-gapped.md](air-gapped.md)).

## What was tested

On Docker Desktop's Kubernetes, in a scratch namespace with throwaway
releases (December 2026, PostgreSQL 16.15 and 18.7, OpenSSL 3.5.9 in the 18
image):

- A new install comes up on 18; a client with OpenSSL 3.5 negotiates
  `X25519MLKEM768`.
- The v0.26.12 chart on 16 with 4 million rows, a second database and a role
  of its own, then `helm upgrade` to this chart with no version set: the pod
  upgraded the database by itself and came up on 18 with every row (counts
  and a checksum over the table equal), the second database, and both roles'
  passwords working over TLS (a wrong password refused).
- The same with the 16 server killed in the middle of the dump (18 MB of the
  dump written) and the 18 server killed in the middle of the restore: each
  time the init container failed, ran again, and finished with the data
  intact; the service had no endpoint until the restore was done.
- `helm rollback` to v0.26.12 in the middle of the restore: the previous
  chart's PostgreSQL 16 started on the untouched 16 database ("Skipping
  initialization", every row), took a write; `helm upgrade` again threw the
  old dump away, dumped again and came up on 18 with that write. Peak use of
  the volume during the upgrade: 5.2 GB for a 2.4 GB data directory (dump
  0.9 GB, new database 1.6 GB, WAL), under the room check's 5.6 GB free.
- `helm rollback` to v0.26.12 after the upgrade: PostgreSQL 16 refused the 18
  database (`FATAL: configuration file … contains errors`), no initdb. The
  way back above, as written, exchanged the two (a second run refused), and
  16 came up with both rows.
- `majorVersion: "16"` on the upgraded volume: refused, with the message
  above; set back to 18, it started with nothing run again. Removing
  `pgdata-16` and `pg-upgrade` as above, then restarting: fine.
- `helm upgrade --reuse-values` and `--set postgresql.majorVersion=16` from
  the v0.26.12 chart: both stay on 16 with the data, nothing moved.
- The API's migrations apply to an empty PostgreSQL 18 database, and the
  integration test tier passes against PostgreSQL 18.

The chart's tests (`scripts/deployment-packaging.test.mjs`) run the rendered
init containers against a stand-in volume. They kill the upgrade at every
command that changes the volume, start a stand-in for the previous chart's
PostgreSQL there (no check: it would initdb an empty `pgdata`), with and
without it writing, and check that it never finds `pgdata` empty and that the
next start finishes with every write. They also cover a dump made stale by a
rollback, failed dumps and restores (nothing left holding space, 16 starts),
a file system without the exchange, the room check, a `pgdata-16` in the
way, images of the wrong version, the way back above and a second upgrade
refused.

Not tested: S3 backup targets, a database larger than a few GB.
