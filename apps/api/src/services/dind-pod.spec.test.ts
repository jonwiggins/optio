import { describe, expect, it } from "vitest";
import { DIND_POD_FIELDS, dindCaVolume } from "./dind-pod.js";

describe("DIND pod fields", () => {
  it("contains the hardened DinD requirements", () => {
    expect(DIND_POD_FIELDS.capabilities).toEqual(
      expect.arrayContaining(["SYS_CHROOT", "NET_ADMIN", "SYS_ADMIN", "SYS_PTRACE"]),
    );
    expect(DIND_POD_FIELDS.seccompProfile).toBe("Unconfined");
    expect(DIND_POD_FIELDS.appArmorProfile).toBe("Unconfined");
    expect(DIND_POD_FIELDS.runAsUser).toBe(0);
    expect(DIND_POD_FIELDS.tmpfsMounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mountPath: "/var/lib/docker" }),
        expect.objectContaining({ mountPath: "/var/run" }),
      ]),
    );
  });
});

describe("dindCaVolume", () => {
  it("mounts the named ConfigMap read-only at the CA dir", () => {
    const volume = dindCaVolume("optio-dind-ca");
    expect(volume.extraVolumes).toEqual([
      { raw: { name: "dind-ca", configMap: { name: "optio-dind-ca" } } },
    ]);
    expect(volume.extraVolumeMounts).toEqual([
      { name: "dind-ca", mountPath: "/etc/optio-ca", readOnly: true },
    ]);
  });
});
