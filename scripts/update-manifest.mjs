// The updater must use its own trusted copy of this file, never a script from
// the release being checked. See docs/update-manifest.md for the trust inputs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const publisher = "jonwiggins/optio";
const registry = `ghcr.io/${publisher}`;
const policyPath = ".github/update-compatibility.json";
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const platforms = ["linux/amd64", "linux/arm64"];
const required = {
  databaseMigration: false,
  storageConversion: false,
  rbacChange: false,
  irreversibleStartupRewrite: false,
  agentUpgrade: false,
  localProtocolChange: false,
};
const manual = {
  mode: "manual",
  reviewedCommit: null,
  constraints: Object.fromEntries(Object.keys(required).map((key) => [key, null])),
};

function sha(value) {
  assert.match(value, /^(?!0{40}$)[a-f0-9]{40}$/, "expected a full git commit");
  return value;
}

function digest(value) {
  assert.match(value, /^sha256:(?!0{64}$)[a-f0-9]{64}$/, "expected an immutable SHA-256 digest");
  return value;
}

function hash(bytes) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length, "missing artifact bytes");
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function release({ version, sha: commit }) {
  assert.match(version, stable, "expected a stable release version");
  return { version, sha: sha(commit) };
}

function older(a, b) {
  const left = a.split(".");
  const right = b.split(".");
  const i = left.findIndex((part, j) => part !== right[j]);
  return i !== -1 && BigInt(left[i]) < BigInt(right[i]);
}

function service(name, { index, platforms: pins }) {
  const hashes = platforms.map((p) => digest(pins[p]));
  assert.equal(new Set([index, ...hashes]).size, 3, "an index needs two distinct platforms");
  return {
    repository: `${registry}-${name}`,
    index: digest(index),
    platforms: Object.fromEntries(platforms.map((platform, i) => [platform, hashes[i]])),
  };
}

// Rebuild the exact permitted shape. Extra platforms, repositories, arbitrary
// commands, future schema versions or partial policies must never pass silently.
// Structural validation alone provides NO authentication.
export function validateUpdateManifest(manifest, { target, baseline }) {
  const expected = {
    schemaVersion: 1,
    publisher,
    target: release(target),
    baseline: release(baseline),
    chart: {
      repository: registry,
      manifest: digest(manifest.chart.manifest),
      archive: digest(manifest.chart.archive),
    },
    images: {
      api: service("api", manifest.images.api),
      web: service("web", manifest.images.web),
    },
    compatibility:
      manifest.compatibility.mode === "manual"
        ? manual
        : {
            mode: "reviewed",
            reviewedCommit: sha(manifest.compatibility.reviewedCommit),
            constraints: required,
          },
  };
  assert.ok(
    older(baseline.version, target.version) && target.sha !== baseline.sha,
    "invalid upgrade direction",
  );
  assert.notEqual(expected.chart.manifest, expected.chart.archive);
  assert.notEqual(expected.images.api.index, expected.images.web.index);
  assert.deepEqual(manifest, expected, "manifest does not match the trusted release and baseline");
  return manifest;
}

function readIndex(name, bytes) {
  const index = hash(bytes);
  const data = JSON.parse(bytes);
  assert.equal(data.schemaVersion, 2);
  assert.ok(
    [
      "application/vnd.oci.image.index.v1+json",
      "application/vnd.docker.distribution.manifest.list.v2+json",
    ].includes(data.mediaType),
    "expected an image index",
  );
  const pins = {};
  const attestations = [];
  for (const { mediaType, platform, annotations, digest: pin } of data.manifests) {
    assert.ok(
      [
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
      ].includes(mediaType),
      "unexpected index member",
    );
    digest(pin);
    const key = `${platform.os}/${platform.architecture}`;
    if (
      key === "unknown/unknown" &&
      annotations?.["vnd.docker.reference.type"] === "attestation-manifest"
    ) {
      attestations.push(annotations["vnd.docker.reference.digest"]);
      continue;
    }
    assert.ok(platforms.includes(key) && !pins[key], "unexpected or duplicate platform");
    assert.ok(
      !platform.variant || platform.variant === (key === "linux/arm64" ? "v8" : "v1"),
      "unsupported CPU variant",
    );
    pins[key] = pin;
  }
  assert.ok(
    attestations.every((d) => Object.values(pins).includes(d)),
    "unrelated provenance",
  );
  return service(name, { index, platforms: pins });
}

// Compare independently fetched OCI bytes to the verified document before use.
// The container runtime must still pull by digest and verify its layers.
export function verifyReleaseArtifacts(manifest, { api, web, chart, archive }) {
  assert.deepEqual(readIndex("api", api), manifest.images.api);
  assert.deepEqual(readIndex("web", web), manifest.images.web);
  assert.equal(hash(chart), manifest.chart.manifest);
  assert.equal(hash(archive), manifest.chart.archive);
  const metadata = JSON.parse(chart);
  assert.equal(metadata.schemaVersion, 2);
  // OCI allows Helm to omit the manifest media type. Descriptors still require it.
  if (Object.hasOwn(metadata, "mediaType")) {
    assert.equal(metadata.mediaType, "application/vnd.oci.image.manifest.v1+json");
  }
  assert.equal(metadata.config.mediaType, "application/vnd.cncf.helm.config.v1+json");
  assert.equal(metadata.layers.length, 1);
  assert.equal(metadata.layers[0].mediaType, "application/vnd.cncf.helm.chart.content.v1.tar+gzip");
  assert.equal(metadata.layers[0].digest, manifest.chart.archive);
}

export function verifyUpdateManifest({ directory, target, baseline, trustedRoot }) {
  const bytes = readFileSync(join(directory, "optio-update.json"));
  const manifest = validateUpdateManifest(JSON.parse(bytes), { target, baseline });
  const ref = `refs/tags/v${target.version}`;
  const bundle = resolve(directory, "optio-update.sigstore.json");
  // Verify exactly the bytes we parsed, even if the download is replaced.
  const temp = mkdtempSync(join(tmpdir(), "optio-update-"));
  try {
    const file = join(temp, "optio-update.json");
    writeFileSync(file, bytes);
    execFileSync(
      "gh",
      [
        "attestation",
        "verify",
        file,
        "--bundle",
        bundle,
        "--repo",
        publisher,
        "--cert-identity",
        `https://github.com/${publisher}/.github/workflows/release.yml@${ref}`,
        "--cert-oidc-issuer",
        "https://token.actions.githubusercontent.com",
        "--source-ref",
        ref,
        "--source-digest",
        target.sha,
        "--signer-digest",
        target.sha,
        "--predicate-type",
        "https://slsa.dev/provenance/v1",
        "--deny-self-hosted-runners",
        ...(trustedRoot ? ["--custom-trusted-root", resolve(trustedRoot)] : []),
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    return manifest;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();

// A version-specific review must cover the complete source tree, except the
// review record and release notes. No operator input can set these flags.
function compatibility(target, baseline) {
  if (!git("ls-tree", "--name-only", target.sha, "--", policyPath)) return manual;
  const review = JSON.parse(git("show", `${target.sha}:${policyPath}`));
  if (review.version !== target.version) return manual;
  const reviewedCommit = sha(review.reviewedCommit);
  assert.deepEqual(
    review,
    { version: target.version, baseline, reviewedCommit, constraints: required },
    "invalid compatibility review",
  );
  git("merge-base", "--is-ancestor", baseline.sha, reviewedCommit);
  git("merge-base", "--is-ancestor", reviewedCommit, target.sha);
  if (
    git(
      "diff",
      "--name-only",
      reviewedCommit,
      target.sha,
      "--",
      ".",
      ":(exclude)CHANGELOG.md",
      `:(exclude)${policyPath}`,
    )
  )
    return manual;
  if (
    git(
      "diff",
      "--name-only",
      baseline.sha,
      target.sha,
      "--",
      "apps/api/src/db",
      "helm/optio",
      "images",
      "packages/shared/src/types/local.ts",
      "apps/api/src/ws/local-daemon.ts",
    )
  )
    return manual;
  return { mode: "reviewed", reviewedCommit, constraints: required };
}

function generate(directory, chart, archive) {
  const { GITHUB_REF: ref, GITHUB_SHA: commit, GITHUB_REPOSITORY: repo } = process.env;
  assert.equal(repo, publisher);
  const target = release({ version: ref.slice("refs/tags/v".length), sha: commit });
  assert.equal(ref, `refs/tags/v${target.version}`);
  assert.equal(git("rev-parse", "HEAD"), target.sha);
  assert.equal(git("rev-parse", `${ref}^{commit}`), target.sha);
  const prior = git("tag", "--merged", "HEAD", "--sort=-version:refname", "-l", "v*")
    .split("\n")
    .map((tag) => tag.slice(1))
    .find((v) => stable.test(v) && older(v, target.version));
  assert.ok(prior, "missing previous stable release");
  const baseline = release({
    version: prior,
    sha: git("rev-parse", `refs/tags/v${prior}^{commit}`),
  });
  const manifest = {
    schemaVersion: 1,
    publisher,
    target,
    baseline,
    chart: { repository: registry, manifest: chart, archive },
    images: {
      api: readIndex("api", readFileSync(join(directory, "api.json"))),
      web: readIndex("web", readFileSync(join(directory, "web.json"))),
    },
    compatibility: compatibility(target, baseline),
  };
  return validateUpdateManifest(manifest, { target, baseline });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, directory, ...args] = process.argv.slice(2);
  if (command === "generate" && args.length === 2) {
    console.log(JSON.stringify(generate(directory, ...args)));
  } else if (command === "verify" && (args.length === 4 || args.length === 5)) {
    const [version, commit, prior, source, trustedRoot] = args;
    console.log(
      JSON.stringify(
        verifyUpdateManifest({
          directory,
          target: { version, sha: commit },
          baseline: { version: prior, sha: source },
          trustedRoot,
        }),
      ),
    );
  } else
    throw new Error(
      "Usage: update-manifest.mjs generate DIR CHART ARCHIVE | verify DIR TARGET_VERSION TARGET_SHA BASE_VERSION BASE_SHA [TRUSTED_ROOT]",
    );
}
