# The bundled PostgreSQL's data-directory check (templates/postgres.yaml, the
# init container check-data-version; docs/postgres-18.md). Run with `sh -c` in
# PostgreSQL's own image, as its user, before PostgreSQL 18 starts. It only
# reads: PostgreSQL 18 starts on an empty data directory or on a PostgreSQL 18
# database, and on anything else the pod stops here with nothing changed.
# Moving an older database aside is a step the operator runs by hand, once
# (docs/postgres-18.md): no value makes the chart do it, so no value left
# behind can make it happen again on a later start.
# shellcheck shell=sh
set -eu
want=18
# Where the pod mounts the volume (the chart's tests point it at a directory).
data="${OPTIO_PG_VOLUME:-/var/lib/postgresql/data}"
dir="$data/pgdata"
image="$(postgres -V | sed -E 's/^[^0-9]*([0-9]+).*$/\1/')"
if [ "$image" != "$want" ]; then
  echo "optio: postgresql.majorVersion is $want, but this image is PostgreSQL $image (postgresql.image18). Not starting." >&2
  exit 1
fi
# No database: PostgreSQL makes a new one.
[ -e "$dir/PG_VERSION" ] || exit 0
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
[ "$found" != "$want" ] || exit 0
cat >&2 <<MSG
optio: this volume holds a PostgreSQL $found database ($dir).
optio: PostgreSQL $want cannot open it, and the chart does not upgrade it in place.
optio: Not starting; nothing was changed. Either set postgresql.majorVersion back to "$found",
optio: or follow docs/postgres-18.md: with a dump taken and the API stopped, move this
optio: database aside on the volume, start PostgreSQL $want empty and restore the dump into it.
MSG
exit 1
