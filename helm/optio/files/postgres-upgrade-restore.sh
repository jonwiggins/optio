# The second half of the bundled PostgreSQL's automatic upgrade from 16 to 18
# (templates/postgres.yaml, the init container upgrade-restore;
# docs/postgres-18.md). Run with `bash -c <this>` in the PostgreSQL 18 image
# (postgresql.image18), as PostgreSQL's user, after upgrade-dump, which has
# checked that pg-upgrade/dump-16.sql was made from the 16 database now in
# pgdata (and thrown it away otherwise).
#
# It makes a new PostgreSQL 18 cluster in pg-upgrade/pgdata-18 the way the
# image initializes one (same superuser, password and pg_hba.conf), starts it
# on its Unix socket only, restores the dump into it (roles with their
# passwords, every database), stops it cleanly and marks it restored
# (pg-upgrade/staged). Then it swaps it with pgdata in one atomic exchange
# (renameat2 RENAME_EXCHANGE, `mv --exchange`): pgdata goes from the 16
# database to the 18 one with no moment in between, and the 16 database is
# renamed pgdata-16. Before the exchange pgdata is the 16 database; after it,
# an 18 one, which PostgreSQL 16 refuses to start on. Nothing ever finds an
# empty pgdata to initialize, this chart or an older one.
#
# Killed at any point it is safe to run again: a cluster not marked restored
# is only ever made from the dump, so it is removed and made again; a
# restored one is swapped in; a swap that happened is finished. A restore that
# fails stops the pod here with pgdata still the 16 database, untouched.
# shellcheck shell=bash
set -Eeo pipefail
# The dump holds every role's password hash: PostgreSQL's user only.
umask 077
data="${OPTIO_PG_VOLUME:-/var/lib/postgresql/data}"
dir="$data/pgdata"
up="$data/pg-upgrade"
stage="$up/pgdata-18"
say() { printf 'optio: upgrade-restore: %s\n' "$*" >&2; }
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
version() { cat "$1/PG_VERSION" 2> /dev/null || true; }
finish() {
  sync
  touch "$up/done"
  sync
  say "done: PostgreSQL 18 starts on the restored database. The 16 database ($data/pgdata-16) and the dump ($up/dump-16.sql) stay on the volume until you remove them (docs/postgres-18.md)."
}

[ ! -e "$up/done" ] || exit 0
[ -e "$up/dump-16.sql" ] || exit 0
lock
[ ! -e "$up/done" ] || exit 0
[ -e "$up/dump-16.sql" ] || exit 0
# Swapped, then killed: pgdata is the restored 18 database.
if [ -e "$up/staged" ] && [ "$(version "$dir")" = 18 ]; then
  if [ "$(version "$stage")" = 16 ] && [ ! -e "$data/pgdata-16" ]; then
    mv -T "$stage" "$data/pgdata-16"
  fi
  if [ ! -e "$stage" ] && [ "$(version "$data/pgdata-16")" = 16 ]; then
    finish
    exit 0
  fi
fi
if [ "$(version "$dir")" != 16 ]; then
  say "a dump is waiting to be restored ($up/dump-16.sql), but $dir does not hold the PostgreSQL 16 database it was made from. Not starting; nothing was changed (docs/postgres-18.md)."
  exit 1
fi
image="$(postgres -V | sed -E 's/^[^0-9]*([0-9]+).*$/\1/')"
if [ "$image" != 18 ]; then
  say "postgresql.image18 is PostgreSQL $image, not 18. Not starting; nothing was changed."
  exit 1
fi

if [ -e "$up/staged" ] && [ "$(version "$stage")" = 18 ]; then
  say "the restored PostgreSQL 18 database is ready; swapping it in."
else
  # An attempt that did not finish: its cluster holds only part of the dump.
  rm -f "$up/staged"
  rm -rf "$stage"
  # Room for the new database: as large as the old one or the dump,
  # whichever is larger, plus the restore's WAL (max_wal_size below) and a
  # margin. upgrade-dump checked an estimate; this is the dump's real size.
  dumped="$(du -sk "$up/dump-16.sql" | awk '{print $1}')"
  old="$(du -sk "$dir" | awk '{print $1}')"
  free="$(df -Pk "$data" | awk 'NR == 2 {print $4}')"
  need=$((dumped > old ? dumped : old))
  need=$((need + need / 10 + 524288))
  if [ "$free" -lt "$need" ]; then
    say "restoring needs about $((need / 1024)) MiB free on the volume (the dump is $((dumped / 1024)) MiB, the 16 database $((old / 1024)) MiB), and it has $((free / 1024)) MiB. Not starting; pgdata is still the PostgreSQL 16 database, unchanged: set postgresql.majorVersion to \"16\" to run it, and grow the volume (docs/postgres-18.md, \"If the upgrade cannot finish\")."
    exit 1
  fi
  # A restore that fails (an error in the dump, a full disk) removes its
  # half-made cluster, so it holds no space PostgreSQL 16 needs if pinned
  # back; pgdata is still the 16 database.
  trap '[ -e "$up/staged" ] || rm -rf "$stage"; say "the restore failed (above). pgdata is still the PostgreSQL 16 database, unchanged: set postgresql.majorVersion to \"16\" to run it while you look into it (docs/postgres-18.md, \"If the upgrade cannot finish\")."' ERR
  say "restoring $up/dump-16.sql into a new PostgreSQL 18 database ($stage). pgdata stays the 16 database until the restore has succeeded."
  # shellcheck source=/dev/null
  source "${OPTIO_PG_ENTRYPOINT:-/usr/local/bin/docker-entrypoint.sh}"
  export PGDATA="$stage"
  docker_setup_env
  docker_create_db_directories
  docker_init_database_dir
  pg_setup_hba_conf
  export PGPASSWORD="${PGPASSWORD:-$POSTGRES_PASSWORD}"
  # The WAL a restore writes stays near max_wal_size (upgrade-dump counted
  # it), and a statement that fails is never written to the log (role
  # statements carry password hashes).
  docker_temp_server_start -c max_wal_size=256MB -c log_min_error_statement=panic 9>&-
  if ! ready 18; then
    pg_ctl -D "$PGDATA" -m immediate stop > /dev/null 2>&1 || true
    rm -rf "$stage"
    say "Not restoring; the half-made cluster was removed. pgdata is still the PostgreSQL 16 database, unchanged. The pod restarts and tries again; to run 16 meanwhile, set postgresql.majorVersion to \"16\" (docs/postgres-18.md, \"If the upgrade cannot finish\")."
    exit 1
  fi
  # initdb made the role the dump was taken as: skip its CREATE ROLE (in the
  # roles section, before the first \connect); its ALTER ROLE still sets its
  # attributes and password. Any other error stops the restore; psql reports
  # it tersely, without the statement's text.
  role="$(cat "$up/role")"
  awk -v skip="CREATE ROLE $role;" '
    !connected && !skipped && $0 == skip { skipped = 1; next }
    /^\\connect / { connected = 1 }
    { print }
  ' "$up/dump-16.sql" |
    psql -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=terse -v SHOW_CONTEXT=never \
      --no-password --username "$POSTGRES_USER" --dbname postgres > /dev/null
  # Fresh planner statistics (a dump carries none); a failure here only warns.
  vacuumdb --all --analyze-only --quiet --no-password --username "$POSTGRES_USER" ||
    say "vacuumdb --analyze-only failed; PostgreSQL gathers statistics on its own over time."
  docker_temp_server_stop
  sync
  touch "$up/staged"
  sync
fi
# The one step that changes pgdata: an atomic exchange, never a gap.
if ! mv -T --exchange "$stage" "$dir"; then
  say "this volume's file system cannot exchange two directories atomically, so the restored database was not swapped in. Not starting; pgdata is still the 16 database: set postgresql.majorVersion to \"16\" to run it, and see docs/postgres-18.md (\"If the upgrade cannot finish\")."
  exit 1
fi
sync
mv -T "$stage" "$data/pgdata-16"
finish
