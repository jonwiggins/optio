# The bundled PostgreSQL's data-directory check (templates/postgres.yaml, the
# init container check-data-version; docs/postgres-18.md). Run with `sh -c` in
# PostgreSQL's own image, as its user, before PostgreSQL 18 starts: PostgreSQL
# 18 never starts on another major version's database, and never starts empty
# next to one unless postgresql.confirmEmptyStart says so. It then moves the
# old database aside on the volume (kept, unused) instead of touching it.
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
# An empty directory: PostgreSQL makes a new database in it.
[ -e "$dir/PG_VERSION" ] || exit 0
found="$(cat "$dir/PG_VERSION")"
[ "$found" != "$want" ] || exit 0
aside="$data/pgdata-$found"
if [ "${OPTIO_CONFIRM_EMPTY_START:-}" != true ]; then
  cat >&2 <<MSG
optio: this volume holds a PostgreSQL $found database ($dir).
optio: PostgreSQL $want cannot open it, and the chart does not upgrade it in place.
optio: Not starting; nothing was changed. Either set postgresql.majorVersion back to "$found",
optio: or follow docs/postgres-18.md: take a dump first, then upgrade with
optio: postgresql.confirmEmptyStart=true. PostgreSQL $want then starts EMPTY (the old
optio: database is kept, unused, as $aside) and you restore the dump into it.
MSG
  exit 1
fi
if [ -e "$aside" ]; then
  echo "optio: $aside already exists, so the PostgreSQL $found database in $dir can't be moved there. Not starting; nothing was changed. Remove or rename $aside first (docs/postgres-18.md)." >&2
  exit 1
fi
mv "$dir" "$aside"
mkdir "$dir"
chmod 700 "$dir"
echo "optio: moved the PostgreSQL $found database to $aside (kept, not used). PostgreSQL $want starts with an empty database: restore your dump into it (docs/postgres-18.md)."
