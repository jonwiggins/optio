#!/bin/bash
set -e

# /workspace outlives the pod: drop the previous boot's readiness marker before
# the wait for dockerd, not only when repo-init.sh starts (see there).
rm -f /workspace/.ready

mkdir -p /tmp/xdg /tmp/rk

if [ -d /etc/optio-ca ] && ls /etc/optio-ca/*.crt >/dev/null 2>&1; then
  mkdir -p /usr/local/share/ca-certificates
  cp -f /etc/optio-ca/*.crt /usr/local/share/ca-certificates/
  update-ca-certificates
  echo "[optio-dind] installed CA bundle"
fi

mount -t proc none /tmp/procnew 2>/dev/null \
  && mount --bind /tmp/procnew/sys /proc/sys 2>/dev/null \
  && echo "[optio-dind] /proc/sys mounted" \
  || echo "[optio-dind] WARNING: no writable /proc/sys — container networking stays limited"

echo '{"rootless": true}' > /tmp/daemon.json

python3 /opt/optio/fakerk.py >/tmp/fakerk.log 2>&1 &

# Start the Docker daemon in the background.
# This runs inside a K8s user namespace (hostUsers: false) so SYS_ADMIN and
# NET_ADMIN capabilities are scoped to the user namespace — not the host.
echo "[optio-dind] Starting Docker daemon..."
# Its own session (setsid), with a known pidfile: the pod's preStop hook
# (apps/api/src/services/dind-pod.ts) removes the run's containers and sends
# dockerd SIGTERM before the kubelet stops the pod — the kubelet's own
# SIGTERM only reaches PID 1 (tini) and its child, never dockerd.
setsid dockerd \
  --config-file=/tmp/daemon.json \
  --host=unix:///var/run/docker.sock \
  --pidfile=/var/run/docker.pid \
  --storage-driver=vfs \
  --iptables=true \
  >/var/log/dockerd.log 2>&1 < /dev/null &

# Wait for the Docker daemon to be ready
for i in $(seq 1 60); do
  if docker info >/dev/null 2>&1; then
    echo "[optio-dind] Docker daemon ready"
    break
  fi
  if [ "$i" -eq 60 ]; then
    echo "[optio-dind] WARNING: Docker daemon failed to start within 120s"
    tail -n +1 /var/log/dockerd.log >&2 || true
    exit 1
  fi
  sleep 2
done

# Hand off to the standard repo-init entrypoint
exec /opt/optio/repo-init.sh "$@"
