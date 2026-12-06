# The first half of the bundled PostgreSQL's automatic upgrade from 16 to 18
# (templates/postgres.yaml, the init container upgrade-dump;
# docs/postgres-18.md). Run with `bash -c <this>` in the PostgreSQL 16 image
# (postgresql.image), as PostgreSQL's user, before PostgreSQL 18 starts.
#
# Only when the data directory holds a PostgreSQL 16 database and no earlier
# upgrade finished: it checks the volume has room, starts PostgreSQL 16 on its
# Unix socket only (no TCP: nothing else can connect), dumps every database and
# role with pg_dumpall into pg-upgrade/dump-16.sql on the volume, stops the
# server cleanly, and renames the data directory to pgdata-16. Nothing is
# deleted: pgdata-16 and the dump stay until the operator removes them.
# upgrade-restore then makes the PostgreSQL 18 database from the dump.
#
# Killed at any point it is safe to run again: until the rename, pgdata is
# still the 16 database and the dump is made again from it (the dump only
# counts once complete and renamed into place); after the rename, pgdata is
# empty, the dump is complete, and this has nothing left to do.
# shellcheck shell=bash
set -Eeo pipefail
# The dump holds every role's password hash: PostgreSQL's user only.
umask 077
data="${OPTIO_PG_VOLUME:-/var/lib/postgresql/data}"
dir="$data/pgdata"
up="$data/pg-upgrade"
old="$data/pgdata-16"
say() { printf 'optio: upgrade-dump: %s\n' "$*" >&2; }

# Nothing to upgrade: no database (a new install, or the upgrade's own empty
# pgdata after the rename) or not a PostgreSQL 16 one (18 is done; anything
# else is check-data-version's to refuse).
[ -e "$dir/PG_VERSION" ] || exit 0
[ "$(cat "$dir/PG_VERSION")" = 16 ] || exit 0
if [ -e "$up/done" ]; then
  say "an earlier upgrade finished ($up/done) and pgdata holds PostgreSQL 16 again: not upgrading it a second time."
  exit 0
fi
if [ -e "$old" ]; then
  say "$old already exists: not upgrading over it. Not starting; nothing was changed. Move it off the volume's top level, or set postgresql.majorVersion to \"16\" (docs/postgres-18.md)."
  exit 1
fi
image="$(postgres -V | sed -E 's/^[^0-9]*([0-9]+).*$/\1/')"
if [ "$image" != 16 ]; then
  say "postgresql.image is PostgreSQL $image; the upgrade dumps the 16 database with PostgreSQL 16's own pg_dumpall. Not starting; nothing was changed."
  exit 1
fi

# Room for the dump and the new database, each up to the old one's size
# (a dump left by an attempt that did not finish is replaced below).
used="$(du -sk "$dir" | awk '{print $1}')"
free="$(df -Pk "$data" | awk 'NR == 2 {print $4}')"
left="$({ cat "$up/dump-16.sql.partial" "$up/dump-16.sql" 2>/dev/null || true; } | wc -c | awk '{print int($1 / 1024)}')"
free=$((free + left))
need=$((used * 2 + 65536))
if [ "$free" -lt "$need" ]; then
  say "upgrading to PostgreSQL 18 needs about $((need / 1024)) MiB free on the volume (twice the database's $((used / 1024)) MiB), and it has $((free / 1024)) MiB. Not starting; nothing was changed. Grow the volume (postgresql.storage.size, if its storage class can expand), or set postgresql.majorVersion to \"16\" (docs/postgres-18.md)."
  exit 1
fi

mkdir -p "$up"
# A dump from an attempt that did not finish is made again from pgdata.
rm -f "$up/dump-16.sql.partial" "$up/dump-16.sql"
say "upgrading the PostgreSQL 16 database in $dir to 18: dumping it to $up/dump-16.sql ($((used / 1024)) MiB on disk)."
# The image's own entrypoint functions: the same socket-only server its
# initialization uses (listen_addresses='').
# shellcheck source=/dev/null
source "${OPTIO_PG_ENTRYPOINT:-/usr/local/bin/docker-entrypoint.sh}"
export PGDATA="$dir"
docker_setup_env
export PGPASSWORD="${PGPASSWORD:-$POSTGRES_PASSWORD}"
docker_temp_server_start
# The role the dump is taken as exists in any new cluster already (initdb
# makes it): the restore skips its one CREATE ROLE.
psql -X -At --no-password --username "$POSTGRES_USER" --dbname postgres \
  -c 'SELECT quote_ident(current_user)' > "$up/role"
pg_dumpall --no-password --username "$POSTGRES_USER" > "$up/dump-16.sql.partial"
docker_temp_server_stop
if ! grep -q 'PostgreSQL database cluster dump complete' < <(tail -n 5 "$up/dump-16.sql.partial"); then
  say "pg_dumpall's output does not end as a complete dump. Not continuing; pgdata is unchanged."
  exit 1
fi
sync
mv "$up/dump-16.sql.partial" "$up/dump-16.sql"
sync
# The 16 database is set aside, never deleted; PostgreSQL 18 gets an empty pgdata.
mv "$dir" "$old"
mkdir -m 700 "$dir"
sync
say "done: the 16 database is now $old, its dump $up/dump-16.sql ($(du -sk "$up/dump-16.sql" | awk '{print int($1 / 1024)}') MiB)."
