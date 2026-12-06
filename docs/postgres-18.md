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
  tls:
    groups: "X25519MLKEM768:X25519:secp384r1" # ssl_groups; empty: PostgreSQL's default
```

`postgresql.tls.ecdhCurve` is read by 16 only, `postgresql.tls.groups` by 18
only. A wrong group name stops PostgreSQL from starting (`could not set group
names specified in ssl_groups`); the data is not touched. An image value with
no repository or tag fails the render.

Set these with a values file, or with `helm upgrade --reset-then-reuse-values`
(Helm 3.14 or newer). Plain `--reuse-values` keeps the previous chart's
values, which have no `image18` and no `tls.groups`: the chart refuses to
render 18 from them and says so.

## A new install

Set `postgresql.majorVersion: "18"` at install time. Nothing else differs.

## An existing install: dump, switch, restore

PostgreSQL 18 cannot open a PostgreSQL 16 data directory, and the chart does
not upgrade one in place. The data moves with a dump: take one with the backup
job on 16, switch to 18, move the 16 database aside on the volume by hand, let
18 start **empty**, and restore the dump into it. Optio is unavailable from
step 1 until the restore (step 5) starts the API again: do it in a
maintenance window.

**The API stays stopped from before the switch until the restore is done.**
Between the move and the restore the database is empty, and an API serving
it treats the deployment as a new install while Redis still holds the old
one's state:

- No account is a deployment admin, so the one-time **setup token** opens the
  Sign-in setup again (`setupTokenUsable`). The token is the old one: it stays
  in Redis (or in `OPTIO_SETUP_TOKEN`) and in old API logs, and whoever has it
  could make themselves deployment admin.
- Sign-in configured in the app (Settings → Access → Sign-in) is gone with the
  database, so with no OAuth provider in the environment the deployment is in
  bootstrap mode.
- With an OAuth provider in the environment, the first person to sign in gets
  the deployment's first workspace, the founding workspace whose admins stand
  in for a deployment admin.

The restore below starts the API itself, on the restored database: the API
never serves the empty one.

Before you start:

- Backups must be on (`backup.enabled: true`, [backup.md](backup.md)): the
  dump and the restore both run through the backup CronJob.
- The PostgreSQL volume keeps the old database next to the new one until you
  remove it, so it needs room for both.
- Keep `OPTIO_ENCRYPTION_KEY` as it is.
- Note the API's replica count (`api.replicas`, 1 by default): step 6 puts it
  back.

The commands use the release `optio` in the namespace `optio` and the chart
at `helm/optio`; put yours in. With another release name, the Deployments are
`<release>-api` and `<release>-postgres` and the claim
`<release>-postgres-data`, and the backup scripts need `--release <release>`.

1. Stop the API:

   ```bash
   kubectl -n optio scale deploy/optio-api --replicas=0
   kubectl -n optio wait --for=delete pod -l app=optio-api --timeout=300s
   ```

   Nothing writes to the database from here on, so the dump has everything.
   With `api.autoscaling.enabled`, this holds too: an autoscaler does not
   scale a Deployment that is at zero, and `helm upgrade` does not set its
   replicas.

2. Dump the database, and copy the dump off the cluster:

   ```bash
   scripts/backup/backup-db.sh --namespace optio --reason pre-upgrade --to /secure/backups
   ```

3. Switch to 18, keeping the API at zero:

   ```bash
   helm upgrade optio helm/optio -n optio --reset-then-reuse-values \
     --set postgresql.majorVersion=18 --set api.replicas=0
   kubectl -n optio get pods -l app=postgres
   # optio-postgres-…   0/1   Init:Error (or Init:CrashLoopBackOff)
   kubectl -n optio logs deploy/optio-postgres -c check-data-version
   # optio: this volume holds a PostgreSQL 16 database (/var/lib/postgresql/data/pgdata).
   # …
   ```

   PostgreSQL 18 refuses the 16 database and changes nothing (the init
   container `check-data-version`). Without `--set api.replicas=0`, the
   upgrade would start the API again.

4. Move the 16 database aside on the volume, and start 18 empty:

   ```bash
   kubectl -n optio scale deploy/optio-postgres --replicas=0
   kubectl -n optio wait --for=delete pod -l app=postgres --timeout=120s
   kubectl -n optio run optio-pg-dirs --rm -i --restart=Never --image=busybox:1.36 --overrides='
   {"spec":{"securityContext":{"runAsUser":999,"runAsGroup":999,"fsGroup":999},
    "containers":[{"name":"optio-pg-dirs","image":"busybox:1.36",
      "command":["sh","-c","cd /data && if [ \"$(cat pgdata/PG_VERSION)\" = 16 ] && [ ! -e pgdata-16 ]; then mv pgdata pgdata-16 && ls -l; else echo \"Not moved: pgdata is not a PostgreSQL 16 database, or pgdata-16 exists.\" >&2; exit 1; fi"],
      "volumeMounts":[{"name":"data","mountPath":"/data"}]}],
    "volumes":[{"name":"data","persistentVolumeClaim":{"claimName":"optio-postgres-data"}}]}}'
   kubectl -n optio scale deploy/optio-postgres --replicas=1
   kubectl -n optio rollout status deploy/optio-postgres
   ```

   The old database is not deleted or modified: its directory is renamed to
   `pgdata-16` on the same volume, and PostgreSQL 18 creates a new, empty
   database in `pgdata`. The move is the only step that lets 18 start empty,
   and it does so once: run again, it finds an 18 database in `pgdata` and
   refuses. Nothing in the chart moves a database: if `pgdata` later holds
   another version's database again (you went back to 16, or restored a
   volume snapshot from before the switch), 18 refuses it as in step 3.

5. Restore the dump into it:

   ```bash
   scripts/backup/restore-db.sh --namespace optio latest-pre-upgrade
   ```

   The job now runs PostgreSQL 18's `pg_restore`, which reads a dump made by 16. With the API at zero, the script restores, then starts the API at one
   replica on the restored database and checks that the encryption key opens
   the stored secrets. It keeps the (empty) database it replaced as
   `optio_before_<time>`; drop it:

   ```bash
   kubectl -n optio exec deploy/optio-postgres -c postgres -- \
     psql -U optio -d postgres -c 'DROP DATABASE "optio_before_<time>"'
   ```

6. Put the API's replica count back in the release (yours, if not 1):

   ```bash
   helm upgrade optio helm/optio -n optio --reset-then-reuse-values --set api.replicas=1
   ```

   Until you do, the release still says `api.replicas=0`, and the next
   `helm upgrade` would stop the API again.

7. Check the version and the key exchange:

   ```bash
   kubectl -n optio exec deploy/optio-postgres -c postgres -- sh -c \
     'psql -U optio -d optio -Atc "show server_version"; echo | openssl s_client -starttls postgres -connect 127.0.0.1:5432 2>/dev/null | grep "Negotiated TLS1.3 group"'
   # 18.x
   # Negotiated TLS1.3 group: X25519MLKEM768
   ```

8. When you are sure you will not go back, remove the old database from the
   volume:

   ```bash
   kubectl -n optio exec deploy/optio-postgres -c postgres -- rm -rf /var/lib/postgresql/data/pgdata-16
   ```

Keep `postgresql.majorVersion: "18"` in your values from now on.

## What the chart refuses

Both versions use the same volume and the same data directory
(`/var/lib/postgresql/data/pgdata`), so a server never starts next to another
version's database without meeting it:

| Situation                                                            | What happens                                                                                                                                                                                                   |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `majorVersion: "18"`, `pgdata` holds a 16 (or any other) database    | The init container `check-data-version` exits with an explanation; the pod stays in `Init:Error`. Nothing on the volume changes, whatever the values say. Set the version back, or follow the procedure above. |
| `majorVersion: "18"`, `pgdata/PG_VERSION` is not a plain number      | The same: refused, nothing changed.                                                                                                                                                                            |
| `majorVersion: "18"`, but `image18` is not a PostgreSQL 18 image     | `check-data-version` refuses before anything starts.                                                                                                                                                           |
| `majorVersion: "16"` (or left out) after the move to 18              | PostgreSQL 16 does not start on the 18 database (`FATAL: configuration file … contains errors`); the pod restarts in a loop and the data is intact.                                                            |
| A version other than 16 or 18, or an image with no repository or tag | `helm` refuses to render.                                                                                                                                                                                      |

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
   "command":["sh","-c","cd /data && if [ \"$(cat pgdata/PG_VERSION)\" = 18 ] && [ \"$(cat pgdata-16/PG_VERSION)\" = 16 ] && [ ! -e pgdata-18 ]; then mv pgdata pgdata-18 && mv pgdata-16 pgdata && ls -l; else echo \"Not swapped: pgdata is not 18, pgdata-16 is not 16, or pgdata-18 exists.\" >&2; exit 1; fi"],
   "volumeMounts":[{"name":"data","mountPath":"/data"}]}],
 "volumes":[{"name":"data","persistentVolumeClaim":{"claimName":"optio-postgres-data"}}]}}'
helm upgrade optio helm/optio -n optio --reset-then-reuse-values --set postgresql.majorVersion=16
```

`helm upgrade` brings PostgreSQL and the API back, on the old database. The
18 database stays on the volume as `pgdata-18` until you remove it (`rm -rf`,
as in step 8).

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
- The procedure above, every command as written (with the release and
  namespace renamed), on a whole Optio release installed by `helm install` in
  a scratch namespace: PostgreSQL 16 with the migrations, rows and secrets
  sealed with the encryption key → `backup-db.sh` → `helm upgrade` to 18
  refused by `check-data-version` → the move → `restore-db.sh` into 18 (the
  API first started on the restored database; the key opens every secret)
  → TLS group `X25519MLKEM768`. Then the way back to 16; a later switch to 18
  on the 16 database, refused again with nothing moved; and the whole
  procedure a second time with `api.autoscaling` on (the autoscaler leaves
  the API at zero), ending with step 8.
- The check itself in the image's own shell (`dash`): a `PG_VERSION` that is
  empty, `18 `, ` 18`, or `18` with extra lines is refused.

Not tested: an upgrade with tasks running, and S3 backup targets.
