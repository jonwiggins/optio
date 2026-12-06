#!/bin/sh
# AWS CLI v2, the latest release, verified with AWS's signature (images/base.Dockerfile).
#
# AWS signs each archive (<archive>.sig) with the AWS CLI Team key, whose public
# key and fingerprint are in the AWS CLI install guide
# (https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html);
# aws-cli.asc beside this script is that key (it expires 2027-07-01: when AWS
# extends it, replace the file from the guide; the fingerprint stays). The
# newest release is resolved once, from the aws/aws-cli tags, and the archive
# and its signature are both fetched by that version, so they always belong
# together. A tag can appear a little before its archive does: the newest of
# the last three that has one is installed.
set -eu

signer=FB5DB77FD5C118B80511ADA8A6310ACC4672475C
here="$(cd "$(dirname "$0")" && pwd)"

case "$(dpkg --print-architecture)" in
  amd64) arch=x86_64 ;;
  arm64) arch=aarch64 ;;
  *) echo "aws-cli: unsupported architecture" >&2; exit 1 ;;
esac

work="$(mktemp -d)"
GNUPGHOME="$work/gnupg"
export GNUPGHOME
mkdir -m 700 "$GNUPGHOME"

versions="$(git ls-remote --tags --refs https://github.com/aws/aws-cli.git 'refs/tags/2.*' \
  | sed 's|.*refs/tags/||' | grep -E '^2\.[0-9]+\.[0-9]+$' | sort -V | tail -n 3 | sort -rV)"
found=""
for version in $versions; do
  url="https://awscli.amazonaws.com/awscli-exe-linux-${arch}-${version}.zip"
  if curl -fsSL "$url" -o "$work/awscliv2.zip"; then
    curl -fsSL "$url.sig" -o "$work/awscliv2.zip.sig"
    found="$version"
    break
  fi
done
[ -n "$found" ] || { echo "aws-cli: no archive for the newest releases ($versions)" >&2; exit 1; }

gpg --batch --quiet --import "$here/aws-cli.asc"
gpg --batch --assert-signer "$signer" --verify "$work/awscliv2.zip.sig" "$work/awscliv2.zip"

unzip -q "$work/awscliv2.zip" -d "$work"
"$work/aws/install"
gpgconf --kill all 2>/dev/null || true
rm -rf "$work"
