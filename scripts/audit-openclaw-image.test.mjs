import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACCEPTED_TAR_ADVISORIES,
  ACCEPTED_TAR_VERSION,
  IMAGE_DIR,
  judgeAudit,
  tarCopies,
} from "./audit-openclaw-image.mjs";

const lockWith = (...versions) => ({
  packages: Object.fromEntries(
    versions.map((version, i) => [
      i === 0 ? "node_modules/tar" : `node_modules/dep${i}/node_modules/tar`,
      { version },
    ]),
  ),
});
const pinned = lockWith(ACCEPTED_TAR_VERSION);
const advisory = (name, id, severity = "high") => ({
  source: 1,
  name,
  dependency: name,
  title: `${name} advisory`,
  url: `https://github.com/advisories/${id}`,
  severity,
  range: "*",
});
const listed = [...ACCEPTED_TAR_ADVISORIES];
const allListed = listed.map((id) => advisory("tar", id));
/** The shape `npm audit --json` gives for the tar chain: tar, and the two packages that pin it. */
const report = (tarVia = allListed, extra = {}, change = (r) => r) => {
  const vulnerabilities = {
    "@openclaw/fs-safe": {
      name: "@openclaw/fs-safe",
      severity: "high",
      via: ["tar"],
      nodes: ["node_modules/@openclaw/fs-safe"],
    },
    openclaw: {
      name: "openclaw",
      severity: "high",
      via: ["@openclaw/fs-safe", "tar"],
      nodes: ["node_modules/openclaw"],
    },
    tar: { name: "tar", severity: "high", via: tarVia, nodes: ["node_modules/tar"] },
    ...extra,
  };
  return change({
    auditReportVersion: 2,
    vulnerabilities,
    metadata: { vulnerabilities: { total: Object.keys(vulnerabilities).length } },
  });
};
const clean = () => ({
  auditReportVersion: 2,
  vulnerabilities: {},
  metadata: { vulnerabilities: { total: 0 } },
});
const refused = (r, lock = pinned) => judgeAudit(r, lock).unaccepted;

test("the listed tar advisories pass for the pinned tar, and only those", () => {
  const all = judgeAudit(report(), pinned);
  assert.equal(ACCEPTED_TAR_ADVISORIES.size, 22);
  assert.equal(all.accepted.length, 22);
  assert.deepEqual(all.unaccepted, []);
});

test("the advisory tar 7.5.24 fixes is not on the list", () => {
  assert.ok(!ACCEPTED_TAR_ADVISORIES.has("GHSA-ph3c-p786-j4rp"));
  assert.deepEqual(
    refused(report([...allListed, advisory("tar", "GHSA-ph3c-p786-j4rp")])).map((a) => a.id),
    ["GHSA-ph3c-p786-j4rp"],
  );
});

test("a tar advisory that is not on the list fails", () => {
  assert.deepEqual(
    refused(report([advisory("tar", listed[0]), advisory("tar", "GHSA-aaaa-bbbb-cccc")])).map(
      (a) => a.id,
    ),
    ["GHSA-aaaa-bbbb-cccc"],
  );
});

test("an advisory for any other package fails, a low one too", () => {
  const { accepted, unaccepted } = judgeAudit(
    report(allListed, {
      minimatch: {
        name: "minimatch",
        severity: "low",
        via: [advisory("minimatch", "GHSA-3924-r96c-gp9w", "low")],
        nodes: ["node_modules/minimatch"],
      },
    }),
    pinned,
  );
  assert.equal(accepted.length, 22);
  assert.deepEqual(
    unaccepted.map((a) => [a.name, a.id]),
    [["minimatch", "GHSA-3924-r96c-gp9w"]],
  );
});

test("a listed id reported for another package is not accepted", () => {
  const other = { name: "other", via: [advisory("other", listed[0])], nodes: ["node_modules/tar"] };
  assert.equal(refused(report(allListed, { other })).length, 1);
  // Nor one filed under tar's entry that names another package.
  assert.equal(refused(report([advisory("other", listed[0])])).length, 1);
});

test("the exception holds for the pinned tar version only, and for one copy of it", () => {
  assert.equal(refused(report(), lockWith("7.5.22")).length, 22);
  assert.equal(refused(report(), lockWith(ACCEPTED_TAR_VERSION, "6.2.1")).length, 22);
  assert.equal(refused(report(), { packages: {} }).length, 22);
  assert.equal(refused(report(), {}).length, 22);
  // A second copy installed under an alias.
  const aliased = {
    packages: {
      "node_modules/tar": { version: ACCEPTED_TAR_VERSION },
      "node_modules/tar6": { name: "tar", version: "6.2.1" },
    },
  };
  assert.equal(tarCopies(aliased).length, 2);
  assert.equal(refused(report(), aliased).length, 22);
  // Or reported by npm at any place but the one tar.
  const elsewhere = report(allListed, {}, (r) => {
    r.vulnerabilities.tar.nodes = ["node_modules/tar", "node_modules/tar6"];
    return r;
  });
  assert.equal(refused(elsewhere).length, 22);
  const nowhere = report(allListed, {}, (r) => {
    delete r.vulnerabilities.tar.nodes;
    return r;
  });
  assert.equal(refused(nowhere).length, 22);
});

test("a clean report passes with nothing accepted", () => {
  assert.deepEqual(judgeAudit(clean(), lockWith("8.0.2")), { accepted: [], unaccepted: [] });
});

test("a report of another version, or none, is unreadable", () => {
  assert.throws(() =>
    judgeAudit(
      report(allListed, {}, (r) => ({ ...r, auditReportVersion: 3 })),
      pinned,
    ),
  );
  assert.throws(() =>
    judgeAudit(
      report(allListed, {}, (r) => {
        delete r.auditReportVersion;
        return r;
      }),
      pinned,
    ),
  );
  assert.throws(() => judgeAudit({ error: { code: "ENOLOCK" } }, pinned));
  assert.throws(() => judgeAudit({ ...clean(), error: { code: "ENOLOCK" } }, pinned));
  assert.throws(() => judgeAudit({}, pinned));
  assert.throws(() => judgeAudit(null, pinned));
  assert.throws(() => judgeAudit([], pinned));
});

test("an empty report without metadata is unreadable, not clean", () => {
  assert.throws(() => judgeAudit({ auditReportVersion: 2, vulnerabilities: {} }, pinned));
  assert.throws(() => judgeAudit({ auditReportVersion: 2, vulnerabilities: [] }, pinned));
  assert.throws(() => judgeAudit({ ...clean(), vulnerabilities: [] }, pinned));
  assert.throws(() =>
    judgeAudit({ ...clean(), metadata: { vulnerabilities: { total: "0" } } }, pinned),
  );
});

test("a vulnerability count that disagrees with the entries is unreadable", () => {
  assert.throws(() =>
    judgeAudit({ ...clean(), metadata: { vulnerabilities: { total: 2 } } }, pinned),
  );
  assert.throws(() =>
    judgeAudit(
      report(allListed, {}, (r) => {
        r.metadata.vulnerabilities.total = 4;
        return r;
      }),
      pinned,
    ),
  );
});

test("an entry with no via, or an empty one, fails", () => {
  for (const lodash of [
    { name: "lodash", severity: "critical" },
    { name: "lodash", severity: "critical", via: [] },
    { name: "lodash", severity: "critical", via: "tar" },
  ]) {
    assert.deepEqual(
      refused(report(allListed, { lodash })).map((a) => a.name),
      ["lodash"],
    );
  }
  // An entry that is not an entry, or is filed under another name.
  assert.equal(refused(report(allListed, { lodash: null })).length, 1);
  assert.equal(refused(report(allListed, { lodash: { name: "tar", via: ["tar"] } })).length, 1);
});

test("a via that names the entry itself, an inherited key, or nothing reported fails", () => {
  for (const via of ["lodash", "constructor", "__proto__", "toString", "gone"]) {
    const lodash = { name: "lodash", severity: "high", via: [via] };
    assert.deepEqual(
      refused(report(allListed, { lodash })).map((a) => a.name),
      ["lodash"],
      via,
    );
  }
  // And a via that is neither a name nor an advisory.
  for (const via of [null, 7, ["tar"]]) {
    assert.equal(refused(report([...allListed, via])).length, 1);
  }
});

test("the advisory id is read from the whole URL", () => {
  for (const url of [
    `https://github.com/advisories/GHSA-ZZZZ-9999-ZZZZ/${listed[0]}`,
    `https://github.com/advisories/${listed[0]}/GHSA-aaaa-bbbb-cccc`,
    `https://github.com/advisories/GHSA-aaaa-bbbb-cccc?also=${listed[0]}`,
    `https://example.com/advisories/${listed[0]}`,
    `http://github.com/advisories/${listed[0]}`,
    `https://github.com/advisories/${listed[0]}\n`,
    listed[0],
    undefined,
    7,
  ]) {
    const via = [...allListed, { ...advisory("tar", listed[0]), url }];
    assert.equal(refused(report(via)).length, 1, String(url));
  }
});

test("the image's lockfile installs exactly the tar the exception is written for", () => {
  const lock = JSON.parse(
    readFileSync(new URL(`../${IMAGE_DIR}/package-lock.json`, import.meta.url), "utf8"),
  );
  assert.deepEqual(tarCopies(lock), [{ path: "node_modules/tar", version: ACCEPTED_TAR_VERSION }]);
  const manifest = JSON.parse(
    readFileSync(new URL(`../${IMAGE_DIR}/package.json`, import.meta.url), "utf8"),
  );
  assert.equal(manifest.overrides.tar, ACCEPTED_TAR_VERSION);
});

test("started through a symlinked path, the script still audits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "optio-audit-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(fileURLToPath(new URL("../", import.meta.url)), join(dir, "repo"), "dir");
  // npm is taken off the PATH: the run must fail on the missing npm, which shows main() ran,
  // without asking the registry anything.
  const result = spawnSync(
    process.execPath,
    [join(dir, "repo", "scripts", "audit-openclaw-image.mjs")],
    { encoding: "utf8", env: { ...process.env, PATH: dir } },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ENOENT/);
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
