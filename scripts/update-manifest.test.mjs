import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateUpdateManifest, verifyReleaseArtifacts } from "./update-manifest.mjs";

const script = fileURLToPath(new URL("./update-manifest.mjs", import.meta.url));
const bytes = (obj) => Buffer.from(JSON.stringify(obj));
const hash = (buffer) => "sha256:" + createHash("sha256").update(buffer).digest("hex");
const pin = (c) => "sha256:" + c.repeat(64);
const mediaType = "application/vnd.oci.image.manifest.v1+json";
const index = (amd64, arm64) =>
  bytes({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [
      { mediaType, platform: { os: "linux", architecture: "amd64" }, digest: pin(amd64) },
      {
        mediaType,
        platform: { os: "linux", architecture: "arm64", variant: "v8" },
        digest: pin(arm64),
      },
      {
        mediaType,
        platform: { os: "unknown", architecture: "unknown" },
        digest: pin("f"),
        annotations: {
          "vnd.docker.reference.type": "attestation-manifest",
          "vnd.docker.reference.digest": pin(arm64),
        },
      },
    ],
  });
const archive = Buffer.from("fixture chart");
const chart = bytes({
  schemaVersion: 2,
  mediaType,
  config: { mediaType: "application/vnd.cncf.helm.config.v1+json" },
  layers: [
    { mediaType: "application/vnd.cncf.helm.chart.content.v1.tar+gzip", digest: hash(archive) },
  ],
});
const artifacts = { api: index("1", "2"), web: index("3", "4"), chart, archive };
const sample = readFileSync(new URL("./fixtures/optio-update.json", import.meta.url));
const manifest = JSON.parse(sample);
const { target, baseline } = manifest;

test("only the pinned release, publisher, source and two immutable platforms are accepted", () => {
  assert.equal(validateUpdateManifest(manifest, { target, baseline }).compatibility.mode, "manual");
  for (const change of [
    (m) => m.schemaVersion++,
    (m) => (m.publisher = "somebody/optio"),
    (m) => (m.target.sha = "d".repeat(40)),
    (m) => (m.baseline.sha = m.target.sha),
    (m) => (m.baseline.version = "1.8.0"),
    (m) => (m.images.web.repository += ":latest"),
    (m) => (m.chart.repository += "/another"),
    (m) => (m.images.api.index = "latest"),
    (m) => delete m.images.web.platforms["linux/arm64"],
    (m) => (m.images.web.platforms["windows/amd64"] = pin("5")),
    (m) => (m.images.web.platforms["linux/amd64"] = pin("4")),
    (m) => delete m.chart.archive,
    (m) => (m.compatibility.mode = "reviewed"),
    (m) => (m.compatibility.constraints.databaseMigration = true),
    (m) => (m.command = "unexpected input"),
  ]) {
    const bad = structuredClone(manifest);
    change(bad);
    assert.throws(() => validateUpdateManifest(bad, { target, baseline }), String(change));
  }
  for (const version of ["1.9.0", "1.11.0-rc.1", "v1.10.0", "01.10.0", "0.89.1"]) {
    const bad = { ...manifest, target: { ...target, version } };
    assert.throws(() => validateUpdateManifest(bad, bad));
  }
});

test("OCI digests cover both indices, their platforms and the Helm archive layer", () => {
  verifyReleaseArtifacts(manifest, artifacts);
  for (const name of Object.keys(artifacts)) {
    for (const replacement of [undefined, Buffer.concat([artifacts[name], Buffer.from(" ")])]) {
      assert.throws(() => verifyReleaseArtifacts(manifest, { ...artifacts, [name]: replacement }));
    }
  }
  for (const change of [
    (list) => list.splice(1),
    (list) => list.push(list[0]),
    (list) => (list[0].platform.os = "other"),
    (list) => (list[2].annotations["vnd.docker.reference.digest"] = pin("5")),
  ]) {
    const data = JSON.parse(artifacts.api);
    change(data.manifests);
    const api = bytes(data);
    const forged = structuredClone(manifest);
    forged.images.api.index = hash(api);
    assert.throws(() => verifyReleaseArtifacts(forged, { ...artifacts, api }));
  }
  const forged = structuredClone(manifest);
  const archive = Buffer.from("different package");
  forged.chart.archive = hash(archive);
  assert.throws(() => verifyReleaseArtifacts(forged, { ...artifacts, archive }));
});

test("Helm can omit only the top-level chart media type", () => {
  // Match the shape Helm pushed for v0.29.0, including both typed descriptors.
  const helm = JSON.parse(chart);
  delete helm.mediaType;
  Object.assign(helm.config, { digest: pin("a"), size: 674 });
  helm.layers[0].size = archive.length;
  const verify = (metadata) => {
    const raw = bytes(metadata);
    const proof = structuredClone(manifest);
    proof.chart.manifest = hash(raw);
    verifyReleaseArtifacts(proof, { ...artifacts, chart: raw });
  };

  verify(helm);
  assert.throws(() => verifyReleaseArtifacts(manifest, { ...artifacts, chart: bytes(helm) }));
  for (const type of [null, "", "application/vnd.oci.image.index.v1+json"]) {
    assert.throws(() => verify({ ...helm, mediaType: type }));
  }
  for (const change of [
    (m) => delete m.schemaVersion,
    (m) => delete m.config.mediaType,
    (m) => delete m.layers[0].mediaType,
    (m) => m.layers.push(m.layers[0]),
    (m) => (m.layers[0].digest = pin("b")),
  ]) {
    const bad = structuredClone(helm);
    change(bad);
    assert.throws(() => verify(bad), String(change));
  }
});

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "optio-release-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, content, mode) => {
    const dest = join(dir, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, { mode });
  };
  // No inherited git context from hooks or Actions, CLI auth or user configuration.
  const run = (cmd, args, env = {}, input) =>
    execFileSync(cmd, args, {
      input,
      cwd: dir,
      stdio: "pipe",
      encoding: "utf8",
      env: { PATH: dir + ":" + process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", ...env },
    }).trim();
  return { dir, write, run };
}

test("the offline verifier binds the signed bytes, exact workflow, tag, hosted runner and both SHAs", (t) => {
  const { dir, write, run } = fixture(t);
  write("optio-update.json", sample);
  write("trusted-root.jsonl", "fixture");
  // A fixture verifier instead of live signing or access to GitHub. It
  // rejects any omission or weakening of the CLI verification policy.
  write(
    "gh",
    `#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const assert = require("node:assert/strict");
const [cmd, op, subject, ...flags]=process.argv.slice(2);
assert.deepEqual([cmd,op],["attestation","verify"]);
assert.deepEqual(flags,[
  "--bundle",process.cwd()+"/optio-update.sigstore.json",
  "--repo","jonwiggins/optio",
  "--cert-identity","https://github.com/jonwiggins/optio/.github/workflows/release.yml@refs/tags/v1.10.0",
  "--cert-oidc-issuer","https://token.actions.githubusercontent.com",
  "--source-ref","refs/tags/v1.10.0","--source-digest","${target.sha}","--signer-digest","${target.sha}",
  "--predicate-type","https://slsa.dev/provenance/v1","--deny-self-hosted-runners",
  "--custom-trusted-root",process.cwd()+"/trusted-root.jsonl"
]);
assert.equal(readFileSync(flags[1],"utf8"),"trusted");
assert.equal(require("node:crypto").createHash("sha256").update(readFileSync(subject)).digest("hex"),"${hash(sample).slice(7)}");
`,
    0o755,
  );
  const verify = () =>
    JSON.parse(
      run(process.execPath, [
        script,
        "verify",
        dir,
        target.version,
        target.sha,
        baseline.version,
        baseline.sha,
        "trusted-root.jsonl",
      ]),
    );
  assert.throws(verify);
  write("optio-update.sigstore.json", "untrusted");
  assert.throws(verify);
  write("optio-update.sigstore.json", "trusted");
  assert.deepEqual(verify(), manifest);
  write("optio-update.json", bytes(manifest));
  assert.throws(verify);
});

function releaseRepo(t, changed = "apps/web/page.ts") {
  const { dir, write, run } = fixture(t);
  const git = (...args) => run("git", args);
  const commit = (file, content) => {
    write(file, content);
    git("add", "--", file);
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const baseline = { version: "1.9.0", sha: commit("before", "base") };
  git("tag", "v1.9.0");
  const reviewedCommit = commit(changed, "release content");
  git("tag", "v1.10.0-beta.1");
  const policy = {
    version: "1.10.0",
    baseline,
    reviewedCommit,
    constraints: Object.fromEntries(
      Object.keys(manifest.compatibility.constraints).map((k) => [k, false]),
    ),
  };
  write("api.json", artifacts.api);
  write("web.json", artifacts.web);
  const generate = (overrides = {}) => {
    const env = {
      GITHUB_REPOSITORY: "jonwiggins/optio",
      GITHUB_SHA: git("rev-parse", "HEAD"),
      GITHUB_REF: "refs/tags/v1.10.0",
      ...overrides,
    };
    return JSON.parse(
      run(process.execPath, [script, "generate", dir, hash(chart), hash(archive)], env),
    );
  };
  return { policy, commit, tag: () => git("tag", "v1.10.0"), generate };
}

test("generation defaults to manual and verifies its own release ref, checkout and publisher", (t) => {
  const { tag, generate, policy } = releaseRepo(t);
  tag();
  const proof = generate();
  assert.deepEqual(proof.baseline, policy.baseline);
  assert.equal(proof.target.sha, policy.reviewedCommit);
  assert.deepEqual(proof.compatibility, manifest.compatibility);
  verifyReleaseArtifacts(proof, artifacts);
  assert.throws(() => generate({ GITHUB_REPOSITORY: "somebody/optio" }));
  assert.throws(() => generate({ GITHUB_REF: "refs/heads/v1.10.0" }));
  assert.throws(() => generate({ GITHUB_SHA: policy.baseline.sha }));
});

test("only the reviewed tree can qualify, even with an explicit compatibility record", (t) => {
  for (const [file, extra, expected] of [
    ["apps/web/page.ts", "CHANGELOG.md", "reviewed"],
    ["apps/web/page.ts", "apps/api/src/server.ts", "manual"],
    ["apps/api/src/db/migrations/123.sql", "CHANGELOG.md", "manual"],
    ["helm/optio/templates/rbac.yaml", "CHANGELOG.md", "manual"],
    ["images/base.Dockerfile", "CHANGELOG.md", "manual"],
    ["packages/shared/src/types/local.ts", "CHANGELOG.md", "manual"],
  ]) {
    const { tag, generate, policy, commit } = releaseRepo(t, file);
    commit(".github/update-compatibility.json", bytes(policy));
    commit(extra, "after review");
    tag();
    const proof = generate();
    assert.equal(proof.compatibility.mode, expected, file);
    if (expected === "reviewed") {
      assert.equal(proof.compatibility.reviewedCommit, policy.reviewedCommit);
      proof.compatibility.constraints.irreversibleStartupRewrite = true;
      assert.throws(() => validateUpdateManifest(proof, proof));
    }
  }
});

test("the workflow collects immutable Buildx and Helm results only for the exact release tag", (t) => {
  const { dir, write, run } = fixture(t);
  const require = createRequire(new URL("../apps/cli/package.json", import.meta.url));
  const { jobs } = require("yaml").parse(
    readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"),
  );
  const step = (job, id) => jobs[job].steps.find((step) => step.id === id).run;
  assert.deepEqual(jobs["attest-update"].permissions, {
    attestations: "write",
    "id-token": "write",
  });
  const env = {
    RUNNER_TEMP: dir,
    GITHUB_OUTPUT: join(dir, "outputs"),
    GITHUB_REPOSITORY: "jonwiggins/optio",
    GITHUB_REF_TYPE: "tag",
    GITHUB_REF_NAME: "v1.10.0",
    CHART_VERSION: "1.10.0",
    REGISTRY: "ghcr.io",
    IMAGE_OWNER: "jonwiggins",
    SERVICE: "api",
  };
  write("index.json", bytes({ "containerimage.descriptor": { digest: hash(artifacts.api) } }));
  write("raw", artifacts.api);
  write(".helm-pkg/optio-1.10.0.tgz", archive);
  const capture = (overrides = {}) => {
    write("outputs", "");
    // Shell functions shadow both tools, including on developer machines with
    // an active Docker context. No registry requests or credentials.
    const script = `
      docker() {
        [[ "$*" == "buildx imagetools inspect --raw ghcr.io/jonwiggins/optio-api@${hash(artifacts.api)}" ]] || return 1
        cat raw
      }
      helm() {
        [[ "$*" == "push .helm-pkg/optio-1.10.0.tgz oci://ghcr.io/jonwiggins" ]] || return 1
        echo "Digest: ${hash(chart)}" >&2
      }
    `;
    for (const action of [step("merge-services", "index"), step("publish-chart", "push")]) {
      run("bash", ["-eo", "pipefail", "-s"], { ...env, ...overrides }, script + action);
    }
    return readFileSync(env.GITHUB_OUTPUT, "utf8");
  };
  assert.equal(capture(), `file=${dir}/api.json\nchart=${hash(chart)}\narchive=${hash(archive)}\n`);
  assert.equal(capture({ TAG_OVERRIDE: "v1.9.0" }), "");
  assert.equal(capture({ GITHUB_REF_NAME: "v1.10.0-beta.1" }), "");
  write("raw", "wrong bytes");
  assert.throws(() => capture());
});
