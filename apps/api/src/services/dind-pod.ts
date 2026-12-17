import { USER_NAMESPACE_GUARD_COMMAND, USER_NAMESPACE_GUARD_NAME } from "@optio/shared";

/**
 * What a Docker-in-Docker repo pod (`dockerInDocker`) adds to its spec
 * (DIND_BASE_POD_FIELDS, or DIND_POD_FIELDS when the deployment allows the
 * privileged pod):
 *
 * - The start command goes through the dind image's entrypoint, which
 *   starts dockerd and then hands off to repo-init.sh. The pod spec's
 *   `command` replaces the image's ENTRYPOINT, so with repo-init.sh alone
 *   dockerd never ran. An image without that entrypoint (a custom one)
 *   starts repo-init.sh as before.
 * - A preStop hook removes the run's containers and stops dockerd before the
 *   kubelet's SIGTERM, which only reaches tini and its `sleep` — otherwise
 *   dockerd and its containers are killed at the grace deadline and can leave
 *   the pod stuck Terminating.
 */

export const DIND_ENTRYPOINT = "/opt/optio/dind-entrypoint.sh";

export const DIND_POD_COMMAND = [
  "/bin/sh",
  "-c",
  `if [ -x ${DIND_ENTRYPOINT} ]; then exec ${DIND_ENTRYPOINT}; fi; exec /opt/optio/repo-init.sh`,
];

export const DIND_PRE_STOP = [
  "/bin/sh",
  "-c",
  [
    "docker ps -q | xargs -r docker rm -f >/dev/null 2>&1",
    'pid="$(cat /var/run/docker.pid 2>/dev/null)"',
    'if [ -n "$pid" ]; then kill -TERM "$pid" 2>/dev/null; else pkill -TERM dockerd 2>/dev/null; fi',
    'i=0; while [ -n "$pid" ] && [ -e "/proc/$pid" ] && [ "$i" -lt 5 ]; do sleep 1; i=$((i+1)); done',
    "true",
  ].join("; "),
];

/**
 * The Docker-in-Docker pod every deployment gets: dockerd's entrypoint and
 * stop hook, a pod user namespace, SYS_CHROOT and a tmpfs /var/lib/docker.
 * Nothing in it is more than a workspace admin's `allowDockerInDocker` may
 * grant.
 */
const DIND_BASE_POD_FIELDS = {
  command: [...DIND_POD_COMMAND],
  preStop: [...DIND_PRE_STOP],
  hostUsers: false,
  capabilities: ["SYS_CHROOT"],
  tmpfsMounts: [{ mountPath: "/var/lib/docker", sizeLimit: "10Gi" }],
} as const;

/**
 * The privileged Docker-in-Docker pod (rootful dockerd in the pod's user
 * namespace): uid 0, Docker's default capabilities plus SYS_ADMIN /
 * SYS_PTRACE / NET_ADMIN, Unconfined seccomp and AppArmor. Everything here
 * stays off the node only because of `hostUsers: false`, so it is used only
 * when the deployment says so (`OPTIO_DIND_PRIVILEGED`, Helm
 * `dockerInDocker.privileged`), never on a workspace setting alone, and every
 * pod made with it is checked: the runtimes refuse these fields without
 * `hostUsers: false`, read the stored object back and delete it if the API
 * server dropped the field, and the pod's `userns-guard` init container
 * refuses to start it when the kubelet put it in the host user namespace.
 */
export const DIND_POD_FIELDS = {
  command: [...DIND_POD_COMMAND],
  preStop: [...DIND_PRE_STOP],
  hostUsers: false,
  runAsUser: 0,
  capabilities: [
    "SYS_CHROOT",
    "NET_ADMIN",
    "SYS_ADMIN",
    "SYS_PTRACE",
    "CHOWN",
    "FOWNER",
    "FSETID",
    "DAC_OVERRIDE",
    "SETGID",
    "SETUID",
    "KILL",
    "MKNOD",
    "NET_BIND_SERVICE",
    "NET_RAW",
    "SETPCAP",
    "AUDIT_WRITE",
    "SETFCAP",
  ],
  seccompProfile: "Unconfined",
  appArmorProfile: "Unconfined",
  tmpfsMounts: [{ mountPath: "/var/lib/docker", sizeLimit: "10Gi" }, { mountPath: "/var/run" }],
} as const;

/**
 * Whether the deployment allows the privileged DinD pod. Only the operator
 * sets this (an env var on the API, from the Helm value
 * `dockerInDocker.privileged`): it is a statement that the cluster runs pods
 * in user namespaces, which no workspace admin can know or vouch for.
 */
function isDindPrivilegedEnabled(): boolean {
  return process.env.OPTIO_DIND_PRIVILEGED === "true";
}

/** The spec fields a DinD repo pod adds (see above). */
export function dindPodFields(privileged = isDindPrivilegedEnabled()) {
  if (!privileged) {
    return {
      ...DIND_BASE_POD_FIELDS,
      command: [...DIND_BASE_POD_FIELDS.command],
      preStop: [...DIND_BASE_POD_FIELDS.preStop],
      capabilities: [...DIND_BASE_POD_FIELDS.capabilities] as string[],
      tmpfsMounts: [...DIND_BASE_POD_FIELDS.tmpfsMounts] as {
        mountPath: string;
        sizeLimit?: string;
      }[],
    };
  }
  return {
    ...DIND_POD_FIELDS,
    command: [...DIND_POD_FIELDS.command],
    preStop: [...DIND_POD_FIELDS.preStop],
    capabilities: [...DIND_POD_FIELDS.capabilities] as string[],
    tmpfsMounts: [...DIND_POD_FIELDS.tmpfsMounts] as { mountPath: string; sizeLimit?: string }[],
  };
}

/**
 * Env the privileged DinD pod's container adds. Agents are exec'd in as the
 * container's user, uid 0 there (inside the pod's user namespace). Claude
 * Code refuses `--dangerously-skip-permissions` as root unless IS_SANDBOX=1
 * says the process is sandboxed, which the user namespace makes true; HOME
 * keeps every harness on the home volume (root's would be /root). The base
 * pod runs as `agent` and needs neither.
 */
export function dindPodEnv(privileged = isDindPrivilegedEnabled()): Record<string, string> {
  return privileged ? { IS_SANDBOX: "1", HOME: "/home/agent" } : {};
}

/**
 * The init container that refuses to start a privileged DinD pod outside a
 * user namespace (USER_NAMESPACE_GUARD_COMMAND). It runs unprivileged, from
 * the pod's own image, before dockerd's container.
 */
export function userNamespaceGuardContainer(image: string, imagePullPolicy?: string) {
  return {
    name: USER_NAMESPACE_GUARD_NAME,
    image,
    imagePullPolicy: imagePullPolicy ?? "IfNotPresent",
    command: [...USER_NAMESPACE_GUARD_COMMAND],
    securityContext: {
      runAsUser: 1001,
      runAsGroup: 1001,
      runAsNonRoot: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    },
  };
}

/**
 * Everything a DinD repo pod adds to its ContainerSpec: the base or the
 * privileged fields (by the deployment gate), the user-namespace guard with
 * the privileged ones, and the CA bundle when the chart provides one.
 */
export function dindRepoPodFields(
  image: string,
  imagePullPolicy?: string,
  privileged = isDindPrivilegedEnabled(),
) {
  return {
    ...dindPodFields(privileged),
    ...(privileged
      ? { initContainers: [{ raw: userNamespaceGuardContainer(image, imagePullPolicy) }] }
      : {}),
    ...(process.env.OPTIO_DIND_CA_CONFIGMAP
      ? dindCaVolume(process.env.OPTIO_DIND_CA_CONFIGMAP)
      : {}),
  };
}

const DIND_CA_VOLUME = "dind-ca";
const DIND_CA_MOUNT_PATH = "/etc/optio-ca";

export function dindCaVolume(configMapName: string) {
  return {
    extraVolumes: [{ raw: { name: DIND_CA_VOLUME, configMap: { name: configMapName } } }],
    extraVolumeMounts: [{ name: DIND_CA_VOLUME, mountPath: DIND_CA_MOUNT_PATH, readOnly: true }],
  };
}
