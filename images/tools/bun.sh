#!/bin/sh
# bun, the latest release, verified with bun's signature (images/node.Dockerfile,
# images/full.Dockerfile).
#
# Each release's SHASUMS256.txt.asc is signed by the Robobun key, which bun's
# own images verify against (dockerhub/*/Dockerfile in oven-sh/bun); bun.asc
# beside this script is that key. The latest release is resolved once (the tag
# /releases/latest redirects to), and the archive and the signed checksums are
# both fetched from that tag, so they always belong together. The archive is
# the one https://bun.sh/install picks on a host with AVX2.
set -eu

signer=F3DCC08A8572C0749B3E18888EAB4D40A7B22B59
here="$(cd "$(dirname "$0")" && pwd)"

case "$(dpkg --print-architecture)" in
  amd64) target=x64 ;;
  arm64) target=aarch64 ;;
  *) echo "bun: unsupported architecture" >&2; exit 1 ;;
esac

tag="$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/oven-sh/bun/releases/latest)"
tag="${tag##*/}"
case "$tag" in
  bun-v[0-9]*) ;;
  *) echo "bun: unexpected latest release '$tag'" >&2; exit 1 ;;
esac

work="$(mktemp -d)"
GNUPGHOME="$work/gnupg"
export GNUPGHOME
mkdir -m 700 "$GNUPGHOME"

base="https://github.com/oven-sh/bun/releases/download/$tag"
curl -fsSL "$base/bun-linux-$target.zip" -o "$work/bun.zip"
curl -fsSL "$base/SHASUMS256.txt.asc" -o "$work/SHASUMS256.txt.asc"

gpg --batch --quiet --import "$here/bun.asc"
gpg --batch --assert-signer "$signer" --output "$work/SHASUMS256.verified" --verify "$work/SHASUMS256.txt.asc"
sum="$(awk -v f="bun-linux-$target.zip" '$2 == f { print $1 }' "$work/SHASUMS256.verified")"
[ -n "$sum" ] || { echo "bun: bun-linux-$target.zip is not in $tag's SHASUMS256.txt" >&2; exit 1; }
echo "$sum  $work/bun.zip" | sha256sum -c -

unzip -q -j "$work/bun.zip" "bun-linux-$target/bun" -d /usr/local/bin
gpgconf --kill all 2>/dev/null || true
rm -rf "$work"
