// Every download an image build makes is checked (the cryptography audit's
// supply-chain item): a release archive or binary fetched with curl or wget,
// in a Dockerfile or in the install scripts in images/tools, has its SHA-256
// checked before it is used (a pinned one, or one from a signed checksum
// file; a pinned SHA-512 where that is what the vendor publishes), or its signature verified against a pinned key fingerprint
// (`gpg --assert-signer`); an apt key has its fingerprint compared,
// npm installs name their versions (npm then checks the registry's integrity)
// and pip installs take hashes. What deliberately tracks upstream is listed in
// ALLOWED with the reason; an entry that no longer matches anything fails
// too, so the list stays honest.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(join(root, p), "utf8");

const DOCKERFILES = [
  ...readdirSync(root)
    .filter((f) => /^Dockerfile\.\w+$/.test(f))
    .sort(),
  ...readdirSync(join(root, "images"))
    .filter((f) => f.endsWith(".Dockerfile"))
    .sort()
    .map((f) => `images/${f}`),
];
const SCRIPTS = readdirSync(join(root, "images/tools"))
  .filter((f) => f.endsWith(".sh"))
  .sort()
  .map((f) => `images/tools/${f}`);
const SOURCES = [...DOCKERFILES, ...SCRIPTS];

// [file, a substring of the offending command, why it stays as it is].
const ALLOWED = [
  [
    "images/base.Dockerfile",
    "curl -fsS https://cursor.com/install | bash",
    "Cursor's agent CLI tracks its latest release, and Cursor publishes no versioned archive with checksums",
  ],
  [
    "images/base.Dockerfile",
    "npm install -g @openai/codex",
    "the Codex CLI tracks its latest release (the build checks the flag Optio needs)",
  ],
  ["images/base.Dockerfile", "@google/gemini-cli", "the Gemini CLI tracks its latest release"],
  ["Dockerfile.agent", "npm install -g @openai/codex", "the Codex CLI tracks its latest release"],
  [
    "Dockerfile.api",
    "npm install -g tsx",
    "registry packages follow the registry's current version so rebuilds get fixes (.hadolint.yaml)",
  ],
  [
    "images/python.Dockerfile",
    "pip3 install --no-cache-dir --break-system-packages poetry",
    "registry packages follow the registry's current version so rebuilds get fixes (.hadolint.yaml)",
  ],
  [
    "images/full.Dockerfile",
    "pip3 install --no-cache-dir --break-system-packages poetry",
    "registry packages follow the registry's current version so rebuilds get fixes (.hadolint.yaml)",
  ],
  ["images/go.Dockerfile", "@latest", "the go preset tracks current Go tools"],
  ["images/ruby.Dockerfile", "gem install", "the ruby preset tracks current gems"],
  [
    "images/ruby.Dockerfile",
    "git clone https://github.com/rbenv/",
    "rbenv and ruby-build track their default branch (ruby-build checks each Ruby's checksum)",
  ],
  ["images/rust.Dockerfile", "cargo install", "the rust preset tracks current cargo tools"],
  ["images/dart.Dockerfile", "dart pub global activate", "the dart preset tracks current tools"],
];

/**
 * The RUN instructions of a Dockerfile, continuation lines joined; a script is
 * one "run": its commands, comments left out, joined with `;`.
 */
function runs(file) {
  if (file.endsWith(".sh")) {
    return [
      read(file)
        .replace(/\\\n/g, " ")
        .split("\n")
        .filter((l) => !/^\s*#/.test(l))
        .join(" ; "),
    ];
  }
  const out = [];
  const lines = read(file).split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/^RUN\s/.test(lines[i])) continue;
    let cmd = lines[i];
    while (/\\\s*$/.test(cmd) && i + 1 < lines.length) {
      cmd = cmd.replace(/\\\s*$/, " ") + lines[++i];
    }
    out.push(cmd.slice(4).replace(/^(?:--mount=\S+\s+)+/, ""));
  }
  return out;
}

/** Whether a gpg command verifies <target> as signed by a pinned fingerprint. */
function signed(run, target) {
  const gpg = new RegExp(
    `\\bgpg [^;&|]*--assert-signer ("?)(\\S+?)\\1 [^;&|]*--verify [^;&|]*"?${target}"?(?:\\s|$)`,
  );
  const m = gpg.exec(run);
  if (!m) return false;
  let fpr = m[2];
  const v = /^\$\{?(\w+)\}?$/.exec(fpr);
  if (v) fpr = new RegExp(`(?:^|[\\s;])${v[1]}=([0-9A-F]{40})(?=[\\s;]|$)`).exec(run)?.[1] ?? "";
  return /^[0-9A-F]{40}$/.test(fpr);
}

/** Each command that fetches or installs something without a pin or check. */
function findings(file, run) {
  const found = [];
  const add = (what, command) => found.push({ file, what, command: command.trim() });
  // curl / wget (a URL or a variable among the arguments; an apt package list
  // has neither): the bytes must land in a file whose SHA-256 or SHA-512 is
  // checked (`echo "<sum>  <file>" | sha256sum -c -`, or `sha512sum`), whose signature is verified
  // against a pinned fingerprint (`gpg --assert-signer <fingerprint> ...
  // --verify ... <file>`), or, for an apt key, whose fingerprints are compared
  // (`gpg --show-keys ... <file> | ... | diff -`).
  for (const m of run.matchAll(/\b(?:curl|wget)\s[^;&|]*?(?=&&|\|\||;|\||$)/g)) {
    if (!/https?:\/\/|\$/.test(m[0])) continue;
    const out = /\s(?:-o|-O|--output)\s+("?)(\S+?)\1(?:\s|$)/.exec(m[0]);
    if (!out) {
      add(
        "downloads to stdout (piped, not checked)",
        m[0] + run.slice(m.index + m[0].length, m.index + m[0].length + 20),
      );
      continue;
    }
    if (out[2] === "/dev/null") continue;
    const target = out[2].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sum = new RegExp(`echo "\\$\\w+  ${target}" \\| sha(?:256|512)sum -c -`);
    const key = new RegExp(`gpg --show-keys --with-colons ${target}\\b[\\s\\S]*?\\| diff - `);
    if (!sum.test(run) && !key.test(run) && !signed(run, target)) {
      add("download without a checksum", m[0]);
    }
  }
  // npm install of named packages: each one with a version.
  for (const m of run.matchAll(/\bnpm (?:install|i)\s([^;&|)]*)/g)) {
    for (const arg of m[1].trim().split(/\s+/)) {
      if (!arg || arg.startsWith("-") || arg.startsWith("/")) continue;
      const pkg = arg.replace(/^"|"$/g, "");
      if (!/^(?:@[^/@]+\/)?[^@]+@\S+$/.test(pkg)) add(`npm package ${pkg} without a version`, m[0]);
    }
  }
  // pip: only from a requirements file with hashes.
  for (const m of run.matchAll(/\bpip3? install\s[^;&|]*/g)) {
    if (!/--require-hashes/.test(m[0])) add("pip install without --require-hashes", m[0]);
  }
  for (const m of run.matchAll(/\bgo install\s+\S+@latest/g)) add("go install @latest", m[0]);
  for (const m of run.matchAll(/\bgem install\s[^;&|]*/g)) {
    if (!/(?:-v|--version)\s/.test(m[0])) add("gem install without a version", m[0]);
  }
  for (const m of run.matchAll(/\bcargo install\s[^;&|]*/g)) {
    if (!/--version\s/.test(m[0])) add("cargo install without a version", m[0]);
  }
  for (const m of run.matchAll(/\bgit clone\s+(?!--branch)[^;&|]*/g))
    add("git clone of a branch head", m[0]);
  for (const m of run.matchAll(/\bdart pub global activate\s+\S+(?=\s|$)(?!\s+\d)/g)) {
    add("dart pub global activate without a version", m[0]);
  }
  return found;
}

const allowedBy = (f) =>
  ALLOWED.find(([file, part]) => file === f.file && f.command.includes(part));

describe("image build downloads", () => {
  const all = SOURCES.flatMap((file) => runs(file).flatMap((run) => findings(file, run)));

  it("pins and checks every download, except the listed exceptions", () => {
    const unexplained = all.filter((f) => !allowedBy(f));
    assert.deepEqual(
      unexplained.map((f) => `${f.file}: ${f.what}: ${f.command}`),
      [],
      "pin the version and check a SHA-256 (or add it to ALLOWED with the reason)",
    );
  });

  it("lists no exception that no longer matches a command", () => {
    const stale = ALLOWED.filter(
      ([file, part]) => !all.some((f) => f.file === file && f.command.includes(part)),
    );
    assert.deepEqual(stale, []);
  });

  it("pins one SHA-256 (or SHA-512) per platform the images are released for", () => {
    // (A checksum taken from a signed checksum file is not pinned here.)
    for (const file of SOURCES) {
      for (const run of runs(file).filter(
        (r) => /sha(?:256|512)sum -c/.test(r) && !/--assert-signer/.test(r),
      )) {
        const sums = [
          ...run.matchAll(/\b(amd64|arm64|x86_64|aarch64)\)[^;]*?sha(256|512)=([0-9a-f]+)/g),
        ];
        assert.ok(
          sums.length >= 2,
          `${file}: one checksum per architecture in: ${run.slice(0, 120)}`,
        );
        for (const [, , bits, sum] of sums) {
          assert.equal(sum.length, Number(bits) / 4, `${file}: ${sum}`);
        }
      }
    }
  });

  it("catches what it is for", () => {
    const f = (run) => findings("x", run).map((x) => x.what);
    assert.deepEqual(f("curl -fsSL https://bun.sh/install | bash"), [
      "downloads to stdout (piped, not checked)",
    ]);
    assert.deepEqual(f('curl -fsSL "https://e.com/a.zip" -o /tmp/a.zip && unzip /tmp/a.zip'), [
      "download without a checksum",
    ]);
    assert.deepEqual(
      f(
        'curl -fsSL "https://e.com/a.zip" -o /tmp/a.zip && echo "$s  /tmp/a.zip" | sha256sum -c - && unzip /tmp/a.zip',
      ),
      [],
    );
    assert.deepEqual(
      f('curl -fsSL "https://e.com/a.zip" -o /tmp/a.zip && echo "$s  /tmp/b.zip" | sha256sum -c -'),
      ["download without a checksum"],
    );
    assert.deepEqual(
      f('curl -fsSL "https://e.com/a.tgz" -o /tmp/a.tgz && echo "$s  /tmp/a.tgz" | sha512sum -c -'),
      [],
    );
    const fpr = "F3DCC08A8572C0749B3E18888EAB4D40A7B22B59";
    assert.deepEqual(
      f(
        `curl -fsSL "$u" -o "$w/a.zip" ; gpg --batch --assert-signer ${fpr} --verify "$w/a.zip.sig" "$w/a.zip"`,
      ),
      [],
    );
    assert.deepEqual(
      f(
        `k=${fpr} ; curl -fsSL "$u.asc" -o "$w/s.asc" ; gpg --assert-signer "$k" --verify "$w/s.asc"`,
      ),
      [],
    );
    assert.deepEqual(f('curl -fsSL "$u" -o "$w/a.zip" ; gpg --verify "$w/a.zip.sig" "$w/a.zip"'), [
      "download without a checksum",
    ]);
    assert.deepEqual(
      f(
        'curl -fsSL "$u" -o "$w/a.zip" ; gpg --assert-signer "$k" --verify "$w/a.zip.sig" "$w/a.zip"',
      ),
      ["download without a checksum"],
    );
    assert.deepEqual(f('curl -fsSL "$u" | sh'), ["downloads to stdout (piped, not checked)"]);
    assert.deepEqual(f("apt-get install -y git curl wget jq unzip"), []);
    assert.deepEqual(f("npm install -g tsx && npm uninstall -g npm"), [
      "npm package tsx without a version",
    ]);
    assert.deepEqual(f('npm install -g tsx@4.23.15 "@a/b@${V}"'), []);
    assert.deepEqual(f("pip3 install --no-cache-dir poetry"), [
      "pip install without --require-hashes",
    ]);
  });

  it("keeps every RUN instruction and install script syntactically valid", () => {
    for (const file of SCRIPTS) {
      const r = spawnSync("sh", ["-n", join(root, file)], { encoding: "utf8" });
      assert.equal(r.status, 0, `${file}: ${r.stderr}`);
    }
    for (const file of DOCKERFILES) {
      for (const run of runs(file)) {
        const r = spawnSync("sh", ["-n", "-c", run], { encoding: "utf8" });
        assert.equal(r.status, 0, `${file}: ${r.stderr}`);
      }
    }
  });
});
