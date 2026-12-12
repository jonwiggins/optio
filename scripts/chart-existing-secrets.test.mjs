import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// postgresql.auth.existingSecret / redis.auth.existingSecret: the built-in
// databases' passwords from a Secret the chart does not render, so values and
// `helm template` output hold no password (GitOps).

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../apps/cli/package.json", import.meta.url));
const { parse } = require("yaml");

const helmAvailable = spawnSync("helm", ["version", "--short"]).status === 0;
describe("deployment environment and built-in database passwords", { skip: !helmAvailable }, () => {
  const render = (...extra) => {
    const result = spawnSync(
      "helm",
      [
        "template",
        "optio",
        join(root, "helm/optio"),
        "--kube-version",
        "1.33.0",
        "--set",
        "publicUrl=https://optio.example.com",
        "--set",
        `encryption.key=${"a".repeat(64)}`,
        "--set",
        "backup.enabled=true",
        ...extra,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout
      .split(/^---\s*$/m)
      .map((text) => parse(text))
      .filter(Boolean);
  };
  const find = (docs, kind, name) => docs.find((o) => o.kind === kind && o.metadata.name === name);
  const env = (container, name) => container.env.find((e) => e.name === name);
  const podSpec = (o) =>
    o.kind === "CronJob" ? o.spec.jobTemplate.spec.template.spec : o.spec.template.spec;
  const container = (o, name) => podSpec(o).containers.find((c) => c.name === name);

  const existing = [
    "--set",
    "postgresql.auth.existingSecret=db-creds",
    "--set",
    "postgresql.auth.existingSecretKey=password",
    "--set",
    "redis.auth.existingSecret=redis-creds",
  ];

  it("passes the signed webhook policy to both API and web only when enabled", () => {
    for (const enabled of [false, true]) {
      const docs = render(...existing, ...(enabled ? ["--set", "webhook.requireSigned=true"] : []));
      const deployment = find(docs, "Deployment", "optio-api");
      for (const name of ["api", "web"]) {
        assert.equal(
          env(container(deployment, name), "OPTIO_REQUIRE_SIGNED_WEBHOOKS")?.value,
          enabled ? "true" : undefined,
        );
      }
    }
  });

  it("rejects a string in place of a webhook policy boolean", () => {
    assert.throws(
      () => render(...existing, "--set-string", "webhook.requireSigned=false"),
      /webhook.requireSigned must be true or false/,
    );
  });

  it("renders the chart's own Secrets and a URL with the password by default", () => {
    const docs = render("--set", "postgresql.auth.password=render-only");
    assert.ok(find(docs, "Secret", "optio-postgres-credentials"));
    assert.ok(find(docs, "Secret", "optio-redis-auth"));
    const url = find(docs, "Secret", "optio-config").stringData.DATABASE_URL;
    assert.match(url, /^postgres:\/\/optio:render-only@optio-postgres:5432\/optio/);
    assert.equal(
      env(container(find(docs, "Deployment", "optio-api"), "api"), "PGPASSWORD"),
      undefined,
    );
  });

  it("needs no password in values and renders no password Secret", () => {
    const docs = render(...existing);
    assert.equal(find(docs, "Secret", "optio-postgres-credentials"), undefined);
    assert.equal(find(docs, "Secret", "optio-redis-auth"), undefined);
    const url = find(docs, "Secret", "optio-config").stringData.DATABASE_URL;
    assert.match(url, /^postgres:\/\/optio@optio-postgres:5432\/optio/);
  });

  it("points every consumer at the existing Secrets", () => {
    const docs = render(...existing);
    const db = { secretKeyRef: { name: "db-creds", key: "password" } };
    const redis = { secretKeyRef: { name: "redis-creds", key: "REDIS_PASSWORD" } };
    const api = container(find(docs, "Deployment", "optio-api"), "api");
    assert.deepEqual(env(api, "PGPASSWORD").valueFrom, db);
    assert.deepEqual(env(api, "REDIS_PASSWORD").valueFrom, redis);
    const postgres = podSpec(find(docs, "Deployment", "optio-postgres")).containers[0];
    assert.deepEqual(env(postgres, "POSTGRES_PASSWORD").valueFrom, db);
    const redisServer = podSpec(find(docs, "Deployment", "optio-redis")).containers[0];
    assert.deepEqual(env(redisServer, "REDIS_PASSWORD").valueFrom, redis);
    const backup = podSpec(
      docs.find((o) => o.kind === "CronJob" && o.metadata.name.includes("backup")),
    );
    const dbRole = [...(backup.initContainers ?? []), ...backup.containers].find((c) =>
      c.env?.some((e) => e.name === "DATABASE_URL"),
    );
    assert.deepEqual(env(dbRole, "PGPASSWORD").valueFrom, db);
  });

  it("leaves PGPASSWORD out when DATABASE_URL comes from existingSecrets", () => {
    const docs = render(
      ...existing,
      "--set",
      "existingSecrets.DATABASE_URL.name=app",
      "--set",
      "existingSecrets.DATABASE_URL.key=url",
    );
    assert.equal(
      env(container(find(docs, "Deployment", "optio-api"), "api"), "PGPASSWORD"),
      undefined,
    );
  });
});
