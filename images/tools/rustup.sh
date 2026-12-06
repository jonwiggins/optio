#!/bin/sh
# rustup-init, pinned, then the stable Rust toolchain for the current user
# (images/rust.Dockerfile, images/full.Dockerfile).
#
# rustup-init has no signature, only a .sha256 beside it on static.rust-lang.org
# (https://static.rust-lang.org/rustup/archive/<version>/<target>/rustup-init.sha256;
# the current version is in https://static.rust-lang.org/rustup/release-stable.toml),
# so the version stays pinned with those checksums. To bump: take the newest
# release at least a week old and copy the version and the two values here.
# rustup-init is what https://sh.rustup.rs downloads and runs; the toolchain it
# installs is checked by rustup itself.
set -eu

version=1.29.3

case "$(uname -m)" in
  x86_64) target=x86_64-unknown-linux-gnu sha256=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 ;;
  aarch64) target=aarch64-unknown-linux-gnu sha256=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282 ;;
  *) echo "rustup: unsupported architecture" >&2; exit 1 ;;
esac

work="$(mktemp -d)"
curl --proto '=https' --tlsv1.2 -fsSL "https://static.rust-lang.org/rustup/archive/${version}/${target}/rustup-init" -o "$work/rustup-init"
echo "$sha256  $work/rustup-init" | sha256sum -c -
chmod +x "$work/rustup-init"
"$work/rustup-init" -y
rm -rf "$work"
