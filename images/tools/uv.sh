#!/bin/sh
# uv and uvx, pinned (images/python.Dockerfile, images/full.Dockerfile).
#
# Astral publishes no signature for uv's archives, only a .sha256 beside each
# one on the release page (https://github.com/astral-sh/uv/releases), so the
# version stays pinned with those checksums. To bump: take the newest release
# at least a week old and copy the version and the two
# uv-<target>.tar.gz.sha256 values here. The archive is the one
# https://astral.sh/uv/install.sh picks on glibc.
set -eu

version=0.13.10

case "$(dpkg --print-architecture)" in
  amd64) target=x86_64-unknown-linux-gnu sha256=bf65ac1a0af10f92c522d91ac096c7c0a39657647b155577e7836c2cbbb4526c ;;
  arm64) target=aarch64-unknown-linux-gnu sha256=14590f644805a6234ffe071154340669e38137f38e60aa9629690119704107d2 ;;
  *) echo "uv: unsupported architecture" >&2; exit 1 ;;
esac

curl -fsSL "https://github.com/astral-sh/uv/releases/download/${version}/uv-${target}.tar.gz" -o /tmp/uv.tar.gz
echo "$sha256  /tmp/uv.tar.gz" | sha256sum -c -
tar -xzf /tmp/uv.tar.gz -C /usr/local/bin --strip-components=1 "uv-${target}/uv" "uv-${target}/uvx"
rm /tmp/uv.tar.gz
