# Supply chain review, 27 December 2026

I found no evidence of a backdoor in the checks below. This review covers
the repository at `828f5b1d0`. It does not establish that upstream releases,
deployed images, running pods or developer machines are free of malicious code.

## Scope and evidence

- I screened the 106 commits in `2ac8236c1..828f5b1d0` for dependency changes,
  new download locations, executable content and unusual outbound destinations.
  I spot-checked changes to Git credentials (#959, #1012), deployment admin
  access (#766), pod isolation (#803), privileged Docker (#900) and the .NET
  image (#1013). This was a targeted review of merged code. It did not verify
  contributor identities or review every line of every PR.
- All 1,463 distinct npm package and version pairs in the workspace, Pi and
  OpenClaw lockfiles matched the integrity values published by the npm registry.
  This checks for substitutions in the locks. A malicious version published
  by a compromised maintainer could still match. I also checked the three
  workspace patches and the install scripts for node-pty, the one dependency
  allowed to run build scripts by the workspace.
- The 18 distinct external GitHub action repository and version pairs matched
  the commits advertised by their upstream tags. The Android Gradle wrapper
  JAR and configured distribution checksum matched Gradle's published hashes.
  Gitleaks reported no findings in 1,416 scanned commits using the repository's
  rules and exclusions.

## Build changes

The API now runs the workspace's locked tsx production dependency. The web
build uses the installed Next.js binary. The agent images pin Codex and the
base image pins Gemini. Cursor now comes from a versioned archive whose
SHA-256 is checked before extraction. Both Linux architectures matched the
vendor's published checksums. The E2B example starts from a digest-pinned
Node image and pins both agent packages.

Rebuild the affected images and any prebuilt toolchains to pick up these
changes. When updating Cursor, verify both archives against their adjacent
`.sha256` files and change the URL and hashes together. The existing optional
install behavior remains in place. A failed download or checksum check leaves
Cursor out of the image.

## Outstanding risk

- The workspace audit verified the local Zod patch and the Pi production
  audit was clear. OpenClaw retains [22 accepted tar advisories](../../scripts/audit-openclaw-image.mjs).
  The existing backup implementation is incompatible with tar 8. A trial
  resolution of OpenClaw 2026.12.22 without overrides still reported tar
  and other advisories. Keep untrusted archives out of OpenClaw and omit
  it from `AGENT_CLIS` where unused.
- Global npm installs still resolve transitive dependencies at build time.
  Some optional language presets also follow upstream versions. See the
  [remaining image download exceptions](../../scripts/image-downloads.test.mjs).
