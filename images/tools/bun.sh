#!/bin/sh
# bun, the latest release, verified with bun's signature (images/node.Dockerfile,
# images/full.Dockerfile).
#
# Each release's SHASUMS256.txt.asc is signed by the Robobun key, which bun's
# own images verify against (dockerhub/*/Dockerfile in oven-sh/bun); bun.asc
# beside this script is that key. The latest release is resolved once (the tag
# /releases/latest redirects to), and the archive and the signed checksums are
# both fetched from that tag. The archive is the one https://bun.sh/install
# picks on a host with AVX2.
#
# The signed checksums name the archive without its version, so a host serving
# an older release's archive and checksums under the newest tag would pass
# them. The extracted bun must therefore report the version that was asked
# for, and no version below the floor is ever installed.
set -eu

signer=F3DCC08A8572C0749B3E18888EAB4D40A7B22B59
# The oldest version this image may get: only ever move it up.
floor=1.4.5
here="$(cd "$(dirname "$0")" && pwd)"

# version_ge A B: A >= B, both MAJOR.MINOR.PATCH, compared as numbers.
version_ge() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    if (a !~ /^[0-9]+\.[0-9]+\.[0-9]+$/ || b !~ /^[0-9]+\.[0-9]+\.[0-9]+$/) exit 2
    split(a, x, "."); split(b, y, ".")
    for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 }
    exit 0
  }'
}

case "$(dpkg --print-architecture)" in
  amd64) target=x64 ;;
  arm64) target=aarch64 ;;
  *) echo "bun: unsupported architecture" >&2; exit 1 ;;
esac

tag="$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/oven-sh/bun/releases/latest)"
tag="${tag##*/}"
version="${tag#bun-v}"
case "$tag" in
  bun-v[0-9]*) ;;
  *) echo "bun: unexpected latest release '$tag'" >&2; exit 1 ;;
esac
if ! version_ge "$version" "$floor"; then
  echo "bun: $version is below the floor $floor" >&2
  exit 1
fi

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

unzip -q -j "$work/bun.zip" "bun-linux-$target/bun" -d "$work"
reported="$("$work/bun" --version)"
if [ "$reported" != "$version" ]; then
  echo "bun: asked for $version, the archive is '$reported'" >&2
  exit 1
fi
install -m 0755 "$work/bun" /usr/local/bin/bun
gpgconf --kill all 2>/dev/null || true
rm -rf "$work"
