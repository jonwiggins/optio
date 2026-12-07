# The bundled PostgreSQL server's start (templates/postgres.yaml, the
# container postgres). Run with `bash -c <this> postgres-server <server args>`
# in the server's image, 16 or 18.
#
# It takes the volume's lock (.pg-upgrade.lock at its root, the one the
# upgrade init containers take) and keeps it for the server's lifetime: the
# descriptor stays open through `exec`, in the server itself (PID 1). A pod
# deleted with --force can leave its server running through its grace period
# while the next pod starts on the same node with the same volume; PostgreSQL
# cannot tell (the other server's PID 1 looks like its own parent's, so it
# takes postmaster.pid for stale, and shared memory is in another IPC
# namespace), and two servers on one data directory, or an upgrade dumping a
# database another server still writes to, lose writes. So the next pod's
# upgrade containers and server wait for this one to stop.
# shellcheck shell=bash
set -eo pipefail
data="${OPTIO_PG_VOLUME:-/var/lib/postgresql/data}"
wait="${OPTIO_PG_LOCK_WAIT:-600}"
say() { printf 'optio: postgres: %s\n' "$*" >&2; }
exec 9>> "$data/.pg-upgrade.lock"
if ! flock -n 9; then
  say "another PostgreSQL server or upgrade container on this volume (a pod deleted with --force, still running?) holds $data/.pg-upgrade.lock: waiting up to ${wait}s for it to stop."
  if ! flock -w "$wait" 9; then
    say "$data/.pg-upgrade.lock is still held after ${wait}s. Not starting PostgreSQL: two servers on one data directory lose writes. The pod restarts and waits again; if this repeats, find the pod still using this volume (kubectl get pods -A -o wide on this node) (docs/postgres-18.md)."
    exit 1
  fi
fi
exec "${OPTIO_PG_ENTRYPOINT:-/usr/local/bin/docker-entrypoint.sh}" "$@"
