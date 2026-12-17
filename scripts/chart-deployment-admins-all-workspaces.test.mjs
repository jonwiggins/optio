import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// auth.deploymentAdminsAllWorkspaces: set, the deployment's config pins the
// switch (OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES wins over Settings → Access);
// unset, Settings → Access decides. So the chart must render the variable only
// when the value is explicitly set: a default "false" would pin it off for
// everyone.

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../apps/cli/package.json", import.meta.url));
const { parse } = require("yaml");
const ENV = "OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES";

const helmAvailable = spawnSync("helm", ["version", "--short"]).status === 0;
describe("deployment settings pinned by the chart", { skip: !helmAvailable }, () => {
  const render = (...extra) =>
    spawnSync(
      "helm",
      [
        "template",
        "optio",
        join(root, "helm/optio"),
        "--set",
        "publicUrl=https://optio.example.com",
        "--set",
        `encryption.key=${"a".repeat(64)}`,
        "--set",
        "postgresql.auth.password=render-only",
        ...extra,
      ],
      { encoding: "utf8" },
    );
  const config = (...extra) => {
    const result = render(...extra);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout
      .split(/^---\s*$/m)
      .map((text) => parse(text))
      .filter(Boolean)
      .find((o) => o.kind === "Secret" && o.metadata.name === "optio-config").stringData;
  };

  it("leaves the variable out by default, so Settings → Access decides", () => {
    assert.equal(Object.hasOwn(config(), ENV), false);
  });

  it("renders an explicit true or false, which pins the switch", () => {
    assert.equal(config("--set", "auth.deploymentAdminsAllWorkspaces=true")[ENV], "true");
    assert.equal(config("--set", "auth.deploymentAdminsAllWorkspaces=false")[ENV], "false");
  });

  it("leaves run retention to the app unless explicitly set, including zero", () => {
    const retention = "OPTIO_RUN_LOG_RETENTION_DAYS";
    assert.equal(Object.hasOwn(config(), retention), false);
    assert.equal(config("--set", "retention.runLogsDays=0")[retention], "0");
    assert.equal(config("--set", "retention.runLogsDays=30")[retention], "30");
  });

  it("refuses anything but true, false or null", () => {
    const result = render("--set-string", "auth.deploymentAdminsAllWorkspaces=yes");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must be true, false or null/);
  });
});
