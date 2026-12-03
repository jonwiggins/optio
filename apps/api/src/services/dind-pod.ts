/**
 * What a Docker-in-Docker repo pod (`dockerInDocker`) adds to its spec, on
 * top of the user namespace, SYS_CHROOT and the tmpfs /var/lib/docker:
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
  dockerSocket: "/var/run/docker.sock",
  annotations: {
    "dind.optio.io/procfs-bind": "true",
    "dind.optio.io/docker-socket": "/var/run/docker.sock",
  },
} as const;

/** The spec fields a DinD repo pod adds (see above). */
export function dindPodFields() {
  return {
    ...DIND_POD_FIELDS,
    command: [...DIND_POD_FIELDS.command],
    preStop: [...DIND_POD_FIELDS.preStop],
    capabilities: [...DIND_POD_FIELDS.capabilities],
    tmpfsMounts: [...DIND_POD_FIELDS.tmpfsMounts],
    annotations: { ...DIND_POD_FIELDS.annotations },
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
