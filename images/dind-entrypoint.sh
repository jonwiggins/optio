#!/bin/bash
set -e

# /workspace outlives the pod: drop the previous boot's readiness marker before
# the wait for dockerd, not only when repo-init.sh starts (see there).
if [ "${OPTIO_READY_MARKER:-flat}" = "pod-scoped" ]; then
  READY_MARKER="/workspace/.ready-$(hostname)"
else
  READY_MARKER="/workspace/.ready"
fi
rm -f "${READY_MARKER}"

# CA bundle for TLS-inspecting networks (Helm dockerInDocker.caCert, mounted
# read-only). Installing it needs root, so only the privileged pod can.
install_ca() {
  if [ -d /etc/optio-ca ] && ls /etc/optio-ca/*.crt >/dev/null 2>&1; then
    mkdir -p /usr/local/share/ca-certificates
    cp -f /etc/optio-ca/*.crt /usr/local/share/ca-certificates/
    update-ca-certificates
    echo "[optio-dind] installed CA bundle"
  fi
}

# Two pod specs run this image (apps/api/src/services/dind-pod.ts):
#
# - privileged (the deployment's OPTIO_DIND_PRIVILEGED): uid 0 in the pod's
#   user namespace with SYS_ADMIN / NET_ADMIN. Rootful dockerd on vfs, with a
#   RootlessKit API stub that moby v29 asks for. dockerd must come up: the pod
#   exists to run it, so a failure ends the pod loudly.
# - base (a workspace admin's opt-in alone): the image's `agent` user with
#   SYS_CHROOT only. dockerd is tried on fuse-overlayfs and, as before, the
#   pod goes on without Docker when it does not start, so the repo's tasks
#   still run.
#
# Its own session (setsid), with a known pidfile: the pod's preStop hook
# removes the run's containers and sends dockerd SIGTERM before the kubelet
# stops the pod — the kubelet's own SIGTERM only reaches PID 1 (tini) and its
# child, never dockerd.
if [ "$(id -u)" = 0 ]; then
  install_ca
  mkdir -p /tmp/xdg /tmp/rk /tmp/procnew
  # Where dockerd and the RootlessKit stub (fakerk.py) meet.
  export XDG_RUNTIME_DIR=/tmp/xdg ROOTLESSKIT_STATE_DIR=/tmp/rk

  # dockerd writes /proc/sys/net/ipv4/ip_forward. The container's /proc/sys
  # is read-only; a fresh procfs of the pod's own pid namespace is writable,
  # where the runtime allows mounting one. Without it dockerd leaves
  # forwarding alone (--ip-forward=false) instead of failing to start.
  ip_forward=true
  if mount -t proc proc /tmp/procnew 2>/dev/null \
    && mount --bind /tmp/procnew/sys /proc/sys 2>/dev/null; then
    echo "[optio-dind] /proc/sys mounted writable"
  else
    ip_forward=false
    echo "[optio-dind] WARNING: no writable /proc/sys; dockerd runs with --ip-forward=false, container networking stays limited"
  fi

  echo '{"rootless": true}' >/tmp/daemon.json
  python3 /opt/optio/fakerk.py >/tmp/fakerk.log 2>&1 &

  echo "[optio-dind] Starting Docker daemon (privileged pod)..."
  setsid dockerd \
    --config-file=/tmp/daemon.json \
    --host=unix:///var/run/docker.sock \
    --pidfile=/var/run/docker.pid \
    --storage-driver=vfs \
    --iptables=true \
    --ip-forward="$ip_forward" \
    >/var/log/dockerd.log 2>&1 </dev/null &

  for i in $(seq 1 60); do
    if docker info >/dev/null 2>&1; then
      echo "[optio-dind] Docker daemon ready"
      break
    fi
    if [ "$i" -eq 60 ]; then
      echo "[optio-dind] ERROR: Docker daemon failed to start within 120s"
      tail -n +1 /var/log/dockerd.log >&2 || true
      exit 1
    fi
    sleep 2
  done
else
  echo "[optio-dind] Starting Docker daemon..."
  setsid dockerd \
    --host=unix:///var/run/docker.sock \
    --pidfile=/var/run/docker.pid \
    --storage-driver=fuse-overlayfs \
    --iptables=true \
    >/var/log/dockerd.log 2>&1 </dev/null &

  for i in $(seq 1 30); do
    if docker info >/dev/null 2>&1; then
      echo "[optio-dind] Docker daemon ready"
      break
    fi
    if [ "$i" -eq 30 ]; then
      echo "[optio-dind] WARNING: Docker daemon failed to start within 30s"
      echo "[optio-dind] Continuing without Docker — check /var/log/dockerd.log for details"
    fi
    sleep 1
  done
fi

# Hand off to the standard repo-init entrypoint
exec /opt/optio/repo-init.sh "$@"
