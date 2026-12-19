/**
 * Selects the pod's readiness marker. Pods created by this version carry
 * `OPTIO_READY_MARKER=pod-scoped` and gate on their own
 * `/workspace/.ready-$(hostname)` marker. Pods started by a previous version
 * lack the variable: they wrote and gate on the old flat `/workspace/.ready`,
 * so they keep that contract while running (an API upgrade does not restart
 * them). A fallback to the flat marker for pods that carry the variable would
 * let an old pod's marker pass a new pod's gate on shared /workspace again.
 *
 * Kept dependency-free so `scripts/repo-init.test.mjs` can run the same shell
 * snippet (Node's type stripping; CI runs it without node_modules).
 */
export const READY_MARKER_SETUP = [
  'if [ "${OPTIO_READY_MARKER:-flat}" = "pod-scoped" ]; then OPTIO_READY_MARKER_FILE="/workspace/.ready-$(hostname)"; else OPTIO_READY_MARKER_FILE="/workspace/.ready"; fi',
];

/**
 * Repo pods run the selected image's own init script, which may predate
 * pod-scoped markers: an older image writes the flat marker, accepted only
 * after PID 1 has left the init script (so another pod's flat marker on a
 * shared /workspace still cannot pass).
 */
export const REPO_READY_MARKER_SETUP = [
  'if [ "${OPTIO_READY_MARKER:-flat}" != "pod-scoped" ]; then OPTIO_READY_MARKER_FILE="/workspace/.ready"; OPTIO_READY_MARKER_SAME_POD=0; elif grep -q "OPTIO_READY_MARKER:-flat" /opt/optio/repo-init.sh 2>/dev/null; then OPTIO_READY_MARKER_FILE="/workspace/.ready-$(hostname)"; OPTIO_READY_MARKER_SAME_POD=0; else OPTIO_READY_MARKER_FILE="/workspace/.ready"; OPTIO_READY_MARKER_SAME_POD=1; fi',
  'optio_ready_marker_ready() { [ -f "$OPTIO_READY_MARKER_FILE" ] || return 1; if [ "${OPTIO_READY_MARKER_SAME_POD:-0}" = "1" ]; then [ -r /proc/1/cmdline ] || return 1; _optio_init=$(tr \'\\0\' \' \' < /proc/1/cmdline) || return 1; case "$_optio_init" in *repo-init.sh*|*dind-entrypoint.sh*) return 1 ;; esac; fi; return 0; }',
];
