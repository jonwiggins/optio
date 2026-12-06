// The install scripts in images/tools that follow a vendor's latest release
// (aws-cli.sh, bun.sh) refuse a rollback: a host that serves an older,
// genuinely signed release under the newest name, a version lookup that
// answers something older than the floor, or a download failure that is not
// "not published yet". The network, gpg and the archives are replaced by
// stubs on PATH; the scripts' own logic runs unchanged.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const stubs = mkdtempSync(join(tmpdir(), "optio-image-tools-"));
after(() => rmSync(stubs, { recursive: true, force: true }));

const STUBS = {
  dpkg: `echo amd64`,
  gpgconf: `exit 0`,
  sha256sum: `cat >/dev/null`,
  install: `echo "install $*" >> "$FAKE_LOG"`,
  git: `for t in $FAKE_TAGS; do printf 'x\\trefs/tags/%s\\n' "$t"; done`,
  gpg: `out=""
while [ $# -gt 0 ]; do [ "$1" = --output ] && out="$2"; shift; done
[ -n "$out" ] && printf 'feed  bun-linux-x64.zip\\n' > "$out"
exit 0`,
  curl: `out=""; w=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift ;; -w) w="$2"; shift ;; -*) ;; *) url="$1" ;; esac
  shift
done
echo "curl $url" >> "$FAKE_LOG"
case "$w" in
  '%{url_effective}') printf 'https://github.com/oven-sh/bun/releases/tag/%s' "$FAKE_BUN_TAG"; exit 0 ;;
  '%{http_code}')
    v="$(printf '%s' "$url" | sed -E 's/.*-([0-9]+\\.[0-9]+\\.[0-9]+)\\.zip$/\\1/')"
    code=200
    for kv in $FAKE_STATUS; do [ "\${kv%%=*}" = "$v" ] && code="\${kv#*=}"; done
    [ "$code" = down ] && exit 7
    : > "$out"; printf '%s' "$code"; exit 0 ;;
esac
[ -n "$out" ] && : > "$out"
exit 0`,
  unzip: `dir=""; bun=0
for a in "$@"; do case "$a" in bun-linux-*) bun=1 ;; esac; done
while [ $# -gt 0 ]; do [ "$1" = -d ] && dir="$2"; shift; done
if [ "$bun" = 1 ]; then
  printf '#!/bin/sh\\necho %s\\n' "$FAKE_REPORTED" > "$dir/bun"; chmod +x "$dir/bun"
else
  mkdir -p "$dir/aws/dist"
  printf '#!/bin/sh\\necho "aws-cli/%s Python/3.14.10 Linux"\\n' "$FAKE_REPORTED" > "$dir/aws/dist/aws"
  printf '#!/bin/sh\\necho installed >> "%s"\\n' "$FAKE_LOG" > "$dir/aws/install"
  chmod +x "$dir/aws/dist/aws" "$dir/aws/install"
fi`,
};
for (const [name, body] of Object.entries(STUBS)) {
  writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(stubs, name), 0o755);
}

let n = 0;
function run(script, env) {
  const log = join(stubs, `log-${n++}`);
  writeFileSync(log, "");
  const r = spawnSync("sh", [join(root, "images/tools", script)], {
    env: { PATH: `${stubs}:/usr/bin:/bin`, FAKE_LOG: log, ...env },
    encoding: "utf8",
  });
  return { status: r.status, stderr: r.stderr, log: readFileSync(log, "utf8") };
}

describe("images/tools/aws-cli.sh", () => {
  const tags = "2.15.0 2.43.3 2.43.4 2.43.10";
  it("installs the newest release that reports its own version", () => {
    const r = run("aws-cli.sh", { FAKE_TAGS: tags, FAKE_REPORTED: "2.43.10" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.log, /awscli-exe-linux-x86_64-2\.43\.10\.zip\n/);
    assert.match(r.log, /awscli-exe-linux-x86_64-2\.43\.10\.zip\.sig\n/);
    assert.match(r.log, /^installed$/m);
  });
  it("refuses an older signed archive served under the newest name", () => {
    const r = run("aws-cli.sh", { FAKE_TAGS: tags, FAKE_REPORTED: "2.15.0" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /asked for 2\.43\.10, the archive is 'aws-cli\/2\.15\.0/);
    assert.doesNotMatch(r.log, /installed/);
  });
  it("steps back a release only when the newest is not published yet (404)", () => {
    const ok = run("aws-cli.sh", {
      FAKE_TAGS: tags,
      FAKE_STATUS: "2.43.10=404",
      FAKE_REPORTED: "2.43.4",
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.log, /2\.43\.4\.zip\.sig\n/);
    for (const status of ["2.43.10=403", "2.43.10=500", "2.43.10=down"]) {
      const r = run("aws-cli.sh", {
        FAKE_TAGS: tags,
        FAKE_STATUS: status,
        FAKE_REPORTED: "2.43.4",
      });
      assert.notEqual(r.status, 0, status);
      assert.doesNotMatch(r.log, /2\.43\.4\.zip/, status);
      assert.doesNotMatch(r.log, /installed/, status);
    }
  });
  it("never goes below the floor, comparing versions as numbers", () => {
    const low = run("aws-cli.sh", { FAKE_TAGS: "2.15.0 2.9.0", FAKE_REPORTED: "2.15.0" });
    assert.notEqual(low.status, 0);
    assert.match(low.stderr, /below the floor/);
    assert.doesNotMatch(low.log, /installed/);
    // 2.43.3 is published but 2.43.4 is not, and the one before is below the floor.
    const back = run("aws-cli.sh", {
      FAKE_TAGS: "2.40.0 2.43.3 2.43.4",
      FAKE_STATUS: "2.43.4=404 2.43.3=404",
      FAKE_REPORTED: "2.40.0",
    });
    assert.notEqual(back.status, 0);
    assert.doesNotMatch(back.log, /installed/);
  });
});

describe("images/tools/bun.sh", () => {
  it("installs the latest release when it reports that version", () => {
    for (const v of ["1.4.5", "1.10.0", "2.0.0"]) {
      const r = run("bun.sh", { FAKE_BUN_TAG: `bun-v${v}`, FAKE_REPORTED: v });
      assert.equal(r.status, 0, `${v}: ${r.stderr}`);
      const lines = r.log.split("\n");
      const zip = `curl https://github.com/oven-sh/bun/releases/download/bun-v${v}/bun-linux-x64.zip`;
      assert.ok(lines.includes(zip), `${v}: ${r.log}`);
      assert.match(r.log, /^install -m 0755 .*\/bun \/usr\/local\/bin\/bun$/m);
    }
  });
  it("refuses an older signed release served under the newest tag", () => {
    const r = run("bun.sh", { FAKE_BUN_TAG: "bun-v1.4.6", FAKE_REPORTED: "1.1.0" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /asked for 1\.4\.6, the archive is '1\.1\.0'/);
    assert.doesNotMatch(r.log, /^install /m);
  });
  it("never goes below the floor, comparing versions as numbers", () => {
    for (const v of ["1.1.0", "1.4.4", "0.9.99"]) {
      const r = run("bun.sh", { FAKE_BUN_TAG: `bun-v${v}`, FAKE_REPORTED: v });
      assert.notEqual(r.status, 0, v);
      assert.match(r.stderr, /below the floor/, v);
      assert.doesNotMatch(r.log, /bun-linux-x64\.zip/, v);
    }
  });
});
