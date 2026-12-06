# The second half of the bundled PostgreSQL's automatic upgrade from 16 to 18
# (templates/postgres.yaml, the init container upgrade-restore;
# docs/postgres-18.md). Run with `bash -c <this>` in the PostgreSQL 18 image
# (postgresql.image18), as PostgreSQL's user, after upgrade-dump.
#
# Only when upgrade-dump left a complete dump (pg-upgrade/dump-16.sql) and the
# upgrade is not done: it makes a new PostgreSQL 18 cluster in
# pg-upgrade/pgdata-18 the way the image initializes one (same superuser,
# password and pg_hba.conf), starts it on its Unix socket only, restores the
# dump into it (roles with their passwords, every database), stops it cleanly,
# and only then moves it into place as pgdata and writes pg-upgrade/done.
# PostgreSQL 18 starts (and takes connections) only after that: never on an
# empty or half-restored database.
#
# Killed at any point it is safe to run again: a cluster not marked restored
# (pg-upgrade/staged) is only ever made from the dump, so it is removed and
# made again; a restored one is moved into place. A restore that fails stops
# the pod here, with the 16 database (pgdata-16) and the dump untouched.
# shellcheck shell=bash
set -Eeo pipefail
# The dump holds every role's password hash: PostgreSQL's user only.
umask 077
data="${OPTIO_PG_VOLUME:-/var/lib/postgresql/data}"
dir="$data/pgdata"
up="$data/pg-upgrade"
stage="$up/pgdata-18"
say() { printf 'optio: upgrade-restore: %s\n' "$*" >&2; }

[ ! -e "$up/done" ] || exit 0
[ -e "$up/dump-16.sql" ] || exit 0
if [ -e "$dir/PG_VERSION" ]; then
  # Moved into place, then killed before writing done.
  if [ -e "$up/staged" ] && [ "$(cat "$dir/PG_VERSION")" = 18 ] && [ ! -e "$stage" ]; then
    touch "$up/done"
    sync
    exit 0
  fi
  say "a dump is waiting to be restored ($up/dump-16.sql), but $dir already holds a database. Not starting; nothing was changed (docs/postgres-18.md)."
  exit 1
fi
image="$(postgres -V | sed -E 's/^[^0-9]*([0-9]+).*$/\1/')"
if [ "$image" != 18 ]; then
  say "postgresql.image18 is PostgreSQL $image, not 18. Not starting; nothing was changed."
  exit 1
fi

if [ -e "$up/staged" ] && [ -e "$stage/PG_VERSION" ]; then
  say "the restored PostgreSQL 18 database is ready; moving it into place."
else
  # An attempt that did not finish: its cluster holds only part of the dump.
  rm -f "$up/staged"
  rm -rf "$stage"
  say "restoring $up/dump-16.sql into a new PostgreSQL 18 database ($stage)."
  # shellcheck source=/dev/null
  source "${OPTIO_PG_ENTRYPOINT:-/usr/local/bin/docker-entrypoint.sh}"
  export PGDATA="$stage"
  docker_setup_env
  docker_create_db_directories
  docker_init_database_dir
  pg_setup_hba_conf
  export PGPASSWORD="${PGPASSWORD:-$POSTGRES_PASSWORD}"
  docker_temp_server_start
  # initdb made the role the dump was taken as: skip its CREATE ROLE (in the
  # roles section, before the first \connect); its ALTER ROLE still sets its
  # attributes and password. Any other error stops the restore.
  role="$(cat "$up/role")"
  awk -v skip="CREATE ROLE $role;" '
    !connected && !skipped && $0 == skip { skipped = 1; next }
    /^\\connect / { connected = 1 }
    { print }
  ' "$up/dump-16.sql" |
    psql -X -q -v ON_ERROR_STOP=1 --no-password --username "$POSTGRES_USER" --dbname postgres > /dev/null
  # Fresh planner statistics (a dump carries none); a failure here only warns.
  vacuumdb --all --analyze-only --quiet --no-password --username "$POSTGRES_USER" ||
    say "vacuumdb --analyze-only failed; PostgreSQL gathers statistics on its own over time."
  docker_temp_server_stop
  sync
  touch "$up/staged"
  sync
fi
# pgdata is the empty directory upgrade-dump (or init-data-perms) made.
[ ! -d "$dir" ] || rmdir "$dir"
mv "$stage" "$dir"
sync
touch "$up/done"
sync
say "done: PostgreSQL 18 starts on the restored database. The 16 database ($data/pgdata-16) and the dump ($up/dump-16.sql) stay on the volume until you remove them (docs/postgres-18.md)."
