/**
 * images/dind-entrypoint.sh, run for real with its absolute paths moved into
 * a scratch directory and the system commands it calls (id, dockerd, docker,
 * mount, ...) replaced by stubs. Pins what each DinD pod does:
 *
 * - the base pod (uid 1001, SYS_CHROOT only; the gate is off) tries dockerd on
 *   fuse-overlayfs and goes on to repo-init.sh without Docker when it does
 *   not start, even with a CA bundle mounted that it cannot install;
 * - the privileged pod (uid 0) installs the CA bundle, mounts a writable
 *   /proc/sys or tells dockerd to leave forwarding alone, and fails when
 *   dockerd does not start.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ENTRYPOINT = fileURLToPath(new URL("../../../../images/dind-entrypoint.sh", import.meta.url));
const POD_NAME = "dind-test-pod";
const OTHER_POD_NAME = "other-test-pod";

let root: string;

function stub(name: string, body: string) {
  const file = join(root, "bin", name);
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
}

/** The entrypoint with every absolute path it touches moved under `root`. */
function sandboxedEntrypoint(): string {
  // /tmp/ first: on Linux the scratch directory itself is under /tmp/.
  const text = readFileSync(ENTRYPOINT, "utf8")
    .replaceAll("/tmp/", `${root}/tmp/`)
    .replaceAll("/usr/local/share/ca-certificates", `${root}/cas`)
    .replaceAll("/etc/optio-ca", `${root}/ca`)
    .replaceAll("/workspace", `${root}/workspace`)
    .replaceAll("/opt/optio", `${root}/opt`)
    .replaceAll("/var/run", `${root}/run`)
    .replaceAll("/var/log", `${root}/log`)
    .replaceAll("/proc/sys", `${root}/procsys`);
  const file = join(root, "entrypoint.sh");
  writeFileSync(file, text);
  chmodSync(file, 0o755);
  return file;
}

function run(opts: {
  uid: number;
  dockerStarts: boolean;
  mountWorks?: boolean;
  ca?: boolean;
  legacy?: boolean;
}) {
  if (opts.ca) {
    mkdirSync(join(root, "ca"), { recursive: true });
    writeFileSync(join(root, "ca", "corp.crt"), "-----BEGIN CERTIFICATE-----\nTESTCA\n");
    // As in the pod: the agent user cannot write the system CA directory.
    if (opts.uid !== 0) stub("cp", 'echo "cp: Permission denied" >&2; exit 1');
  }
  stub("id", `echo ${opts.uid}`);
  stub("hostname", `echo ${POD_NAME}`);
  stub("dockerd", `echo "$@" > "${root}/dockerd.args"`);
  // dockerd is started in the background: "ready" only once it has run.
  stub(
    "docker",
    opts.dockerStarts
      ? `for i in $(seq 1 100); do [ -f "${root}/dockerd.args" ] && exit 0; /bin/sleep 0.05; done; exit 1`
      : "exit 1",
  );
  stub("setsid", '"$@"');
  stub("sleep", "true");
  stub("python3", "true");
  stub("update-ca-certificates", `touch "${root}/ca-updated"`);
  stub("mount", opts.mountWorks ? "exit 0" : "exit 32");
  return spawnSync("/bin/bash", [sandboxedEntrypoint(), "arg1"], {
    encoding: "utf8",
    env: {
      PATH: `${root}/bin:/usr/bin:/bin`,
      ...(opts.legacy ? {} : { OPTIO_READY_MARKER: "pod-scoped" }),
    },
    timeout: 20_000,
  });
}

const repoInitRan = () =>
  existsSync(join(root, "repo-init.ran"))
    ? readFileSync(join(root, "repo-init.ran"), "utf8")
    : null;
const dockerdArgs = () => readFileSync(join(root, "dockerd.args"), "utf8");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dind-entrypoint-"));
  for (const dir of ["bin", "opt", "run", "log", "tmp", "workspace", "procsys"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, "workspace", `.ready-${POD_NAME}`), "");
  writeFileSync(join(root, "workspace", `.ready-${OTHER_POD_NAME}`), "");
  writeFileSync(
    join(root, "opt", "repo-init.sh"),
    `#!/bin/bash\necho "$@" > "${root}/repo-init.ran"\n`,
  );
  chmodSync(join(root, "opt", "repo-init.sh"), 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("dind-entrypoint.sh: base pod (gate off, uid 1001)", () => {
  it("goes on to repo-init.sh without Docker when dockerd does not start", () => {
    const result = run({ uid: 1001, dockerStarts: false });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Continuing without Docker");
    expect(repoInitRan()).toBe("arg1\n");
    expect(existsSync(join(root, "workspace", `.ready-${POD_NAME}`))).toBe(false);
  });

  it("clears only this pod's marker when /workspace is shared", () => {
    writeFileSync(join(root, "workspace", ".ready"), "");
    run({ uid: 1001, dockerStarts: false });
    expect(existsSync(join(root, "workspace", `.ready-${POD_NAME}`))).toBe(false);
    expect(existsSync(join(root, "workspace", `.ready-${OTHER_POD_NAME}`))).toBe(true);
    expect(existsSync(join(root, "workspace", ".ready"))).toBe(true);
  });

  it("legacy pod (previous version, no marker env): clears the flat marker and leaves pod-scoped ones", () => {
    writeFileSync(join(root, "workspace", ".ready"), "");
    const result = run({ uid: 1001, dockerStarts: false, legacy: true });
    expect(result.status).toBe(0);
    expect(existsSync(join(root, "workspace", ".ready"))).toBe(false);
    expect(existsSync(join(root, "workspace", `.ready-${POD_NAME}`))).toBe(true);
    expect(existsSync(join(root, "workspace", `.ready-${OTHER_POD_NAME}`))).toBe(true);
  });

  it("starts dockerd as before: fuse-overlayfs, no rootless config, no stub", () => {
    run({ uid: 1001, dockerStarts: true });
    const args = dockerdArgs();
    expect(args).toContain("--storage-driver=fuse-overlayfs");
    expect(args).not.toContain("--config-file");
    expect(args).not.toContain("vfs");
    expect(repoInitRan()).toBe("arg1\n");
  });

  it("does not stop on a mounted CA bundle it cannot install", () => {
    const result = run({ uid: 1001, dockerStarts: false, ca: true });
    expect(result.status).toBe(0);
    expect(existsSync(join(root, "ca-updated"))).toBe(false);
    expect(repoInitRan()).toBe("arg1\n");
  });
});

describe("dind-entrypoint.sh: privileged pod (uid 0)", () => {
  it("installs the CA bundle before dockerd starts", () => {
    const result = run({ uid: 0, dockerStarts: true, ca: true });
    expect(result.status).toBe(0);
    expect(readFileSync(join(root, "cas", "corp.crt"), "utf8")).toContain("TESTCA");
    expect(existsSync(join(root, "ca-updated"))).toBe(true);
  });

  it("installs nothing without a CA bundle", () => {
    run({ uid: 0, dockerStarts: true });
    expect(existsSync(join(root, "cas"))).toBe(false);
    expect(existsSync(join(root, "ca-updated"))).toBe(false);
  });

  it("creates the procfs mount point and forwards IP when /proc/sys can be mounted", () => {
    const result = run({ uid: 0, dockerStarts: true, mountWorks: true });
    expect(existsSync(join(root, "tmp", "procnew"))).toBe(true);
    expect(result.stdout).toContain("procsys mounted writable");
    const args = dockerdArgs();
    expect(args).toContain("--storage-driver=vfs");
    expect(args).toContain("--ip-forward=true");
    expect(repoInitRan()).toBe("arg1\n");
  });

  it("tells dockerd to leave forwarding alone without a writable /proc/sys", () => {
    const result = run({ uid: 0, dockerStarts: true, mountWorks: false });
    expect(result.stdout).toMatch(/no writable \S*procsys/);
    expect(dockerdArgs()).toContain("--ip-forward=false");
    expect(repoInitRan()).toBe("arg1\n");
  });

  it("fails, without running repo-init.sh, when dockerd does not start", () => {
    const result = run({ uid: 0, dockerStarts: false });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Docker daemon failed to start");
    expect(repoInitRan()).toBeNull();
  });
});
