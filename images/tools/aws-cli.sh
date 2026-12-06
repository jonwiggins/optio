#!/bin/sh
# AWS CLI v2, the latest release, verified with AWS's signature (images/base.Dockerfile).
#
# AWS signs each archive (<archive>.sig) with the AWS CLI Team key, whose public
# key and fingerprint are in the AWS CLI install guide
# (https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html);
# aws-cli.asc beside this script is that key (it expires 2027-07-01: when AWS
# extends it, replace the file from the guide; the fingerprint stays). The
# newest release is resolved once, from the aws/aws-cli tags, and the archive
# and its signature are both fetched by that version. A tag can appear a little
# before its archive does: on a 404 the next older of the last three tags is
# tried; any other failure fails the build.
#
# The signature covers the archive's bytes, not its version, so a host serving
# an older, genuinely signed archive under the newest name would pass it. The
# extracted CLI must therefore report the version that was asked for, and no
# version below the floor is ever installed.
set -eu

signer=FB5DB77FD5C118B80511ADA8A6310ACC4672475C
# The oldest version this image may get: only ever move it up.
floor=2.43.3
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
  amd64) arch=x86_64 ;;
  arm64) arch=aarch64 ;;
  *) echo "aws-cli: unsupported architecture" >&2; exit 1 ;;
esac

work="$(mktemp -d)"
GNUPGHOME="$work/gnupg"
export GNUPGHOME
mkdir -m 700 "$GNUPGHOME"

tags="$(git ls-remote --tags --refs https://github.com/aws/aws-cli.git 'refs/tags/2.*')"
versions="$(printf '%s\n' "$tags" | sed 's|.*refs/tags/||' | grep -E '^2\.[0-9]+\.[0-9]+$' | sort -V | tail -n 3 | sort -rV)"
found=""
for version in $versions; do
  if ! version_ge "$version" "$floor"; then
    echo "aws-cli: $version is below the floor $floor" >&2
    exit 1
  fi
  url="https://awscli.amazonaws.com/awscli-exe-linux-${arch}-${version}.zip"
  status="$(curl -sSL -o "$work/awscliv2.zip" -w '%{http_code}' "$url")"
  case "$status" in
    200) found="$version"; break ;;
    404) echo "aws-cli: $version is not published yet; trying the release before it" >&2 ;;
    *) echo "aws-cli: $url answered HTTP $status" >&2; exit 1 ;;
  esac
done
[ -n "$found" ] || { echo "aws-cli: no archive for the newest releases ($versions)" >&2; exit 1; }
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-${arch}-${found}.zip.sig" -o "$work/awscliv2.zip.sig"

gpg --batch --quiet --import "$here/aws-cli.asc"
gpg --batch --assert-signer "$signer" --verify "$work/awscliv2.zip.sig" "$work/awscliv2.zip"

unzip -q "$work/awscliv2.zip" -d "$work"
reported="$("$work/aws/dist/aws" --version 2>&1)"
case "$reported" in
  "aws-cli/$found "*) ;;
  *) echo "aws-cli: asked for $found, the archive is '$reported'" >&2; exit 1 ;;
esac
"$work/aws/install"
gpgconf --kill all 2>/dev/null || true
rm -rf "$work"
