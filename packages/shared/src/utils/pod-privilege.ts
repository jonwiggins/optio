import type { ContainerSpec } from "../types/container.js";

/**
 * Capabilities that are only safe inside a pod user namespace
 * (`hostUsers: false`). In the host user namespace they are root on the node
 * in all but name, so the runtimes refuse them on any other pod.
 */
export const USER_NAMESPACE_ONLY_CAPABILITIES: ReadonlySet<string> = new Set([
  "SYS_ADMIN",
  "SYS_PTRACE",
]);

/**
 * What in a pod spec is only acceptable when the pod has its own user
 * namespace: uid 0, the capabilities above, an Unconfined seccomp or AppArmor
 * profile. Empty when the spec asks for none of it.
 */
export function userNamespaceOnlyFields(
  spec: Pick<ContainerSpec, "runAsUser" | "capabilities" | "seccompProfile" | "appArmorProfile">,
): string[] {
  const fields: string[] = [];
  if (spec.runAsUser === 0) fields.push("runAsUser 0");
  for (const cap of spec.capabilities ?? []) {
    if (USER_NAMESPACE_ONLY_CAPABILITIES.has(cap)) fields.push(cap);
  }
  if (spec.seccompProfile === "Unconfined") fields.push("seccomp Unconfined");
  if (spec.appArmorProfile === "Unconfined") fields.push("AppArmor Unconfined");
  return fields;
}

/**
 * Refuses a spec that asks for user-namespace-only privileges without
 * `hostUsers: false`. Returns whether the spec needs a user namespace, so the
 * caller knows to check that the API server kept the field.
 */
export function assertUserNamespaceForPrivileges(
  spec: Pick<
    ContainerSpec,
    "hostUsers" | "runAsUser" | "capabilities" | "seccompProfile" | "appArmorProfile"
  >,
): boolean {
  const fields = userNamespaceOnlyFields(spec);
  if (fields.length === 0) return false;
  if (spec.hostUsers !== false) {
    throw new Error(
      `Pod spec asks for ${fields.join(", ")} without a user namespace (hostUsers: false); refused`,
    );
  }
  return true;
}

/**
 * Throws unless the object the API server stored (a Pod's spec, or a
 * StatefulSet's pod template spec) still says `hostUsers: false`. A cluster
 * whose API server does not have user namespaces enabled drops the field
 * silently, and the pod would then run its privileges in the node's user
 * namespace.
 */
export function assertStoredUserNamespace(
  storedPodSpec: { hostUsers?: boolean } | undefined,
  what: string,
): void {
  if (storedPodSpec?.hostUsers !== false) {
    throw new Error(
      `${what} came back from the Kubernetes API without hostUsers: false ` +
        `(got ${String(storedPodSpec?.hostUsers)}): the cluster does not honour pod user ` +
        "namespaces, so the privileged Docker-in-Docker pod was refused. Enable user " +
        "namespaces on the cluster (Kubernetes 1.33+, a runtime that supports them) or " +
        "turn off OPTIO_DIND_PRIVILEGED.",
    );
  }
}

/** Name of the init container that refuses to start a pod outside a user namespace. */
export const USER_NAMESPACE_GUARD_NAME = "userns-guard";

/**
 * The guard's command: it reads its own uid map and exits 1 when uid 0 in
 * the container is uid 0 on the node (the host user namespace maps
 * `0 0 4294967295`). Init containers share the pod's user namespace and run
 * before every regular container, so a kubelet that ignored `hostUsers`
 * never starts the privileged one.
 */
export const USER_NAMESPACE_GUARD_COMMAND = [
  "/bin/sh",
  "-c",
  'read inside outside count < /proc/self/uid_map || exit 1; if [ "$inside" = 0 ] && [ "$outside" = 0 ]; then echo "optio: pod is in the host user namespace (uid_map: $inside $outside $count); refusing to start" >&2; exit 1; fi',
];
