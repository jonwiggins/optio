import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(join(root, p), "utf8");
// Execute the Dockerfiles' actual shell branches with download/install commands
// replaced by functions. Nothing downloads or writes outside the fixture.
const runs = (file) =>
  read(file)
    .replace(/\\\n/g, " ")
    .split("\n")
    .filter((s) => s.startsWith("RUN "))
    .map((s) => s.slice(4));
function installs(file, overrides = {}) {
  const defaults = Object.fromEntries(
    [...read(file).matchAll(/^ARG (\w+)=(.*)$/gm)].map((m) => [m[1], m[2]]),
  );
  const commands = runs(file).filter(
    (s) => s.startsWith("case ") || s.includes('"$PREINSTALL_MCP_SERVERS"'),
  );
  const stub = `npm() { printf 'npm %s\\n' "$*"; }
curl() { printf 'curl %s\\n' "$*" >&2; printf ':\\n'; }
pi() { :; }
node() { printf 'node %s\\n' "$*"; }
codex() { printf '%s\\n' --dangerously-bypass-approvals-and-sandbox; }
dpkg() { printf 'amd64\\n'; }
sha256sum() { cat >/dev/null; [ "$REJECT_CHECKSUM" != 1 ]; }
tar() { printf 'extract %s\\n' "$*"; }
chmod() { :; }
mv() { :; }; rm() { :; }; mkdir() { :; }; cp() { :; }; ln() { :; }
`;
  const r = spawnSync("sh", ["-ec", stub + commands.join("\n")], {
    env: { ...process.env, ...defaults, ...overrides },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout + r.stderr;
}

describe("selfhost images", () => {
  it("defaults to every upstream runtime and the audited Claude pin", () => {
    const out = installs("images/base.Dockerfile");
    for (const pkg of [
      "@anthropic-ai/claude-code@2.1.310",
      "@openai/codex@0.180.0",
      "/opt/optio/pi",
      "@github/copilot@1.0.103",
      "@google/gemini-cli@0.74.1",
      "openclaw",
      "https://downloads.cursor.com/lab/2026.12.23-045d656/linux/x64/agent-cli-package.tar.gz",
      "https://github.com/anomalyco/opencode/releases/download/v1.14.20/opencode-linux-x64.tar.gz",
    ])
      assert.ok(out.includes(pkg), pkg);
    assert.ok(!out.includes("@modelcontextprotocol/"));
    const pi = JSON.parse(read("images/pi/package.json"));
    assert.equal(pi.dependencies["@earendil-works/pi-coding-agent"], "1.10.0");
    assert.equal(pi.overrides.undici, "8.12.3");
    assert.match(read("images/base.Dockerfile"), /git curl wget jq unzip tmux tini/);
    assert.match(read("images/base.Dockerfile"), /sh \/tmp\/optio-tools\/aws-cli\.sh/);
    assert.ok(
      read("images/tools/aws-cli.sh")
        .split("\n")
        .map((line) => line.trim())
        .includes('url="https://awscli.amazonaws.com/awscli-exe-linux-${arch}-${version}.zip"'),
    );
  });
  it("never extracts Cursor when the archive checksum fails", () => {
    const cursor = { AGENT_CLIS: "cursor" };
    assert.match(installs("images/base.Dockerfile", cursor), /extract .*cursor\.tar\.gz/);
    const rejected = installs("images/base.Dockerfile", { ...cursor, REJECT_CHECKSUM: "1" });
    assert.match(rejected, /WARN: cursor-agent install failed/);
    assert.doesNotMatch(rejected, /extract /);
  });
  it("selects only requested runtimes, preserves an alternate Claude pin and npm OpenCode", () => {
    const out = installs("images/base.Dockerfile", {
      AGENT_CLIS: "claude-code,opencode",
      CLAUDE_CODE_VERSION: "2.1.308",
      OPENCODE_INSTALL_METHOD: "npm",
    });
    assert.match(out, /@anthropic-ai\/claude-code@2\.1\.308/);
    assert.match(out, /opencode-ai@1\.14\.20/);
    for (const absent of [
      "@openai/codex",
      "/opt/optio/pi",
      "@github/copilot",
      "@google/gemini-cli",
      "downloads.cursor.com",
      "anomalyco/opencode",
    ])
      assert.ok(!out.includes(absent), absent);
  });
  it("installs the pinned MCP binaries only on request", () => {
    assert.match(
      installs("images/base.Dockerfile", { PREINSTALL_MCP_SERVERS: "1" }),
      /@modelcontextprotocol\/server-filesystem@2\.0\.1/,
    );
    assert.doesNotMatch(
      installs("images/base.Dockerfile", { PREINSTALL_MCP_SERVERS: "1" }),
      /server-postgres/,
    );
    assert.match(
      read("images/base.Dockerfile"),
      /ENV OPTIO_MCP_PREINSTALLED=\$\{PREINSTALL_MCP_SERVERS\}/,
    );
  });
  for (const file of ["Dockerfile.agent"]) {
    it(`${file} includes Codex by default and supports selecting Claude alone`, () => {
      assert.match(installs(file), /@openai\/codex@0\.180\.0/);
      assert.match(installs(file), /@anthropic-ai\/claude-code@2\.1\.310/);
      assert.match(
        installs(file, { AGENT_CLIS: "claude-code", CLAUDE_CODE_VERSION: "2.1.308" }),
        /@anthropic-ai\/claude-code@2\.1\.308/,
      );
      assert.doesNotMatch(installs(file, { AGENT_CLIS: "claude-code" }), /@openai\/codex/);
    });
  }
  it("runs the API with the launcher from the frozen production install", () => {
    const api = read("Dockerfile.api");
    assert.ok(JSON.parse(read("apps/api/package.json")).dependencies.tsx);
    assert.match(api, /ENV PATH="\/app\/apps\/api\/node_modules\/\.bin:/);
    assert.doesNotMatch(api, /npm install -g tsx/);
  });
  it("keeps agent harnesses out of the API even when selection arguments are supplied", () => {
    assert.equal(installs("Dockerfile.api", { AGENT_CLIS: "all" }), "");
    assert.doesNotMatch(
      read("Dockerfile.api"),
      /@anthropic-ai\/claude-code|@openai\/codex|COPY --from=bridge/,
    );
    assert.match(read("Dockerfile.api"), /--prod --filter @optio\/api/);
  });
  it("keeps all Docker RUN instructions syntactically valid", () => {
    for (const file of [
      "Dockerfile.api",
      "Dockerfile.agent",
      "Dockerfile.web",
      "images/base.Dockerfile",
      "images/dind.Dockerfile",
    ]) {
      assert.doesNotMatch(read(file), /OPTIO_PROFILE/);
      for (const command of runs(file)) {
        const shell = command.replace(/^(?:--mount=\S+\s+)+/, "");
        const r = spawnSync("sh", ["-n", "-c", shell], { encoding: "utf8" });
        assert.equal(r.status, 0, `${file}: ${r.stderr}`);
      }
    }
  });
});
