import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());

vi.mock("../db/client.js", () => ({ db: {} }));
vi.mock("../logger.js", () => ({
  logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
}));

// Made at run time: no key-shaped literal in the source.
const PROPER = randomBytes(32).toString("hex");
const PASSPHRASE = "tr0ub4dor &3 zebra-llama";
const SHORT_HEX = randomBytes(12).toString("hex");
const ODD_HEX = randomBytes(32).toString("hex").slice(1);
const LONG_HEX = randomBytes(33).toString("hex");
const PADDED = `${PROPER}\n`;

/** The service loaded fresh, as a new process loads it (it caches its keys). */
async function underKey(current: string, previous?: string) {
  vi.resetModules();
  vi.stubEnv("OPTIO_ENCRYPTION_KEY", current);
  vi.stubEnv("OPTIO_ENCRYPTION_KEY_PREVIOUS", previous ?? "");
  return import("./secret-service.js");
}

/** Everything the warnings logged, objects and all, as one string. */
function logged(): string {
  return JSON.stringify(warn.mock.calls);
}

beforeEach(() => {
  warn.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("a key that is not 64 hex characters", () => {
  it.each([
    ["a passphrase", PASSPHRASE],
    ["hex that is too short", SHORT_HEX],
    ["hex of an odd length", ODD_HEX],
    ["hex that is too long", LONG_HEX],
    ["a proper key with a trailing newline", PADDED],
  ])("warns at boot for %s, without the value", async (_label, key) => {
    const svc = await underKey(key);
    svc.validateEncryptionKey();

    expect(warn).toHaveBeenCalledTimes(1);
    const text = logged();
    expect(text).toContain("OPTIO_ENCRYPTION_KEY");
    expect(text).toContain("openssl rand -hex 32");
    expect(text).toContain("docs/cryptography.md");
    // Not the value, a piece of it, its exact length, or a hash of it.
    const trimmed = key.trim();
    expect(text).not.toContain(trimmed);
    for (let i = 0; i + 6 <= trimmed.length; i++) {
      expect(text).not.toContain(trimmed.slice(i, i + 6));
    }
    if (key.length !== 64) expect(text).not.toMatch(new RegExp(`\\b${key.length}\\b`));
    const digest = createHash("sha256").update(key).digest();
    expect(text).not.toContain(digest.toString("hex").slice(0, 8));
    expect(text).not.toContain(digest.toString("base64").slice(0, 8));
  });

  it("says what kind of value it is, coarsely", async () => {
    (await underKey(PASSPHRASE)).validateEncryptionKey();
    expect(logged()).toMatch(/passphrase/);
    warn.mockReset();
    (await underKey(SHORT_HEX)).validateEncryptionKey();
    expect(logged()).toMatch(/hexadecimal but not 64 characters/);
    warn.mockReset();
    (await underKey(PADDED)).validateEncryptionKey();
    expect(logged()).toMatch(/whitespace/);
  });

  it("warns once per process, not per call", async () => {
    const svc = await underKey(PASSPHRASE);
    svc.validateEncryptionKey();
    svc.validateEncryptionKey();
    const sealed = svc.encrypt("v");
    expect(svc.decrypt(sealed)).toBe("v");
    svc.currentEncryptionKey();
    svc.parseEncryptionKey(PASSPHRASE);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns where the key is first used when nothing validated it at boot", async () => {
    const svc = await underKey(PASSPHRASE);
    svc.encrypt("v");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns in a process that parses the key itself (the rotation script)", async () => {
    const svc = await underKey(PROPER);
    svc.parseEncryptionKey(SHORT_HEX);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not warn for a 64-character hex key, in either case", async () => {
    (await underKey(PROPER)).validateEncryptionKey();
    (await underKey(PROPER.toUpperCase())).validateEncryptionKey();
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not warn about the previous key, which seals nothing", async () => {
    const svc = await underKey(PROPER, PASSPHRASE);
    svc.validateEncryptionKey();
    expect(svc.previousEncryptionKey()).not.toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it("is only a warning: boot goes on even when the logger throws", async () => {
    warn.mockImplementation(() => {
      throw new Error("logger is broken");
    });
    const svc = await underKey(PASSPHRASE);
    expect(() => svc.validateEncryptionKey()).not.toThrow();
    expect(svc.decrypt(svc.encrypt("v"))).toBe("v");
  });
});

/**
 * Values sealed by the code on main before the warning existed (22d42190:
 * `encryptWithKey(parseEncryptionKey(key), text, buildSecretAAD("FIXTURE",
 * "global", null))`, kept here as base64 iv.ciphertext.tag). The warning must
 * not change how a key is read: an install's key has to open what it sealed,
 * whatever its form.
 */
describe("values sealed before the warning existed", () => {
  const FIXTURES = [
    {
      label: "hex",
      key: "0123456789abcdef".repeat(4),
      sealed: "5WYSkG3TYKXdVIPY.q3ykyWXZ4vpBoVRmZBliOc/Ssyu2Z+2krX0Bo33D.zds6JhiE0lJ40ggWmw60GA==",
    },
    {
      label: "passphrase",
      key: "correct horse battery staple",
      sealed:
        "p9GzAKlN0r4DS9vg.Tke3EtRDwugiimIkNWBUWSgEUFHZkEazLcHi/6aLGaT3lc4s5w==.3AUUzsqf54FJHFA5x+d9VA==",
    },
    {
      label: "shortHex",
      key: "0123456789abcdef".repeat(2),
      sealed:
        "77QlaIZO+Xr91feV.S59gzCrRqt5+/kg/DDTNpMXVxw5VP4hh7OMnoh9l42c8ikM=.ux03130gxU+/Fpr0XO18YQ==",
    },
  ];

  it.each(FIXTURES)("still open under a $label key", async (f) => {
    const svc = await underKey(f.key);
    svc.validateEncryptionKey();
    const [iv, ciphertext, authTag] = f.sealed.split(".").map((p) => Buffer.from(p, "base64"));
    const blob = { alg: svc.ALG_AES_256_GCM_V1, iv, ciphertext, authTag };
    const aad = svc.buildSecretAAD("FIXTURE", "global", null);
    expect(svc.decrypt(blob, aad)).toBe(`sealed on main under a ${f.label} key`);
  });

  it("reads a key to the same bytes as before: hex as itself, anything else hashed once", async () => {
    const svc = await underKey(PROPER);
    expect(svc.parseEncryptionKey(PROPER).equals(Buffer.from(PROPER, "hex"))).toBe(true);
    for (const key of [PASSPHRASE, SHORT_HEX, ODD_HEX, LONG_HEX, PADDED]) {
      const expected = createHash("sha256").update(key).digest();
      expect(svc.parseEncryptionKey(key).equals(expected)).toBe(true);
    }
  });
});
