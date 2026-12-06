// The dependency audit of the OpenClaw CLI the agent images install (images/openclaw).
//
// It is `npm audit --prefix images/openclaw --omit=dev --audit-level=low` with one accepted
// exception, which npm itself cannot express (it has no ignore-by-advisory): the node-tar
// advisories listed below, for tar 7.5.22 only.
//
// Why they are accepted (the maintainer's decision, December 2026):
// - openclaw 2026.9.2 and its @openclaw/fs-safe 0.8.1 pin tar 7.5.22 exactly;
// - no 7.x release fixes these advisories, the first fixed version is 8.0.2;
// - tar 8 is a rewrite with another entry API, and overriding it under this OpenClaw breaks it
//   (`openclaw backup verify` fails with "entry.concat is not a function");
// - the OpenClaw releases that left Node 22 behind do not clear the audit either.
//
// REMOVE this exception (and this script: put the plain `npm audit` line back in
// .github/workflows/ci.yml and scripts/check-push.mjs) once an OpenClaw release works on
// tar >= 8.0.2.
//
// Everything else still fails: an advisory for any other package, a tar advisory that is not on
// the list, and the listed ones against any other tar version.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const IMAGE_DIR = "images/openclaw";
export const ACCEPTED_TAR_VERSION = "7.5.22";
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
  "GHSA-ph3c-p786-j4rp",
  "GHSA-xm6h-2993-3ch9",
  "GHSA-9hmx-4f52-v64x",
  "GHSA-9239-v992-p74f",
]);

const advisoryId = (url) => /GHSA(-[0-9a-z]{4}){3}/.exec(url ?? "")?.[0] ?? null;

/** Every installed version of tar in an npm lockfile (v2 / v3 `packages`). */
export function tarVersions(lock) {
  return Object.entries(lock?.packages ?? {})
    .filter(([path]) => path === "node_modules/tar" || path.endsWith("/node_modules/tar"))
    .map(([, pkg]) => pkg.version);
}

/**
 * Sort what `npm audit --json` reported into accepted and unaccepted advisories. Anything this
 * can't read as the listed exception is unaccepted, so an unknown report shape fails the audit.
 */
export function judgeAudit(report, lock) {
  const vulnerabilities = report?.vulnerabilities;
  if (!vulnerabilities || typeof vulnerabilities !== "object" || report.error) {
    throw new Error(
      `npm audit did not return a report: ${JSON.stringify(report?.error ?? report)}`,
    );
  }
  const versions = tarVersions(lock);
  const tarAsAccepted = versions.length > 0 && versions.every((v) => v === ACCEPTED_TAR_VERSION);
  const accepted = [];
  const unaccepted = [];
  let advisories = 0;
  for (const [name, vulnerability] of Object.entries(vulnerabilities)) {
    for (const via of vulnerability.via ?? []) {
      // A string names another vulnerable package this one depends on; that package's own
      // entry carries the advisories.
      if (typeof via === "string") {
        if (!vulnerabilities[via]) unaccepted.push({ name, id: null, title: `via ${via}` });
        continue;
      }
      advisories++;
      const id = advisoryId(via.url);
      const entry = { name: via.name ?? name, id, title: via.title, severity: via.severity };
      if (
        tarAsAccepted &&
        entry.name === "tar" &&
        name === "tar" &&
        ACCEPTED_TAR_ADVISORIES.has(id)
      )
        accepted.push(entry);
      else unaccepted.push(entry);
    }
  }
  // A report that counts vulnerabilities but lists no advisory is one this can't judge.
  const counted = Object.values(report.metadata?.vulnerabilities ?? {}).reduce(
    (sum, n) => sum + (typeof n === "number" ? n : 0),
    0,
  );
  const total = report.metadata?.vulnerabilities?.total;
  const reported = typeof total === "number" ? total : counted;
  if (advisories === 0 && (reported > 0 || Object.keys(vulnerabilities).length > 0)) {
    unaccepted.push({ name: "?", id: null, title: "vulnerabilities reported without advisories" });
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
    readFileSync(new URL(`../${IMAGE_DIR}/package-lock.json`, import.meta.url)),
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

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
