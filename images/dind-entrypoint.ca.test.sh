#!/bin/bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENTRYPOINT_SRC="$DIR/images/dind-entrypoint.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
SNIPPET="$(sed -E -n '/^if \[ -d \/etc\/optio-ca \]/,/^fi$/p' "$ENTRYPOINT_SRC")"
test -n "$SNIPPET" || { echo "FAIL: snippet not found in entrypoint"; exit 1; }
test "$(printf '%s' "$SNIPPET" | grep -c update-ca-certificates)" -ge 1 || { echo "FAIL: snippet lacks update-ca-certificates"; exit 1; }
mkdir -p "$TMP/etc/optio-ca" "$TMP/usr/local/share/ca-certificates" "$TMP/stub"
printf -- '-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----\n' > "$TMP/etc/optio-ca/ca.crt"
printf '#!/bin/sh\necho stub-update-ca-certificates-ran\n' > "$TMP/stub/update-ca-certificates"
chmod +x "$TMP/stub/update-ca-certificates"
export SNIPPET TMP
PATH="$TMP/stub:$PATH" bash -e -c "$SNIPPET"
test -f "$TMP/usr/local/share/ca-certificates/ca.crt" && grep -q TESTCA "$TMP/usr/local/share/ca-certificates/ca.crt"
echo "WITH-CERT: PASS"
rm -rf "$TMP/etc/optio-ca" "$TMP/usr/local/share/ca-certificates/ca.crt"
PATH="$TMP/stub:$PATH" bash -e -c "$SNIPPET"
test ! -f "$TMP/usr/local/share/ca-certificates/ca.crt"
echo "NO-CERT-NOOP: PASS"
echo ENTRYPOINT-CA-TEST: PASS
