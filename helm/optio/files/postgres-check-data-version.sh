# The bundled PostgreSQL's data-directory check (templates/postgres.yaml, the
# init container check-data-version; docs/postgres-18.md). Run with
# `sh -c <this> check-data-version [<major>]` in the image the server runs, as
# its user, just before the server starts. It only reads: the server starts on
# an empty data directory or on a database of its own major version, and on
# anything else the pod stops here with one explanation and nothing changed.
# <major>, when given, is the version the release asks for (18): an image of
# another version is refused too. The automatic upgrade from 16 runs before
# this (postgres-upgrade-dump.sh, postgres-upgrade-restore.sh); what reaches
# this check is what it would not upgrade.
# shellcheck shell=sh
set -eu
want="${1:-}"
# Where the pod mounts the volume (the chart's tests point it at a directory).
data="${OPTIO_PG_VOLUME:-/var/lib/postgresql/data}"
dir="$data/pgdata"
up="$data/pg-upgrade"
image="$(postgres -V | sed -E 's/^[^0-9]*([0-9]+).*$/\1/')"
if [ -n "$want" ] && [ "$image" != "$want" ]; then
  echo "optio: postgresql.majorVersion is $want, but this image is PostgreSQL $image (postgresql.image18). Not starting." >&2
  exit 1
fi
if [ ! -e "$dir/PG_VERSION" ]; then
  # No database. PostgreSQL makes a new one, unless an upgrade to 18 is
  # under way: the upgrade never leaves pgdata empty, so something else
  # emptied it, and a new, empty database must not serve in its place.
  if [ -e "$up/dump-16.sql" ] && [ ! -e "$up/done" ]; then
    cat >&2 <<MSG
optio: pgdata is empty, but an upgrade to PostgreSQL 18 is under way ($up/dump-16.sql): the database should be in pgdata.
optio: Not starting PostgreSQL $image on an empty database; nothing was changed. Look for it on the volume (pgdata-16, $up/pgdata-18) before anything else (docs/postgres-18.md, "If the upgrade cannot finish").
MSG
    exit 1
  fi
  exit 0
fi
# The file exactly as written (a trailing "x" keeps command substitution from
# dropping newlines), less the one newline PostgreSQL ends it with.
found="$(cat "$dir/PG_VERSION"; echo x)"
found="${found%x}"
found="${found%
}"
case "$found" in
  '' | *[!0-9]*)
    echo "optio: $dir/PG_VERSION does not hold a PostgreSQL version number. Not starting; nothing was changed (docs/postgres-18.md)." >&2
    exit 1
    ;;
esac
[ "$found" != "$image" ] || exit 0
if [ "$found" = 16 ] && [ "$image" = 18 ]; then
  cat >&2 <<MSG
optio: this volume holds a PostgreSQL 16 database ($dir), and the automatic upgrade to 18 did not run: an earlier one finished ($up/done).
optio: Not starting; nothing was changed. Set postgresql.majorVersion to "16" to run this database, or, to upgrade it again, move $up and $data/pgdata-18 (if there) off the volume's top level (docs/postgres-18.md).
MSG
elif [ "$found" = 16 ] || [ "$found" = 18 ]; then
  cat >&2 <<MSG
optio: this volume holds a PostgreSQL $found database ($dir), and this image is PostgreSQL $image.
optio: Not starting; nothing was changed. Set postgresql.majorVersion to "$found" (docs/postgres-18.md).
MSG
else
  cat >&2 <<MSG
optio: this volume holds a PostgreSQL $found database ($dir), and this image is PostgreSQL $image.
optio: Not starting; nothing was changed. The chart runs PostgreSQL 16 or 18: move this database's data with a dump (docs/postgres-18.md).
MSG
fi
exit 1
