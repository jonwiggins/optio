# The first half of the bundled PostgreSQL's automatic upgrade from 16 to 18
# (templates/postgres.yaml, the init container upgrade-dump;
# docs/postgres-18.md). Run with `bash -c <this>` in the PostgreSQL 16 image
# (postgresql.image), as PostgreSQL's user, before PostgreSQL 18 starts.
#
# Only when the data directory holds a PostgreSQL 16 database and no earlier
# upgrade finished: it checks the volume has room, starts PostgreSQL 16 on its
# Unix socket only (no TCP: nothing else can connect), dumps every database and
# role with pg_dumpall into pg-upgrade/dump-16.sql on the volume, and stops the
# server cleanly. pgdata is left exactly as it is: it stays the 16 database
# until upgrade-restore swaps the restored 18 one in, in one atomic exchange.
# So at no point is pgdata empty or missing, and an older chart (or a
# rollback) started on the volume at any point finds a database, never an
# empty directory to initialize.
#
# The dump is tied to the 16 database it was made from: the checksum of
# pgdata/global/pg_control after the clean stop, which any later start of
# PostgreSQL 16 changes. A dump (and an 18 cluster restored from it) that no
# longer matches, because the volume ran 16 again in between (a rollback), is
# thrown away and made again. Everything in pg-upgrade/ is made from pgdata,
# never the other way round. Killed at any point, it is safe to run again.
# shellcheck shell=bash
set -Eeo pipefail
# The dump holds every role's password hash: PostgreSQL's user only.
umask 077
data="${OPTIO_PG_VOLUME:-/var/lib/postgresql/data}"
dir="$data/pgdata"
up="$data/pg-upgrade"
say() { printf 'optio: upgrade-dump: %s\n' "$*" >&2; }
# pg_ctl's wait has been seen to return before the server accepted
# connections after a kill (a postmaster.pid left behind by the killed
# server): wait for the server on its Unix socket before using it.
ready() {
  local wait="${OPTIO_PG_READY_WAIT:-120}" i=0
  until pg_isready -q --username "$POSTGRES_USER" --dbname postgres; do
    i=$((i + 1))
    if [ "$i" -ge "$wait" ]; then
      say "the temporary PostgreSQL $1 server did not accept connections on its Unix socket within ${wait}s of starting (its log is above)."
      return 1
    fi
    sleep 1
  done
}
# One upgrade container at a time on this volume. Two can overlap: a pod
# deleted with --force leaves its containers running (bash as PID 1 ignores
# SIGTERM) while its replacement starts on the same node with the same
# volume. upgrade-dump and upgrade-restore take the same lock, flock(1) on
# .pg-upgrade.lock at the volume's root, and hold it until they exit (a kill
# releases it); the other waits for it, then decides everything again.
lock() {
  local wait="${OPTIO_PG_LOCK_WAIT:-600}"
  exec 9>> "$data/.pg-upgrade.lock"
  flock -n 9 && return 0
  say "another upgrade container (a pod deleted with --force, still running?) holds $data/.pg-upgrade.lock: waiting up to ${wait}s for it to stop."
  if ! flock -w "$wait" 9; then
    say "$data/.pg-upgrade.lock is still held after ${wait}s. Not starting; nothing was changed. The pod restarts and tries again; if this repeats, find the container holding it (kubectl get pods -A -o wide on this node) (docs/postgres-18.md)."
    exit 1
  fi
}

# Nothing to upgrade: no database (a new install) or not a PostgreSQL 16 one
# (18 is done; anything else is check-data-version's to refuse).
[ -e "$dir/PG_VERSION" ] || exit 0
[ "$(cat "$dir/PG_VERSION")" = 16 ] || exit 0
if [ -e "$up/done" ]; then
  say "an earlier upgrade finished ($up/done) and pgdata holds PostgreSQL 16 again: not upgrading it a second time."
  exit 0
fi
if [ -e "$data/pgdata-16" ]; then
  say "$data/pgdata-16 already exists: not upgrading next to it. Not starting; nothing was changed. pgdata still holds the 16 database: set postgresql.majorVersion to \"16\" to run it, and see docs/postgres-18.md (\"Upgrading again\")."
  exit 1
fi
image="$(postgres -V | sed -E 's/^[^0-9]*([0-9]+).*$/\1/')"
if [ "$image" != 16 ]; then
  say "postgresql.image is PostgreSQL $image; the upgrade dumps the 16 database with PostgreSQL 16's own pg_dumpall. Not starting; nothing was changed. pgdata still holds the 16 database: set postgresql.majorVersion to \"16\" to run it."
  exit 1
fi
lock
# Again, now that no other upgrade container can be changing the volume: one
# that held the lock may have finished the upgrade.
[ "$(cat "$dir/PG_VERSION" 2> /dev/null)" = 16 ] || exit 0
[ ! -e "$up/done" ] || exit 0
source_id() { sha256sum "$dir/global/pg_control" | awk '{print $1}'; }

# A dump made from this very database (nothing ran it since): keep it, and
# whatever upgrade-restore already made from it.
if [ -e "$up/dump-16.sql" ] && [ "$(cat "$up/source" 2> /dev/null)" = "$(source_id)" ]; then
  exit 0
fi
# Otherwise everything in pg-upgrade/ is stale or unfinished: made again.
rm -rf "$up/pgdata-18"
rm -f "$up/dump-16.sql.partial" "$up/dump-16.sql" "$up/source" "$up/staged" "$up/role"

# Room for the dump, the new database, and the WAL the restore writes
# (bounded by upgrade-restore's max_wal_size=256MB): twice the old data
# directory (its own WAL included), a tenth more, and 512 MiB.
used="$(du -sk "$dir" | awk '{print $1}')"
free="$(df -Pk "$data" | awk 'NR == 2 {print $4}')"
need=$((used * 2 + used / 10 + 524288))
if [ "$free" -lt "$need" ]; then
  say "upgrading to PostgreSQL 18 needs about $((need / 1024)) MiB free on the volume (about twice the database's $((used / 1024)) MiB), and it has $((free / 1024)) MiB. Not starting; nothing was changed. Grow the volume (postgresql.storage.size, if its storage class can expand), or set postgresql.majorVersion to \"16\" to keep running the 16 database (docs/postgres-18.md)."
  exit 1
fi

mkdir -p "$up"
# A dump that fails (a full disk, a killed server) is removed: it is never
# used, and must not hold the space PostgreSQL 16 needs if pinned back.
trap 'rm -f "$up/dump-16.sql.partial"; say "the dump failed (the error is above) and was removed. pgdata is still the PostgreSQL 16 database, unchanged: set postgresql.majorVersion to \"16\" to run it, and if the volume is full, grow it before upgrading (docs/postgres-18.md, \"If the upgrade cannot finish\")."' ERR
say "upgrading the PostgreSQL 16 database in $dir to 18: dumping it to $up/dump-16.sql ($((used / 1024)) MiB on disk)."
# The image's own entrypoint functions: the same socket-only server its
# initialization uses (listen_addresses='').
# shellcheck source=/dev/null
source "${OPTIO_PG_ENTRYPOINT:-/usr/local/bin/docker-entrypoint.sh}"
export PGDATA="$dir"
docker_setup_env
export PGPASSWORD="${PGPASSWORD:-$POSTGRES_PASSWORD}"
# A statement that fails is never written to the log (role statements carry
# password hashes).
docker_temp_server_start -c log_min_error_statement=panic 9>&-
if ! ready 16; then
  rm -f "$up/dump-16.sql.partial"
  say "Not dumping; pgdata is still the PostgreSQL 16 database, unchanged. The pod restarts and tries again; to run 16 meanwhile, set postgresql.majorVersion to \"16\" (docs/postgres-18.md, \"If the upgrade cannot finish\")."
  exit 1
fi
# The role the dump is taken as exists in any new cluster already (initdb
# makes it): the restore skips its one CREATE ROLE.
psql -X -At --no-password --username "$POSTGRES_USER" --dbname postgres \
  -c 'SELECT quote_ident(current_user)' > "$up/role"
pg_dumpall --no-password --username "$POSTGRES_USER" > "$up/dump-16.sql.partial"
docker_temp_server_stop
if ! grep -q 'PostgreSQL database cluster dump complete' < <(tail -n 5 "$up/dump-16.sql.partial"); then
  rm -f "$up/dump-16.sql.partial"
  say "pg_dumpall's output does not end as a complete dump. Not continuing; pgdata is unchanged."
  exit 1
fi
# The database as the dump left it (after the clean stop), then the dump.
source_id > "$up/source"
sync
mv "$up/dump-16.sql.partial" "$up/dump-16.sql"
sync
say "done: $up/dump-16.sql ($(du -sk "$up/dump-16.sql" | awk '{print int($1 / 1024)}') MiB); pgdata is still the 16 database."
