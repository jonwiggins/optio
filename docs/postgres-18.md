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
a dump, before the server starts:

1. **upgrade-dump**, in the PostgreSQL 16 image (`postgresql.image`, the image
   the database ran on): only if `pgdata/PG_VERSION` says 16 and no earlier
   upgrade finished. It checks that the volume has room (about twice the
   database's size on disk: the dump, and the new database), starts
   PostgreSQL 16 on its Unix socket only (no TCP: nothing else can connect),
   dumps every database and every role with its password with `pg_dumpall` to
   `pg-upgrade/dump-16.sql` on the volume, stops the server cleanly, checks the
   dump is complete, and renames the data directory `pgdata` to `pgdata-16`.
2. **upgrade-restore**, in the PostgreSQL 18 image: makes a new cluster in
   `pg-upgrade/pgdata-18` exactly as the image initializes a new install (the
   same superuser and password, the same `pg_hba.conf`), starts it on its Unix
   socket only, restores the dump into it (stopping at the first error),
   refreshes the planner statistics, stops it cleanly, marks it `staged`,
   moves it to `pgdata` and writes `pg-upgrade/done`.
3. **check-data-version** checks that `pgdata` now holds an 18 database, and
   PostgreSQL 18 starts on it with its TLS settings.

The roles keep their passwords: the dump carries each role's password hash,
so `DATABASE_URL` and any role you made yourself work unchanged. Data
checksums are on in the new cluster (PostgreSQL 18's initdb default). A
`postgresql.conf` or `pg_hba.conf` you edited by hand inside the old data
directory is not carried over (the chart passes its settings as arguments);
the old one stays in `pgdata-16`.

A dump and a restore rewrite every table and rebuild every index, so the new
database does not depend on the old one's collation library (the reason it
is not `pg_upgrade`, which keeps the old files and indexes).

**Downtime.** The database takes no connections from the start of the dump
until the restore is done: Optio is unavailable for that long. It is roughly
the time to dump and restore the database; on the test below, 2.4 GB of data
directory took under a minute. The API waits for the database at boot rather
than exiting (it retries until the database answers, up to 15 minutes, then
its startup probe restarts it), and starts within seconds of it.

**Before you upgrade**, take a backup anyway ([backup.md](backup.md)):

```bash
scripts/backup/backup-db.sh --namespace optio --reason pre-upgrade --to /secure/backups
```

The upgrade never deletes or changes the 16 database, but a copy off the
cluster costs nothing.

### Safe to interrupt

A pod killed at any point (an eviction, a node restart, `kubectl delete pod`)
redoes or finishes the step it was in when it starts again:

- Until the rename, `pgdata` is still the 16 database: the dump is made again
  from it. A dump counts only once it is complete and renamed into place.
- After the rename, the dump is complete and `pgdata` is empty. PostgreSQL 18
  never starts on that empty directory: the restore runs first, and a
  half-restored cluster (not marked `staged`) is deleted and made again from
  the dump. It lives in `pg-upgrade/pgdata-18`, never in `pgdata`.
- A restored cluster is moved into place without restoring again.

If the restore fails, the pod stops in `Init:Error` / `Init:CrashLoopBackOff`
with the 16 database (`pgdata-16`) and the dump untouched; its log says why:

```bash
kubectl -n optio logs deploy/optio-postgres -c upgrade-restore
```

Setting `postgresql.majorVersion: "16"` in the middle of an upgrade does not
start 16 on the empty `pgdata` either: the pod refuses, and says so. Set it
back to 18 to finish.

### What you may see

All of these stop the pod before PostgreSQL starts, change nothing, and name
the fix in the init container's log:

| Init container       | Log                                                                     | What to do                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `upgrade-dump`       | `upgrading to PostgreSQL 18 needs about N MiB free on the volume …`     | Grow the volume (`postgresql.storage.size`, if its storage class can expand), or pin `majorVersion: "16"`.                          |
| `upgrade-dump`       | `… pgdata-16 already exists: not upgrading over it.`                    | An earlier upgrade's copy is in the way: move it off the volume's top level, or pin 16.                                             |
| `upgrade-dump`       | `postgresql.image is PostgreSQL N …`                                    | Set `postgresql.image` back to a 16 image.                                                                                          |
| `check-image`        | `postgresql.majorVersion is 18, but postgresql.image18 is PostgreSQL N` | Set `postgresql.image18` to an 18 image. (It runs first, so an 18 image that cannot be pulled stops the pod before anything moves.) |
| `check-data-version` | `this volume holds a PostgreSQL N database …, and this image is …`      | Set `postgresql.majorVersion` to the database's version.                                                                            |
| `check-data-version` | `… the automatic upgrade to 18 did not run: an earlier one finished`    | You went back to 16 (below) and asked for 18 again: see "Upgrading again".                                                          |

### After the upgrade

Check the version and the key exchange:

```bash
kubectl -n optio exec deploy/optio-postgres -c postgres -- sh -c \
  'psql -U optio -d optio -Atc "show server_version"; echo | openssl s_client -starttls postgres -connect 127.0.0.1:5432 2>/dev/null | grep "Negotiated TLS1.3 group"'
# 18.x
# Negotiated TLS1.3 group: X25519MLKEM768
```

**Disk.** The volume now holds the new database, the 16 database
(`pgdata-16`, its old size) and the dump (`pg-upgrade/dump-16.sql`, typically
somewhat less): about three times the database, until you remove the old two.
They are kept so that you can go back. When you are sure you will not:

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

Until you remove `pgdata-16`, the 16 database is on the volume as it was
before the upgrade. Work done on 18 since then is not in it (dump it first if
you want to keep it; a dump made by 18 does not restore into 16).

```bash
kubectl -n optio scale deploy/optio-api deploy/optio-postgres --replicas=0
kubectl -n optio wait --for=delete pod -l app=postgres --timeout=120s
kubectl -n optio run optio-pg-dirs --rm -i --restart=Never --image=busybox:1.36 --overrides='
{"spec":{"securityContext":{"runAsUser":999,"runAsGroup":999,"fsGroup":999},
 "containers":[{"name":"optio-pg-dirs","image":"busybox:1.36",
   "command":["sh","-c","cd /data && if [ \"$(cat pgdata/PG_VERSION)\" = 18 ] && [ \"$(cat pgdata-16/PG_VERSION)\" = 16 ] && [ ! -e pgdata-18 ]; then mv pgdata pgdata-18 && mv pgdata-16 pgdata && ls -l; else echo \"Not swapped: pgdata is not 18, pgdata-16 is not 16, or pgdata-18 exists.\" >&2; exit 1; fi"],
   "volumeMounts":[{"name":"data","mountPath":"/data"}]}],
 "volumes":[{"name":"data","persistentVolumeClaim":{"claimName":"optio-postgres-data"}}]}}'
helm upgrade optio helm/optio -n optio --reset-then-reuse-values --set postgresql.majorVersion=16
```

`helm upgrade` brings PostgreSQL and the API back, on the old database. Keep
`majorVersion: "16"` in your values: the 18 database stays on the volume as
`pgdata-18` until you remove it.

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
- `majorVersion: "16"` on the upgraded volume: refused, with the message
  above; set back to 18, it started with nothing run again. Removing
  `pgdata-16` and `pg-upgrade` as above, then restarting: fine.
- `helm upgrade --reuse-values` and `--set postgresql.majorVersion=16` from
  the v0.26.12 chart: both stay on 16 with the data, nothing moved.
- The API's migrations apply to an empty PostgreSQL 18 database, and the
  integration test tier passes against PostgreSQL 18.

The chart's tests (`scripts/deployment-packaging.test.mjs`) run the rendered
init containers against a stand-in volume: each kill point, the room check, a
`pgdata-16` in the way, an image of the wrong version, the way back above
and a second upgrade refused.

Not tested: S3 backup targets, a database larger than a few GB.
