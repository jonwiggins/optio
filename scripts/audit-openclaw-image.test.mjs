import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ACCEPTED_TAR_ADVISORIES,
  ACCEPTED_TAR_VERSION,
  IMAGE_DIR,
  judgeAudit,
  tarVersions,
} from "./audit-openclaw-image.mjs";

const lockWith = (...versions) => ({
  packages: Object.fromEntries(
    versions.map((version, i) => [
      i === 0 ? "node_modules/tar" : `node_modules/dep${i}/node_modules/tar`,
      { version },
    ]),
  ),
});
const advisory = (name, id, severity = "high") => ({
  source: 1,
  name,
  dependency: name,
  title: `${name} advisory`,
  url: `https://github.com/advisories/${id}`,
  severity,
  range: "*",
});
/** The shape `npm audit --json` gives for the tar chain: tar, and the two packages that pin it. */
const report = (tarVia, extra = {}) => ({
  auditReportVersion: 2,
  vulnerabilities: {
    "@openclaw/fs-safe": { name: "@openclaw/fs-safe", severity: "high", via: ["tar"] },
    openclaw: { name: "openclaw", severity: "high", via: ["@openclaw/fs-safe", "tar"] },
    tar: { name: "tar", severity: "high", via: tarVia },
    ...extra,
  },
  metadata: { vulnerabilities: { low: 0, high: 3, total: 3 } },
});
const listed = [...ACCEPTED_TAR_ADVISORIES];

test("the listed tar advisories pass for the pinned tar, and only those", () => {
  const all = judgeAudit(
    report(listed.map((id) => advisory("tar", id))),
    lockWith(ACCEPTED_TAR_VERSION),
  );
  assert.equal(all.accepted.length, 21);
  assert.deepEqual(all.unaccepted, []);
});

test("a tar advisory that is not on the list fails", () => {
  const { unaccepted } = judgeAudit(
    report([advisory("tar", listed[0]), advisory("tar", "GHSA-aaaa-bbbb-cccc")]),
    lockWith(ACCEPTED_TAR_VERSION),
  );
  assert.deepEqual(
    unaccepted.map((a) => a.id),
    ["GHSA-aaaa-bbbb-cccc"],
  );
});

test("an advisory for any other package fails, a low one too", () => {
  const { accepted, unaccepted } = judgeAudit(
    report([advisory("tar", listed[0])], {
      minimatch: {
        name: "minimatch",
        severity: "low",
        via: [advisory("minimatch", "GHSA-3924-r96c-gp9w", "low")],
      },
    }),
    lockWith(ACCEPTED_TAR_VERSION),
  );
  assert.equal(accepted.length, 1);
  assert.deepEqual(
    unaccepted.map((a) => [a.name, a.id]),
    [["minimatch", "GHSA-3924-r96c-gp9w"]],
  );
});

test("a listed id reported for another package is not accepted", () => {
  const { unaccepted } = judgeAudit(
    {
      vulnerabilities: { other: { name: "other", via: [advisory("other", listed[0])] } },
      metadata: { vulnerabilities: { total: 1 } },
    },
    lockWith(ACCEPTED_TAR_VERSION),
  );
  assert.equal(unaccepted.length, 1);
});

test("the exception holds for the pinned tar version only", () => {
  const via = [advisory("tar", listed[0])];
  assert.equal(judgeAudit(report(via), lockWith("7.5.24")).unaccepted.length, 1);
  assert.equal(
    judgeAudit(report(via), lockWith(ACCEPTED_TAR_VERSION, "6.2.1")).unaccepted.length,
    1,
  );
  assert.equal(judgeAudit(report(via), { packages: {} }).unaccepted.length, 1);
});

test("a clean report passes with nothing accepted", () => {
  const clean = { vulnerabilities: {}, metadata: { vulnerabilities: { total: 0 } } };
  assert.deepEqual(judgeAudit(clean, lockWith("8.0.2")), { accepted: [], unaccepted: [] });
});

test("a report it cannot read fails", () => {
  assert.throws(() => judgeAudit({ error: { code: "ENOLOCK" } }, lockWith(ACCEPTED_TAR_VERSION)));
  assert.throws(() => judgeAudit({}, lockWith(ACCEPTED_TAR_VERSION)));
  // Vulnerabilities counted, no advisory listed.
  const { unaccepted } = judgeAudit(
    { vulnerabilities: {}, metadata: { vulnerabilities: { total: 2 } } },
    lockWith(ACCEPTED_TAR_VERSION),
  );
  assert.equal(unaccepted.length, 1);
  // A dependency chain that ends in a package with no entry of its own.
  const dangling = judgeAudit(
    {
      vulnerabilities: { openclaw: { name: "openclaw", via: ["gone"] } },
      metadata: { vulnerabilities: { total: 1 } },
    },
    lockWith(ACCEPTED_TAR_VERSION),
  );
  assert.ok(dangling.unaccepted.length >= 1);
});

test("the image's lockfile installs exactly the tar the exception is written for", () => {
  const lock = JSON.parse(
    readFileSync(new URL(`../${IMAGE_DIR}/package-lock.json`, import.meta.url), "utf8"),
  );
  assert.deepEqual(tarVersions(lock), [ACCEPTED_TAR_VERSION]);
});

test("CI and the push gate run this audit for the OpenClaw image and plain npm audit for Pi", () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  for (const file of [".github/workflows/ci.yml", "scripts/check-push.mjs"]) {
    const text = read(file);
    assert.ok(text.includes("audit-openclaw-image.mjs"), file);
    assert.ok(!/npm[", ]+audit[", ]+--prefix[", ]+images\/openclaw/.test(text), file);
    assert.ok(/npm[", ]+audit[", ]+--prefix[", ]+images\/pi/.test(text), file);
    assert.ok(text.includes("security:audit"), file);
  }
});
