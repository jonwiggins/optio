// The dependency audit of the OpenClaw CLI the agent images install (images/openclaw).
//
// It is `npm audit --prefix images/openclaw --omit=dev --audit-level=low` with one accepted
// exception, which npm itself cannot express (it has no ignore-by-advisory): the 22 node-tar
// advisories listed below, for tar 7.5.24 only.
//
// Why they are accepted (the maintainer's decision, December 2026):
// - openclaw 2026.9.2 and its @openclaw/fs-safe 0.8.1 ask for tar 7.5.22 exactly; the image
//   overrides that to 7.5.24, the last 7.x, which OpenClaw works on and which fixes the one
//   advisory of this family that has a 7.x fix (GHSA-ph3c-p786-j4rp, not accepted here);
// - no 7.x release fixes the 22 listed: 21 are fixed in 8.0.0, one (GHSA-7c32-79xj-j3jp) in 8.0.2;
// - tar 8 is a rewrite with another entry API, and overriding it under this OpenClaw breaks it
//   (`openclaw backup verify` fails with "entry.concat is not a function");
// - the OpenClaw releases that left Node 22 behind do not clear the audit either.
//
// REMOVE this exception (and this script: put the plain `npm audit` line back in
// .github/workflows/ci.yml and scripts/check-push.mjs) once an OpenClaw release works on
// tar >= 8.0.2.
//
// Everything else fails: an advisory for any other package, a tar advisory that is not on the
// list, the listed ones against any other tar version or a second copy of tar, and any report
// this does not positively understand.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const IMAGE_DIR = "images/openclaw";
export const ACCEPTED_TAR_VERSION = "7.5.24";
const TAR_NODE = "node_modules/tar";
export const ACCEPTED_TAR_ADVISORIES = new Set([
  "GHSA-25mm-r35j-6hgm",
  "GHSA-mhqm-9wj8-w7r4",
  "GHSA-jmj2-9c5q-vw73",
  "GHSA-hqgx-p3r3-2cfg",
  "GHSA-gvrf-jx37-rjv5",
  "GHSA-6wwr-g865-f46r",
  "GHSA-4pf9-5fpx-xmr6",
  "GHSA-3wwj-8j6r-q339",
  "GHSA-98v3-7xjr-fg83",
  "GHSA-wpwg-r92p-fjjh",
  "GHSA-rgjp-p5j7-w36x",
  "GHSA-qv2w-fc3h-pm27",
  "GHSA-p96f-8xj2-g85p",
  "GHSA-mpg7-vg3p-wc3m",
  "GHSA-ffhw-4r4q-5cwv",
  "GHSA-7c32-79xj-j3jp",
  "GHSA-72fp-85cc-g945",
  "GHSA-xm6h-2993-3ch9",
  "GHSA-9hmx-4f52-v64x",
  "GHSA-9239-v992-p74f",
  // Published December 7, 2026, fixed in 8.0.0 and in no 7.x: crafted symlink linkpaths make the
  // async extract's path reservation (getDirs) quadratic until the heap runs out. The same class
  // as the ones above: reachable only when OpenClaw unpacks an archive from an untrusted source.
  "GHSA-5qxq-cgm8-6j7r",
  "GHSA-343g-5v7x-x325",
]);

// The whole URL, so an id is never picked out of a longer one.
const ADVISORY_URL = /^https:\/\/github\.com\/advisories\/(GHSA(?:-[0-9a-z]{4}){3})$/;
const advisoryId = (url) =>
  typeof url === "string" ? (ADVISORY_URL.exec(url)?.[1] ?? null) : null;
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Every installed copy of tar in an npm lockfile (v2 / v3 `packages`), as `{ path, version }`:
 * by install path, and by name for a copy installed under an alias.
 */
export function tarCopies(lock) {
  return Object.entries(isRecord(lock?.packages) ? lock.packages : {})
    .filter(
      ([path, pkg]) => path === TAR_NODE || path.endsWith(`/${TAR_NODE}`) || pkg?.name === "tar",
    )
    .map(([path, pkg]) => ({ path, version: pkg?.version }));
}

/**
 * Sort what `npm audit --json` reported into accepted and unaccepted advisories. Throws on a
 * report it cannot read; anything in a readable report that is not positively the listed
 * exception is unaccepted. Either way the audit fails.
 */
export function judgeAudit(report, lock) {
  const unreadable = (why) => new Error(`npm audit did not return a report this can read: ${why}`);
  if (!isRecord(report)) throw unreadable("not an object");
  if (report.error) throw unreadable(JSON.stringify(report.error));
  if (report.auditReportVersion !== 2)
    throw unreadable(`auditReportVersion ${JSON.stringify(report.auditReportVersion)}, not 2`);
  const vulnerabilities = report.vulnerabilities;
  if (!isRecord(vulnerabilities)) throw unreadable("no vulnerabilities object");
  const names = Object.keys(vulnerabilities);
  const total = report.metadata?.vulnerabilities?.total;
  if (typeof total !== "number") throw unreadable("no metadata.vulnerabilities.total");
  if (total !== names.length)
    throw unreadable(`metadata counts ${total} vulnerabilities, the report lists ${names.length}`);

  const copies = tarCopies(lock);
  const tarAsAccepted =
    copies.length === 1 &&
    copies[0].path === TAR_NODE &&
    copies[0].version === ACCEPTED_TAR_VERSION;
  const accepted = [];
  const unaccepted = [];
  for (const name of names) {
    const vulnerability = vulnerabilities[name];
    const refuse = (title, more = {}) => unaccepted.push({ name, id: null, title, ...more });
    if (!isRecord(vulnerability) || vulnerability.name !== name) {
      refuse("an entry this cannot read");
      continue;
    }
    const { via, nodes } = vulnerability;
    if (!Array.isArray(via) || via.length === 0) {
      refuse("vulnerable with no advisory or dependency named");
      continue;
    }
    const onlyTheOneTar = Array.isArray(nodes) && nodes.length === 1 && nodes[0] === TAR_NODE;
    for (const item of via) {
      // A string names another vulnerable package this one depends on; that package's own
      // entry carries the advisories.
      if (typeof item === "string") {
        if (item === name || !Object.hasOwn(vulnerabilities, item)) refuse(`via ${item}`);
        continue;
      }
      if (!isRecord(item)) {
        refuse("an advisory this cannot read");
        continue;
      }
      const id = advisoryId(item.url);
      const entry = { name: item.name, id, title: item.title ?? item.url, severity: item.severity };
      if (
        tarAsAccepted &&
        name === "tar" &&
        item.name === "tar" &&
        onlyTheOneTar &&
        id !== null &&
        ACCEPTED_TAR_ADVISORIES.has(id)
      )
        accepted.push(entry);
      else unaccepted.push(entry);
    }
  }
  return { accepted, unaccepted };
}

function main() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const result = spawnSync("npm", ["audit", "--prefix", IMAGE_DIR, "--omit=dev", "--json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error || result.signal)
    throw result.error ?? new Error(`Audit stopped: ${result.signal}`);
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error(`npm audit did not return JSON: ${result.stderr}`);
  }
  const lock = JSON.parse(
    readFileSync(new URL(`../${IMAGE_DIR}/package-lock.json`, import.meta.url), "utf8"),
  );
  const { accepted, unaccepted } = judgeAudit(report, lock);
  if (unaccepted.length || ![0, 1].includes(result.status)) {
    for (const a of unaccepted) {
      console.error(`${a.severity ?? "unknown"}: ${a.name} — ${a.title} (${a.id ?? "no id"})`);
    }
    throw new Error(
      `Unaccepted advisories in ${IMAGE_DIR}; run npm audit --prefix ${IMAGE_DIR} --omit=dev for details.`,
    );
  }
  console.log(
    accepted.length
      ? `${IMAGE_DIR} audit passed: ${accepted.length} node-tar advisories accepted for tar ${ACCEPTED_TAR_VERSION} (see scripts/audit-openclaw-image.mjs); nothing else reported.`
      : `${IMAGE_DIR} audit passed with no advisories: the tar exception in scripts/audit-openclaw-image.mjs is no longer needed, remove it.`,
  );
}

// Compared as real paths: started through a symlinked directory, argv[1] is not the module's
// own path, and the audit must not be skipped in silence.
const startedAs = process.argv[1] ? realpathSync(process.argv[1]) : null;
if (startedAs === realpathSync(fileURLToPath(import.meta.url))) main();
