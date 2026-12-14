# Verify an Optio update

A successful [Release workflow](../.github/workflows/release.yml) for a stable
`vX.Y.Z` tag in `jonwiggins/optio` produces **optio-update.json** and
**optio-update.sigstore.json**. The second file is a
[GitHub artifact attestation](https://docs.github.com/en/actions/concepts/security/artifact-attestations)
bundle for the exact bytes of the first. Keep both files unchanged.

The manifest binds the tag's commit and one prior stable release to the Helm
OCI manifest, the packaged chart and the API and web images. Each image has
one index digest and separate Linux amd64 and arm64 manifest digests.
[Example with fictional digests](../scripts/fixtures/optio-update.json).

## Release maintainers

The workflow collects the [Buildx output](https://docs.docker.com/reference/cli/docker/buildx/imagetools/create/#metadata-file)
and the digest reported by `helm push`. It checks out the release history
to find the highest earlier stable tag merged into the target. A separate
job signs with GitHub's workflow identity. It has no checkout, registry
credentials or permission to create, edit or publish a GitHub release.

Use the normal tag push. A manual dispatch must use the same tag as the ref
and any override. Branch builds, previews, forks and mismatched overrides
produce no proof. After a successful run, download its artifact into an empty
directory. Here `version` excludes the leading `v`. Use the exact release run ID.

```sh
gh run download "$run_id" -R jonwiggins/optio -n "optio-update-v$version" -D proof
```

Verify the pair as below. Include both paths in the usual `gh release create`
command or attach them to the existing release with
`gh release upload "v$version" proof/optio-update.json proof/optio-update.sigstore.json`.
Keep draft and publication decisions with the maintainer. Actions artifacts
expire. Archive the pair before that happens.

## Verify a candidate

Use a trusted local copy of [the verifier](../scripts/update-manifest.mjs)
and a GitHub CLI supporting [these verification flags](https://cli.github.com/manual/gh_attestation_verify).
Select an independently trusted, published, stable release from
`jonwiggins/optio`. Resolve its tag to a full commit hash. Take the installed
version and commit from a verified deployment record. Never take these four
inputs from the downloaded files.

```sh
gh release download "v$version" -R jonwiggins/optio -D proof \
  -p optio-update.json -p optio-update.sigstore.json
node scripts/update-manifest.mjs verify proof "$version" "$commit" "$installed_version" "$installed_commit"
```

For offline verification, obtain a trusted root on a trusted connected machine
with [`gh attestation trusted-root`](https://cli.github.com/manual/gh_attestation_trusted-root).
Transfer it independently and append its path as the last argument. Protect it
separately from release downloads. Offline checks cannot establish current
release availability, ownership or withdrawal.

The command emits JSON on success and fails closed on mismatch. It checks
the exact workflow certificate identity, GitHub OIDC issuer, hosted runner,
source tag, signer and source commit, SLSA provenance and manifest schema.
**Successful verification can still mean manual upgrade required.** Missing
proof, a different installed baseline or an unknown compatibility flag must
also stop an assisted update.

A future updater can call the same functions directly. Both throw on failure.

```js
import { verifyUpdateManifest, verifyReleaseArtifacts } from "./scripts/update-manifest.mjs";

const manifest = verifyUpdateManifest({
  directory: "proof",
  target: { version, sha: commit },
  baseline: { version: installedVersion, sha: installedCommit },
  trustedRoot,
});
if (manifest.compatibility.mode !== "reviewed") throw new Error("Manual upgrade required");
verifyReleaseArtifacts(manifest, { api, web, chart, archive });
```

Supply four unmodified Node buffers fetched independently by digest. The
`api` and `web` buffers hold raw OCI indices. The `chart` buffer holds the raw
Helm OCI manifest and `archive` holds its chart layer. Fetch each with the
signed repository and digest. The verifier compares the hashes, the two
platform mappings and the archive layer descriptor. A runtime must still
pull images by digest and check the downloaded manifests and layers.
`validateUpdateManifest` checks structure alone and cannot establish identity.

## Compatibility review

This change ships **no reviewed baselines**. By default `compatibility.mode`
is `manual` and every constraint is `null` (unknown). No mode authorizes an
installation, rollback, migration or other cluster write.

For a future reviewed release, maintainers must check the complete diff from
the exact previous release. Confirm that existing storage, database major,
RBAC, agent images and Local clients can stay unchanged and that startup
makes no irreversible changes. Only after review, add
`.github/update-compatibility.json` through a reviewed PR. Its fields are
`version` (target), `baseline` (exact prior version and SHA), `reviewedCommit`
(full SHA at the end of the reviewed diff) and `constraints` (all six keys
from the example explicitly `false`). The workflow trusts the review record
in the tagged repository. It cannot prove a human performed that review.

The workflow verifies ancestry and exact baseline. Only the review record
and `CHANGELOG.md` may differ from the reviewed commit. Changes under the
API database directory, Helm chart or agent images, or to the shared Local
types or daemon WebSocket handler, force manual handling even with a review.
Invalid records for this version fail generation. A missing or older record
leaves the release manual.
