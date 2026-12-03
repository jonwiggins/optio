#!/bin/sh
set -eu
DIR="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp -a "$DIR/." "$TMP/chart/"   # helm-unittest wants to mkdir tests/__snapshot__ in the chart
docker run --rm -v "$TMP/chart:/chart" --entrypoint sh helmunittest/helm-unittest -c "cd /chart && helm unittest ."
