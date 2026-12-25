#!/usr/bin/env bash
# Manage the throwaway Postgres + Redis containers used by the integration and
# e2e test tiers. The vitest globalSetup calls `start` automatically when the
# databases are unreachable, so you rarely need to run this by hand.
#
# Usage:  bash scripts/test-infra.sh start|stop|status
#
# Ports are non-standard on purpose so the test infra never collides with the
# Helm-deployed dev stack (5432/6379 inside the cluster) or a host Postgres.
set -euo pipefail

PG_CONTAINER=optio-test-postgres
REDIS_CONTAINER=optio-test-redis
REDIS_CLUSTER_CONTAINER=optio-test-redis-cluster
PG_PORT="${OPTIO_TEST_PG_PORT:-54329}"
REDIS_PORT="${OPTIO_TEST_REDIS_PORT:-63790}"
# A three-master Redis Cluster (no replicas) in ONE container, for the
# cluster-mode tests (REDIS_MODE=cluster). Every node announces 127.0.0.1 and
# its own port, so the MOVED / CLUSTER SLOTS replies a host client receives
# point at the published ports. The three ports must be consecutive; the
# cluster bus listens on port - 20000 (the default port + 10000 would overflow).
REDIS_CLUSTER_PORT_BASE="${OPTIO_TEST_REDIS_CLUSTER_PORT_BASE:-63791}"
# Docker's official images, pulled from AWS ECR Public's mirror of them (the same
# manifests and digests) rather than Docker Hub: anonymous, not rate-limited, and up
# when auth.docker.io is not (CI's test jobs failed on its 504s). Set
# OPTIO_TEST_IMAGE_REGISTRY=docker.io/library to pull from Docker Hub instead. When
# the mirror refuses a pull ("Data limit exceeded" on CI's shared addresses), the same
# image is pulled from Docker Hub, unless that variable names a registry.
MIRROR=public.ecr.aws/docker/library
IMAGE_REGISTRY="${OPTIO_TEST_IMAGE_REGISTRY:-$MIRROR}"
PG_IMAGE="${OPTIO_TEST_PG_IMAGE:-$IMAGE_REGISTRY/postgres:16-alpine}"
# The chart's Redis build (helm/optio/values.yaml; scripts/deployment-packaging.test.mjs
# keeps them the same). An existing container keeps its image: `stop`, then `start`.
REDIS_IMAGE="${OPTIO_TEST_REDIS_IMAGE:-$IMAGE_REGISTRY/redis:7.4.12-alpine3.22@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe}"

# Print the name to run $1 under: itself when it is here or can be pulled, else its
# Docker Hub name. If neither pull works, print $1 and let `docker run` say why.
available_image() {
  local image="$1" fallback="docker.io/library/${1#"$MIRROR"/}" name
  local names=("$image")
  if [ -z "${OPTIO_TEST_IMAGE_REGISTRY:-}" ] && [ "$image" != "${image#"$MIRROR"/}" ]; then
    names+=("$fallback")
  fi
  for name in "${names[@]}"; do
    if docker image inspect "$name" >/dev/null 2>&1 || docker pull -q "$name" >/dev/null 2>&1; then
      [ "$name" = "$image" ] || echo "   $image could not be pulled, using $name" >&2
      echo "$name"
      return 0
    fi
  done
  echo "$image"
}

ensure_container() {
  local name="$1"
  shift
  local state
  # docker inspect may emit a blank stdout line for missing containers
  # (observed on Docker 29), so strip whitespace and treat empty as absent.
  state=$(docker inspect -f '{{.State.Status}}' "$name" 2>/dev/null | tr -d '[:space:]' || true)
  [ -n "$state" ] || state="absent"
  case "$state" in
    running) echo "   $name already running" ;;
    absent)
      # Tolerate losing a create race against a concurrent `start` by
      # falling back to starting the winner's container — but only when the
      # container now exists. Otherwise (image pull failed, port taken, …)
      # show docker's own error instead of a misleading "No such container".
      if ! err=$(docker run -d --name "$name" "$@" 2>&1 >/dev/null); then
        if docker inspect "$name" >/dev/null 2>&1; then
          docker start "$name" >/dev/null
        else
          echo "❌ could not create $name:" >&2
          echo "$err" >&2
          exit 1
        fi
      fi
      echo "   $name started"
      ;;
    *)
      docker start "$name" >/dev/null
      echo "   $name restarted (was $state)"
      ;;
  esac
}

start() {
  # An existing container needs no image.
  if ! docker inspect "$PG_CONTAINER" >/dev/null 2>&1; then
    PG_IMAGE=$(available_image "$PG_IMAGE")
  fi
  if ! docker inspect "$REDIS_CONTAINER" "$REDIS_CLUSTER_CONTAINER" >/dev/null 2>&1; then
    REDIS_IMAGE=$(available_image "$REDIS_IMAGE")
  fi
  # Bind to loopback only — throwaway credentials, not for the network.
  # Several worktrees' gates share this server (integration, API e2e and the browser
  # stack each hold pools per test file): two at once pass the default 100
  # connections and every tier fails with "too many clients". An existing
  # container keeps its setting: `test-infra.sh stop` then `start` applies it.
  ensure_container "$PG_CONTAINER" \
    -p "127.0.0.1:${PG_PORT}:5432" \
    -e POSTGRES_USER=optio_test \
    -e POSTGRES_PASSWORD=optio_test \
    -e POSTGRES_DB=postgres \
    "$PG_IMAGE" \
    postgres -c max_connections=400
  # Many logical databases so concurrent test runs get distinct indexes
  # (allocated round-robin via a Postgres sequence in the test global setup).
  ensure_container "$REDIS_CONTAINER" \
    -p "127.0.0.1:${REDIS_PORT}:6379" \
    "$REDIS_IMAGE" redis-server --databases 4096
  start_redis_cluster

  echo -n "   waiting for postgres"
  for _ in $(seq 1 60); do
    if docker exec "$PG_CONTAINER" pg_isready -U optio_test -d postgres >/dev/null 2>&1; then
      echo " — ready"
      return 0
    fi
    echo -n "."
    sleep 0.5
  done
  echo ""
  echo "❌ postgres did not become ready in 30s" >&2
  exit 1
}

# Three cluster-enabled redis-server processes plus `redis-cli --cluster create`
# in one container. Re-creating the cluster on a container restart is a no-op
# failure (the nodes.conf files already describe it), so it is tolerated.
start_redis_cluster() {
  local p1=$REDIS_CLUSTER_PORT_BASE p2=$((REDIS_CLUSTER_PORT_BASE + 1)) p3=$((REDIS_CLUSTER_PORT_BASE + 2))
  local script
  script=$(cat <<EOS
set -e
cd /data
for p in $p1 $p2 $p3; do
  redis-server --port \$p --cluster-enabled yes --cluster-config-file nodes-\$p.conf \
    --cluster-node-timeout 3000 --cluster-announce-ip 127.0.0.1 --cluster-announce-port \$p \
    --cluster-port \$((p - 20000)) --cluster-announce-bus-port \$((p - 20000)) --bind 0.0.0.0 --protected-mode no \
    --appendonly no --save "" --logfile /data/redis-\$p.log &
done
sleep 1
redis-cli --cluster create 127.0.0.1:$p1 127.0.0.1:$p2 127.0.0.1:$p3 --cluster-replicas 0 --cluster-yes || true
wait
EOS
)
  ensure_container "$REDIS_CLUSTER_CONTAINER" \
    -p "127.0.0.1:${p1}-${p3}:${p1}-${p3}" \
    "$REDIS_IMAGE" sh -c "$script"
}

stop() {
  docker rm -f "$PG_CONTAINER" "$REDIS_CONTAINER" "$REDIS_CLUSTER_CONTAINER" >/dev/null 2>&1 || true
  echo "   test infra stopped"
}

status() {
  for name in "$PG_CONTAINER" "$REDIS_CONTAINER" "$REDIS_CLUSTER_CONTAINER"; do
    local_state=$(docker inspect -f '{{.State.Status}}' "$name" 2>/dev/null || echo "absent")
    echo "   $name: $local_state"
  done
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  *)
    echo "Usage: $0 start|stop|status" >&2
    exit 1
    ;;
esac
