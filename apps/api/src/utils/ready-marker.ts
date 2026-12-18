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
