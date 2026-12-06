# PostgreSQL 18 for the bundled database (opt-in)

The chart's own PostgreSQL is version 16 by default, and stays 16 unless you
ask for 18. PostgreSQL 18 is offered for one reason: its TLS key exchange can
use a **hybrid post-quantum group**. PostgreSQL 16 takes a single classical
curve (`ssl_ecdh_curve`; the chart sets P-384) and cannot be configured for
one. PostgreSQL 18 has `ssl_groups`, a list, and the chart passes

```
ssl_groups=X25519MLKEM768:X25519:secp384r1
```

so a client that offers `X25519MLKEM768` (X25519 with ML-KEM-768) gets it, and
one that does not falls back to X25519 or P-384. Optio's API (Node 26, OpenSSL
3.5), its migrations and the backup job's `pg_dump` / `pg_restore` / `psql`
all negotiate the hybrid group.

This covers the chart's PostgreSQL only (`postgresql.enabled: true`). A
managed or external database is not affected by any value here.

## Values

```yaml
postgresql:
  majorVersion: "18" # "16" is the default
  image18: # the image for 18, pinned by digest (the backup job's too)
    repository: postgres
    tag: "18@sha256:…"
  confirmEmptyStart: false # see "An existing install"
  tls:
    groups: "X25519MLKEM768:X25519:secp384r1" # ssl_groups; empty: PostgreSQL's default
```

`postgresql.tls.ecdhCurve` is read by 16 only, `postgresql.tls.groups` by 18
only. A wrong group name stops PostgreSQL from starting (`could not set group
names specified in ssl_groups`); the data is not touched.

Set these with a values file, or with `helm upgrade --reset-then-reuse-values`
(Helm 3.14 or newer). Plain `--reuse-values` keeps the previous chart's
values, which have no `image18` and no `tls.groups`: the chart refuses to
render 18 from them and says so.

## A new install

Set `postgresql.majorVersion: "18"` at install time. Nothing else differs.

## An existing install: dump, switch, restore

PostgreSQL 18 cannot open a PostgreSQL 16 data directory, and the chart does
not upgrade one in place. The data moves with a dump: take one with the backup
job on 16, switch to 18 (it starts **empty**), restore the dump into it.
Optio is unavailable, or looks like a new install, from the switch until the
restore finishes: do it in a maintenance window with no tasks running.

Before you start:

- Backups must be on (`backup.enabled: true`, [backup.md](backup.md)): the
  dump and the restore both run through the backup CronJob.
- The PostgreSQL volume keeps the old database next to the new one until you
  remove it, so it needs room for both.
- Keep `OPTIO_ENCRYPTION_KEY` as it is.

1. Dump the database, and copy the dump off the cluster:

   ```bash
   scripts/backup/backup-db.sh --namespace optio --reason pre-upgrade --to /secure/backups
   ```

2. Switch to 18, confirming that it may start empty:

   ```bash
   helm upgrade optio <chart> -n optio --reset-then-reuse-values \
     --set postgresql.majorVersion=18 --set postgresql.confirmEmptyStart=true
   kubectl -n optio rollout status deploy/optio-postgres
   kubectl -n optio logs deploy/optio-postgres -c check-data-version
   # optio: moved the PostgreSQL 16 database to /var/lib/postgresql/data/pgdata-16 (kept, not used). …
   ```

   The old database is not deleted or modified: its directory is renamed to
   `pgdata-16` on the same volume, and PostgreSQL 18 creates a new, empty
   database in `pgdata`.

3. Restore the dump into it:

   ```bash
   scripts/backup/restore-db.sh --namespace optio latest-pre-upgrade
   ```

   The job now runs PostgreSQL 18's `pg_restore`, which reads a dump made by 16. The restore stops the API, restores, starts the API and checks that the
   encryption key opens the stored secrets, as every restore does. It keeps
   the (empty) database it replaced as `optio_before_<time>`; drop it:

   ```bash
   kubectl -n optio exec deploy/optio-postgres -c postgres -- \
     psql -U optio -d postgres -c 'DROP DATABASE "optio_before_<time>"'
   ```

4. Check the version and the key exchange:

   ```bash
   kubectl -n optio exec deploy/optio-postgres -c postgres -- sh -c \
     'psql -U optio -d optio -Atc "show server_version"; echo | openssl s_client -starttls postgres -connect 127.0.0.1:5432 2>/dev/null | grep "Negotiated TLS1.3 group"'
   # 18.x
   # Negotiated TLS1.3 group: X25519MLKEM768
   ```

5. When you are sure you will not go back, remove the old database from the
   volume:

   ```bash
   kubectl -n optio exec deploy/optio-postgres -c postgres -- rm -rf /var/lib/postgresql/data/pgdata-16
   ```

Keep `postgresql.majorVersion: "18"` in your values from now on.
`confirmEmptyStart` is only read while the volume still holds another
version's database in `pgdata`; set it back to `false` after the upgrade.

## What the chart refuses

Both versions use the same volume and the same data directory
(`/var/lib/postgresql/data/pgdata`), so a server never starts next to another
version's database without meeting it:

| Situation                                                        | What happens                                                                                                                                                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `majorVersion: "18"`, the volume holds a 16 database             | The init container `check-data-version` exits with an explanation; the pod stays in `Init:Error`. Nothing on the volume changes. Set the version back to 16, or follow the procedure above. |
| The same with `confirmEmptyStart: true`                          | The 16 database is renamed to `pgdata-16` and 18 starts empty. If `pgdata-16` already exists, it refuses instead.                                                                           |
| `majorVersion: "18"`, but `image18` is not a PostgreSQL 18 image | `check-data-version` refuses before anything starts.                                                                                                                                        |
| `majorVersion: "16"` (or left out) after the move to 18          | PostgreSQL 16 does not start on the 18 database (`FATAL: configuration file … contains errors`); the pod restarts in a loop and the data is intact.                                         |
| A value other than 16 or 18                                      | `helm` refuses to render.                                                                                                                                                                   |

## Going back to 16

Until you remove `pgdata-16`, the old database is still on the volume as it
was at the switch. Work done on 18 since then is not in it (dump it first if
you want to keep it; a dump made by 18 does not restore into 16).

```bash
kubectl -n optio scale deploy/optio-api deploy/optio-postgres --replicas=0
kubectl -n optio wait --for=delete pod -l app=postgres --timeout=120s
kubectl -n optio run optio-pg-dirs --rm -i --restart=Never --image=busybox:1.36 --overrides='
{"spec":{"securityContext":{"runAsUser":999,"runAsGroup":999,"fsGroup":999},
 "containers":[{"name":"optio-pg-dirs","image":"busybox:1.36",
   "command":["sh","-c","cd /data && mv pgdata pgdata-18 && mv pgdata-16 pgdata && ls -l"],
   "volumeMounts":[{"name":"data","mountPath":"/data"}]}],
 "volumes":[{"name":"data","persistentVolumeClaim":{"claimName":"optio-postgres-data"}}]}}'
helm upgrade optio <chart> -n optio --reset-then-reuse-values \
  --set postgresql.majorVersion=16 --set postgresql.confirmEmptyStart=false
```

`helm upgrade` brings PostgreSQL and the API back. The claim is
`<release>-postgres-data`. The 18 database stays on the volume as `pgdata-18`
until you remove it (`rm -rf`, as in step 5).

## Backups

`pg_dump` refuses a server newer than itself, so the backup job must run the
server's version. With `backup.image` left empty it does: the job uses
`postgresql.image` for 16 and `postgresql.image18` for 18. If you set
`backup.image` yourself, change it to a PostgreSQL 18 image when you switch.
Dumps made by 16 restore into 18; dumps made by 18 do not restore into 16.

## Air-gapped installs

The offline kit and the Zarf package carry the PostgreSQL 16 image only.
Mirror the PostgreSQL 18 image into your registry and point
`postgresql.image18.repository` / `.tag` at it before switching.

## What was tested

On throwaway containers and a scratch namespace, with the images, arguments
and init scripts the chart renders (December 2026, PostgreSQL 18.7, OpenSSL
3.5.9 in the image):

- `ssl_groups=X25519MLKEM768:X25519:secp384r1` is accepted; the API's client
  options negotiate `X25519MLKEM768`; a client limited to X25519 or P-384
  still connects; one limited to P-256 is refused.
- The API's migrations apply to an empty PostgreSQL 18 database, and the
  integration test tier passes against PostgreSQL 18.
- The procedure above, from a PostgreSQL 16 database built by the migrations
  with rows and a sealed secret, to PostgreSQL 18 with the same rows and the
  secret still opening; and the way back.

Not tested: `backup-db.sh` / `restore-db.sh` against a whole Optio install on
PostgreSQL 18 in a cluster (the job script they run was), an upgrade with
tasks running, and S3 backup targets.
