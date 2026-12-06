import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { X509Certificate, createPrivateKey } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../apps/cli/package.json", import.meta.url));
const { parse } = require("yaml");
const read = (file) => readFileSync(join(root, file), "utf8");
const temps = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "optio-packaging-"));
  temps.push(dir);
  return dir;
};
afterEach(() => temps.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const chart = parse(read("helm/optio/values.yaml"));
const pkg = parse(read("deploy/zarf/zarf.yaml"));
const variables = Object.fromEntries(pkg.variables.map((value) => [value.name, value]));
function packageValues(overrides = {}) {
  return read("deploy/zarf/values/optio.yaml").replace(/###ZARF_VAR_(\w+)###/g, (_, name) => {
    assert.ok(variables[name], `undeclared variable ${name}`);
    return (
      {
        ENCRYPTION_KEY: "a".repeat(64),
        POSTGRES_PASSWORD: "render-only",
        PUBLIC_URL: "https://optio.example.com",
        ...overrides,
      }[name] ??
      variables[name].default ??
      ""
    );
  });
}
function supported(path) {
  let current = chart;
  for (const key of path) {
    if (current === null || typeof current !== "object" || !(key in current)) return false;
    current = current[key];
  }
  return true;
}
function checkValues(value, path = []) {
  assert.ok(supported(path), `unsupported value ${path.join(".")}`);
  if (value && !Array.isArray(value) && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) checkValues(child, [...path, key]);
  }
}

describe("deployment package metadata", () => {
  it("keeps package overrides and form fields within supported chart values", () => {
    checkValues(parse(packageValues()));
    checkValues(parse(read("deploy/zarf/example-values.yaml")).chart);
    for (const question of parse(read("helm/optio/questions.yaml")).questions) {
      if (question.variable === "rancherForm.signIn") {
        assert.deepEqual(question.options, ["github", "gitlab", "google", "oidc", "wizard"]);
        continue;
      }
      if (question.variable.startsWith("ingress.tls.0.")) continue;
      assert.ok(supported(question.variable.split(".")), question.variable);
    }
  });
  it("bundles the chart's current proxy and digest-pinned data images", () => {
    const images = pkg.components.find((c) => c.name === "optio").images;
    for (const config of [
      chart.agent.envoyProxy.image,
      chart.postgresql.image,
      chart.postgresql.image18,
      chart.redis.image,
    ]) {
      assert.ok(
        images.includes(
          `docker.io/${config.repository.includes("/") ? "" : "library/"}${config.repository}:${config.tag}`,
        ),
      );
    }
    const values = parse(packageValues());
    assert.equal(values.agent.envoyProxy, undefined);
    assert.equal(values.postgresql.image, undefined);
    assert.equal(values.postgresql.image18, undefined);
    assert.equal(values.redis, undefined);
  });
  it("pins one Redis build, on an Alpine whose OpenSSL has ML-KEM, everywhere it is named", () => {
    // Redis has no setting for TLS groups: the image's OpenSSL decides whether the
    // API's hybrid key share (X25519MLKEM768) is accepted. Alpine 3.22 is the first
    // with OpenSSL 3.5, so the tag must name its base and every copy must be this build.
    const { repository, tag } = chart.redis.image;
    const shape = /^(\d+\.\d+\.\d+)-alpine(\d+\.\d+)@(sha256:[0-9a-f]{64})$/;
    assert.match(tag, shape);
    const [, version, alpine, digest] = shape.exec(tag);
    const [major, minor] = alpine.split(".").map(Number);
    assert.ok(major > 3 || (major === 3 && minor >= 22), `alpine${alpine} has no ML-KEM`);
    const pinned = `docker.io/library/${repository}:${tag}`;
    // The offline kit: the chart's default under its own tag, and the CI services' redis:7-alpine.
    const kit = [
      ...read("scripts/offline/make-kit.sh").matchAll(/^ {2}"base\/redis:(\S+) (\S+)"$/gm),
    ];
    assert.deepEqual(
      kit.map(([, path, source]) => [path, source]),
      [
        [`${version}-alpine${alpine}`, pinned],
        ["7-alpine", `docker.io/library/redis:7-alpine@${digest}`],
      ],
    );
    // The names an operator copies for a mirror are the kit's.
    assert.ok(read("docs/air-gapped.md").includes(`base/redis, tag: "${version}-alpine${alpine}"`));
    const question = parse(read("helm/optio/questions.yaml")).questions.find(
      (q) => q.variable === "redis.image.tag",
    );
    assert.ok(question.description.includes(`${version}-alpine${alpine}.`), question.description);
    // The integration and e2e tiers (standalone and the three-master cluster) run on it too.
    assert.match(
      read("scripts/test-infra.sh"),
      new RegExp(
        `^REDIS_IMAGE="\\$\\{OPTIO_TEST_REDIS_IMAGE:-redis:${tag.replaceAll(".", "\\.")}\\}"$`,
        "m",
      ),
    );
  });
  it("declares substitutions and keeps Optio tags at the package version", () => {
    const text =
      read("deploy/zarf/values/optio.yaml") +
      read("deploy/zarf/manifests/metrics-server-v0.9.0.yaml");
    for (const [, name] of text.matchAll(/###ZARF_VAR_(\w+)###/g)) assert.ok(variables[name], name);
    for (const name of ["ENCRYPTION_KEY", "POSTGRES_PASSWORD", "OIDC_CLIENT_SECRET"]) {
      assert.equal(variables[name].sensitive, true);
    }
    for (const component of pkg.components) {
      for (const image of component.images ?? []) {
        if (image.startsWith("optio.local/"))
          assert.ok(image.endsWith(`:${pkg.metadata.version}`), image);
      }
    }
    const values = parse(packageValues());
    for (const name of ["api", "web", "agent"])
      assert.equal(values[name].image.tag, pkg.metadata.version);
    assert.equal(values.createNamespace, false);
    for (const file of ["docs/examples/ci/github-actions.yml", "docs/examples/ci/gitlab-ci.yml"])
      parse(read(file));
  });
});

const helmAvailable = spawnSync("helm", ["version", "--short"]).status === 0;
describe("deployment chart rendering", { skip: !helmAvailable }, () => {
  const args = [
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
    "postgresql.auth.password=render-only",
    "--set",
    "postgresql.tls.enabled=false",
    "--set",
    "redis.tls.enabled=false",
    "--set",
    "redis.auth.password=render-only",
  ];
  const render = (...extra) => {
    const result = spawnSync("helm", [...args, ...extra], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout
      .split(/^---\s*$/m)
      .map((text) => parse(text))
      .filter(Boolean);
  };
  const renderFails = (...extra) => {
    const result = spawnSync("helm", [...args, ...extra], { encoding: "utf8" });
    assert.notEqual(result.status, 0, "expected the render to fail");
    return result.stderr;
  };
  const agentPolicy = (objects) =>
    objects.find((o) => o.kind === "NetworkPolicy" && o.metadata.name === "optio-repo-pod-policy");
  const packageRender = (overrides) => {
    const file = join(temp(), "values.yaml");
    writeFileSync(file, packageValues(overrides));
    return render("--values", file);
  };
  // DNS and the Optio API stay allowed whatever the internal lists hold.
  const assertDnsAndApi = (policy) => {
    assert.deepEqual(policy.spec.podSelector, { matchLabels: { "managed-by": "optio" } });
    const dns = policy.spec.egress.find((rule) =>
      rule.to?.some((to) => to.podSelector?.matchLabels?.["k8s-app"] === "kube-dns"),
    );
    assert.deepEqual(dns.ports.map((p) => `${p.protocol}/${p.port}`).sort(), ["TCP/53", "UDP/53"]);
    const api = policy.spec.egress.find((rule) =>
      rule.to?.some((to) => to.podSelector?.matchLabels?.app === "optio-api"),
    );
    assert.deepEqual(api.ports, [{ protocol: "TCP", port: 4000 }]);
  };
  const internalRule = (policy) =>
    policy.spec.egress.find((rule) =>
      rule.to?.some(
        (to) =>
          to.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"] !== "kube-system" &&
          (to.namespaceSelector || (to.ipBlock && !to.ipBlock.cidr.endsWith("/0"))),
      ),
    );
  it("changes only the Namespace object when namespace creation is disabled", () => {
    const normal = render();
    assert.equal(normal.filter((object) => object.kind === "Namespace").length, 1);
    assert.deepEqual(
      render("--set", "createNamespace=false"),
      normal.filter((object) => object.kind !== "Namespace"),
    );
  });
  it("omits ingress TLS without a secret and preserves a named secret", () => {
    const extra = ["--set", "ingress.enabled=true", "--set", "ingress.tls[0].secretName="];
    assert.equal(render(...extra).find((o) => o.kind === "Ingress").spec.tls, undefined);
    assert.equal(
      render(...extra, "--set", "ingress.tls[0].secretName=optio-tls").find(
        (o) => o.kind === "Ingress",
      ).spec.tls[0].secretName,
      "optio-tls",
    );
  });
  it("keeps /api/internal off the API with a path rule, not a snippet annotation", () => {
    const ingress = render("--set", "ingress.enabled=true").find((o) => o.kind === "Ingress");
    // Stock ingress-nginx refuses snippet annotations (Critical risk level).
    for (const key of Object.keys(ingress.metadata.annotations ?? {})) {
      assert.ok(!key.endsWith("-snippet"), `unexpected ${key}`);
    }
    for (const rule of ingress.spec.rules) {
      const first = rule.http.paths[0];
      assert.equal(first.path, "/api/internal");
      assert.equal(first.pathType, "Prefix");
      assert.equal(first.backend.service.name, "optio-web");
      const api = rule.http.paths.find((p) => p.path === "/api");
      assert.equal(api.backend.service.name, "optio-api");
    }
  });
  it("requires TLS for LDAP only when auth.ldap.requireTls is set", () => {
    const config = (...extra) =>
      render(...extra).find((o) => o.kind === "Secret" && o.metadata.name === "optio-config")
        .stringData;
    assert.equal(config().OPTIO_LDAP_REQUIRE_TLS, undefined);
    // Set without auth.ldap.url too: the directory may be configured in the app.
    assert.equal(config("--set", "auth.ldap.requireTls=true").OPTIO_LDAP_REQUIRE_TLS, "true");
  });
  it("renders the previous encryption key only while rotating, and always as a key", () => {
    const config = (...extra) =>
      render(...extra).find((o) => o.kind === "Secret" && o.metadata.name === "optio-config")
        .stringData;
    // Empty, not absent: a key dropped from stringData would linger in the Secret.
    assert.equal(config().OPTIO_ENCRYPTION_KEY_PREVIOUS, "");
    const old = "b".repeat(64);
    assert.equal(
      config("--set", `encryption.previousKey=${old}`).OPTIO_ENCRYPTION_KEY_PREVIOUS,
      old,
    );
    const external = config(
      "--set",
      "existingSecrets.OPTIO_ENCRYPTION_KEY_PREVIOUS.name=optio-runtime",
      "--set",
      "existingSecrets.OPTIO_ENCRYPTION_KEY_PREVIOUS.key=previous-key",
    );
    assert.equal(external.OPTIO_ENCRYPTION_KEY_PREVIOUS, undefined);
  });
  it("sets the PostgreSQL 16 TLS curve only while the chart's PostgreSQL TLS is on", () => {
    const postgresArgs = (...extra) =>
      render("--set", "postgresql.majorVersion=16", ...extra).find(
        (o) => o.kind === "Deployment" && o.metadata.name === "optio-postgres",
      ).spec.template.spec.containers[0].args;
    const settings = (args) => args.filter((_, i) => i % 2 === 1);
    const tlsOn = ["--set", "postgresql.tls.enabled=true"];
    const tlsFlags = [
      "ssl=on",
      "ssl_cert_file=/etc/postgres-tls/tls.crt",
      "ssl_key_file=/etc/postgres-tls/tls.key",
      "ssl_min_protocol_version=TLSv1.3",
    ];
    // Every setting is its own `-c <name>=<value>` pair.
    const byDefault = postgresArgs(...tlsOn);
    assert.deepEqual(
      byDefault.filter((_, i) => i % 2 === 0),
      Array(5).fill("-c"),
    );
    assert.deepEqual(settings(byDefault), [...tlsFlags, "ssl_ecdh_curve=secp384r1"]);
    assert.deepEqual(
      settings(postgresArgs(...tlsOn, "--set", "postgresql.tls.ecdhCurve=prime256v1")),
      [...tlsFlags, "ssl_ecdh_curve=prime256v1"],
    );
    // Empty, or values kept from a release older than the setting (`--reuse-values`), leave
    // PostgreSQL's own default.
    for (const unset of ["postgresql.tls.ecdhCurve=", "postgresql.tls.ecdhCurve=null"])
      assert.deepEqual(settings(postgresArgs(...tlsOn, "--set", unset)), tlsFlags);
    // Without TLS the server gets no arguments at all, whatever the curve says.
    assert.equal(postgresArgs(), undefined);
    assert.equal(postgresArgs("--set", "postgresql.tls.ecdhCurve=prime256v1"), undefined);
  });
  describe("the bundled PostgreSQL's major version", () => {
    const postgres = (...extra) =>
      render(...extra).find((o) => o.kind === "Deployment" && o.metadata.name === "optio-postgres")
        .spec.template.spec;
    const settings = (spec) => spec.containers[0].args.filter((_, i) => i % 2 === 1);
    const names = (spec) => spec.initContainers.map((c) => c.name);
    const imageOf = (config) => `${config.repository}:${config.tag}`;
    const tlsOn = ["--set", "postgresql.tls.enabled=true"];
    const pg16 = ["--set", "postgresql.majorVersion=16"];
    // What `helm upgrade --reuse-values` from an older chart renders with: its values have
    // none of these keys.
    const olderValues = [
      "--set",
      "postgresql.majorVersion=null",
      "--set",
      "postgresql.image18=null",
      "--set",
      "postgresql.tls.groups=null",
    ];
    const tlsFlags = [
      "ssl=on",
      "ssl_cert_file=/etc/postgres-tls/tls.crt",
      "ssl_key_file=/etc/postgres-tls/tls.key",
      "ssl_min_protocol_version=TLSv1.3",
    ];
    const backupImage = (...extra) =>
      render("--set", "backup.enabled=true", ...extra).find((o) => o.kind === "CronJob").spec
        .jobTemplate.spec.template.spec.containers[0].image;

    it("runs 18 by default, with the hybrid group first and never ssl_ecdh_curve", () => {
      assert.equal(chart.postgresql.majorVersion, "18");
      assert.match(chart.postgresql.image.tag, /^16@sha256:[0-9a-f]{64}$/);
      assert.match(chart.postgresql.image18.tag, /^18@sha256:[0-9a-f]{64}$/);
      const spec = postgres(...tlsOn);
      const image = imageOf(chart.postgresql.image18);
      assert.equal(spec.containers[0].image, image);
      assert.deepEqual(settings(spec), [...tlsFlags, "ssl_groups=X25519MLKEM768:X25519:secp384r1"]);
      // Naming the default changes nothing; `--set-string` and a quoted value reach the same.
      assert.deepEqual(render("--set", "postgresql.majorVersion=18"), render());
      assert.deepEqual(render("--set-string", "postgresql.majorVersion=18"), render());
      // 16's curve is ignored; the list can be replaced or left to PostgreSQL.
      assert.deepEqual(
        settings(
          postgres(
            ...tlsOn,
            "--set",
            "postgresql.tls.ecdhCurve=prime256v1",
            "--set",
            "postgresql.tls.groups=X25519MLKEM768",
          ),
        ),
        [...tlsFlags, "ssl_groups=X25519MLKEM768"],
      );
      assert.deepEqual(settings(postgres(...tlsOn, "--set", "postgresql.tls.groups=")), tlsFlags);
      assert.equal(postgres().containers[0].args, undefined);
      // The backup job dumps with the server's version (pg_dump 16 refuses an 18 server),
      // unless it has an image of its own or the database is not the chart's.
      assert.equal(backupImage(), image);
      assert.equal(backupImage("--set", "backup.image.tag=mine"), "postgres:mine");
      assert.equal(
        backupImage(
          "--set",
          "postgresql.enabled=false",
          "--set",
          "externalDatabase.url=postgres://u:p@db.example.com:5432/optio",
        ),
        imageOf(chart.postgresql.image),
      );
      assert.match(renderFails("--set", "postgresql.majorVersion=17"), /must be "16" or "18"/);
    });

    it("runs 16 when pinned, and when the values predate the setting (--reuse-values)", () => {
      const spec = postgres(...tlsOn, ...pg16);
      assert.equal(spec.containers[0].image, imageOf(chart.postgresql.image));
      assert.deepEqual(names(spec), ["init-data-perms", "check-data-version", "init-tls"]);
      assert.deepEqual(settings(spec), [...tlsFlags, "ssl_ecdh_curve=secp384r1"]);
      assert.equal(backupImage(...pg16), imageOf(chart.postgresql.image));
      // The values only 18 reads change nothing on 16.
      assert.deepEqual(
        render(
          ...pg16,
          "--set",
          "postgresql.image18.repository=",
          "--set",
          "postgresql.tls.groups=X25519",
        ),
        render(...pg16),
      );
      assert.deepEqual(render(...olderValues), render(...pg16));
      // Asked for 18 with such values, the chart refuses rather than render it without
      // the image or with PostgreSQL's classical default.
      for (const missing of ["postgresql.image18=null", "postgresql.tls.groups=null"])
        assert.match(renderFails(...tlsOn, "--set", missing), /--reset-then-reuse-values/);
    });

    it("upgrades a 16 database in init containers, 16's image dumping and 18's restoring", () => {
      const spec = postgres(...tlsOn);
      assert.deepEqual(names(spec), [
        "init-data-perms",
        "check-image",
        "upgrade-dump",
        "upgrade-restore",
        "check-data-version",
        "init-tls",
      ]);
      const by = Object.fromEntries(spec.initContainers.map((c) => [c.name, c]));
      const server = spec.containers[0];
      assert.equal(by["check-image"].image, server.image);
      assert.equal(by["upgrade-dump"].image, imageOf(chart.postgresql.image));
      assert.equal(by["upgrade-restore"].image, server.image);
      assert.equal(by["check-data-version"].image, server.image);
      assert.deepEqual(by["upgrade-dump"].args, [
        read("helm/optio/files/postgres-upgrade-dump.sh"),
        "upgrade-dump",
      ]);
      assert.deepEqual(by["upgrade-restore"].args, [
        read("helm/optio/files/postgres-upgrade-restore.sh"),
        "upgrade-restore",
      ]);
      assert.deepEqual(by["check-data-version"].args, [
        read("helm/optio/files/postgres-check-data-version.sh"),
        "check-data-version",
        "18",
      ]);
      // The same superuser and password as the server; the same volume, mount and data
      // directory as 16's server.
      const serverEnv = server.env.filter(
        (e) => e.name.startsWith("POSTGRES_") && e.name !== "POSTGRES_DB",
      );
      for (const name of ["upgrade-dump", "upgrade-restore"]) {
        assert.deepEqual(by[name].env, serverEnv);
        assert.deepEqual(by[name].volumeMounts, [
          { name: "data", mountPath: "/var/lib/postgresql/data" },
        ]);
        assert.deepEqual(by[name].resources, server.resources);
        assert.deepEqual(by[name].securityContext.capabilities, { drop: ["ALL"] });
      }
      assert.equal(by["check-data-version"].env, undefined);
      const sixteen = postgres(...tlsOn, ...pg16);
      const env = (s, n) => s.containers[0].env.find((e) => e.name === n).value;
      assert.equal(env(spec, "PGDATA"), env(sixteen, "PGDATA"));
      assert.deepEqual(server.volumeMounts, sixteen.containers[0].volumeMounts);
      assert.deepEqual(spec.volumes, sixteen.volumes);
    });

    // The rendered init containers, run the way the pod runs them (`<shell> -c <script>
    // <name> …`), against a directory standing in for the volume, with stand-ins for
    // PostgreSQL's programs and for the image's entrypoint functions.
    const fakes = () => {
      const dir = temp();
      const bin = (name, body) =>
        writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
      bin("postgres", 'echo "postgres (PostgreSQL) $FAKE_PG.7 (Debian $FAKE_PG.7-1.pgdg13+5)"');
      bin(
        "pg_dumpall",
        [
          'echo "--"; echo "CREATE ROLE optio;"; echo "ALTER ROLE optio WITH SUPERUSER PASSWORD \'h\';"',
          'echo "\\\\connect optio"; cat "$PGDATA/rows"',
          '[ -z "$FAIL_DUMP" ] || exit 1',
          'echo "-- PostgreSQL database cluster dump complete"',
        ].join("\n"),
      );
      bin(
        "psql",
        [
          'case "$*" in *quote_ident*) echo optio; exit 0;; esac',
          'cat > "$PGDATA/restored"',
          '[ -z "$FAIL_RESTORE" ] || exit 3',
        ].join("\n"),
      );
      bin("vacuumdb", "exit 0");
      bin("df", 'echo header; echo "x 0 0 ${FAKE_FREE_KB:-99999999} 0% /v"');
      writeFileSync(
        join(dir, "entrypoint.sh"),
        [
          'docker_setup_env() { : "${POSTGRES_USER:=postgres}"; }',
          'docker_create_db_directories() { mkdir -p "$PGDATA"; chmod 700 "$PGDATA"; }',
          'docker_init_database_dir() { echo 18 > "$PGDATA/PG_VERSION"; }',
          "pg_setup_hba_conf() { :; }",
          'docker_temp_server_start() { echo "start $PGDATA" >> "$FAKE_LOG"; }',
          'docker_temp_server_stop() { echo "stop $PGDATA" >> "$FAKE_LOG"; }',
        ].join("\n"),
      );
      return dir;
    };
    const run = (name, volume, { major, extra = [], env: more = {} } = {}) => {
      const container = postgres(...extra).initContainers.find((c) => c.name === name);
      const bin = fakes();
      const log = join(volume, "..", `${name}.log`);
      const pg =
        major ??
        (name === "upgrade-dump"
          ? "16"
          : extra.includes("postgresql.majorVersion=16")
            ? "16"
            : "18");
      const result = spawnSync(
        container.command[0],
        [...container.command.slice(1), ...container.args],
        {
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            OPTIO_PG_VOLUME: volume,
            OPTIO_PG_ENTRYPOINT: join(bin, "entrypoint.sh"),
            POSTGRES_USER: "optio",
            POSTGRES_PASSWORD: "pw",
            FAKE_PG: pg,
            FAKE_LOG: log,
            ...more,
          },
        },
      );
      return result;
    };
    // A fresh directory per volume, inside its own parent (the runs' logs go beside it).
    const volumeWith = (version, content = `${version}\n`) => {
      const volume = join(temp(), "volume");
      mkdirSync(join(volume, "pgdata"), { recursive: true, mode: 0o700 });
      if (version !== null) {
        writeFileSync(join(volume, "pgdata", "PG_VERSION"), content);
        writeFileSync(join(volume, "pgdata", "rows"), `a PostgreSQL ${version} database\n`);
      }
      return volume;
    };
    // Every file on the volume and its content: "nothing changed" means equal snapshots.
    const snapshot = (volume) => {
      const out = {};
      const walk = (dir, prefix) => {
        for (const name of readdirSync(dir).sort()) {
          const path = join(dir, name);
          if (statSync(path).isDirectory()) {
            out[`${prefix}${name}/`] = statSync(path).mode & 0o777;
            walk(path, `${prefix}${name}/`);
          } else out[`${prefix}${name}`] = readFileSync(path, "utf8");
        }
      };
      walk(volume, "");
      return out;
    };
    const ok = (result) => assert.equal(result.status, 0, result.stderr);
    const refuses = (name, volume, pattern, options) => {
      const before = snapshot(volume);
      const result = run(name, volume, options);
      assert.notEqual(result.status, 0, result.stderr);
      assert.match(result.stderr, pattern);
      assert.deepEqual(snapshot(volume), before);
      return result;
    };
    const unchanged = (name, volume, options) => {
      const before = snapshot(volume);
      const result = run(name, volume, options);
      ok(result);
      assert.deepEqual(snapshot(volume), before);
      return result;
    };
    const upgrade = (volume) => {
      for (const name of ["upgrade-dump", "upgrade-restore", "check-data-version"])
        ok(run(name, volume));
    };
    const read16 = (volume, file) => readFileSync(join(volume, file), "utf8");

    it("upgrades a 16 database: dumped by 16, restored into a new 18, the old one kept", () => {
      const volume = volumeWith(16);
      ok(run("upgrade-dump", volume));
      // The 16 database is set aside whole, the dump complete, pgdata empty.
      assert.equal(read16(volume, "pgdata-16/rows"), "a PostgreSQL 16 database\n");
      assert.equal(read16(volume, "pgdata-16/PG_VERSION"), "16\n");
      assert.deepEqual(readdirSync(join(volume, "pgdata")), []);
      const dump = read16(volume, "pg-upgrade/dump-16.sql");
      assert.match(dump, /cluster dump complete\n$/);
      assert.equal(statSync(join(volume, "pg-upgrade", "dump-16.sql")).mode & 0o777, 0o600);
      ok(run("upgrade-restore", volume));
      assert.equal(read16(volume, "pgdata/PG_VERSION"), "18\n");
      // The role initdb made is not created twice; everything else is restored, a line
      // equal to it inside a database's data included.
      assert.equal(read16(volume, "pgdata/restored"), dump.replace("CREATE ROLE optio;\n", ""));
      assert.ok(statSync(join(volume, "pg-upgrade", "done")));
      assert.equal(read16(volume, "pgdata-16/rows"), "a PostgreSQL 16 database\n");
      assert.ok(statSync(join(volume, "pg-upgrade", "dump-16.sql")));
      ok(run("check-data-version", volume));
      // Every later start: nothing to do, nothing changed.
      for (const name of ["upgrade-dump", "upgrade-restore", "check-data-version"])
        unchanged(name, volume);
    });

    it("skips its own CREATE ROLE only in the roles section", () => {
      const volume = volumeWith(16);
      writeFileSync(join(volume, "pgdata", "rows"), "CREATE ROLE optio;\n");
      upgrade(volume);
      assert.match(read16(volume, "pgdata/restored"), /\\connect optio\nCREATE ROLE optio;\n/);
      assert.equal(read16(volume, "pgdata/restored").split("CREATE ROLE optio;").length, 2);
    });

    it("does nothing on a new volume or an 18 database", () => {
      for (const volume of [volumeWith(null), volumeWith(18)])
        for (const name of ["upgrade-dump", "upgrade-restore", "check-data-version"])
          unchanged(name, volume);
    });

    it("killed mid-dump, leaves the 16 database as it was and dumps it again", () => {
      const volume = volumeWith(16);
      const pgdata = snapshot(join(volume, "pgdata"));
      const killed = run("upgrade-dump", volume, { env: { FAIL_DUMP: "1" } });
      assert.notEqual(killed.status, 0);
      assert.deepEqual(snapshot(join(volume, "pgdata")), pgdata);
      assert.deepEqual(readdirSync(join(volume, "pg-upgrade")).sort(), [
        "dump-16.sql.partial",
        "role",
      ]);
      // A dump that does not end as complete is not taken either.
      assert.equal(readdirSync(volume).includes("pgdata-16"), false);
      // upgrade-restore has no dump to restore; a 16 database never meets 18.
      unchanged("upgrade-restore", volume);
      refuses("check-data-version", volume, /holds a PostgreSQL 16 database/);
      upgrade(volume);
      assert.equal(read16(volume, "pgdata-16/rows"), "a PostgreSQL 16 database\n");
      assert.deepEqual(readdirSync(join(volume, "pg-upgrade")).sort(), [
        "done",
        "dump-16.sql",
        "role",
        "staged",
      ]);
    });

    it("killed mid-restore, keeps the 16 database and the dump, and never serves an empty 18", () => {
      const volume = volumeWith(16);
      ok(run("upgrade-dump", volume));
      const kept = {
        old: snapshot(join(volume, "pgdata-16")),
        dump: read16(volume, "pg-upgrade/dump-16.sql"),
      };
      const killed = run("upgrade-restore", volume, { env: { FAIL_RESTORE: "1" } });
      assert.notEqual(killed.status, 0);
      assert.deepEqual(readdirSync(join(volume, "pgdata")), []);
      assert.equal(readdirSync(join(volume, "pg-upgrade")).includes("staged"), false);
      // Pinned back to 16 now, PostgreSQL 16 would make a new, empty database: refused.
      refuses("check-data-version", volume, /upgrade to PostgreSQL 18 is unfinished/, {
        extra: pg16,
      });
      // Run again, the half-restored cluster is made again from the dump.
      ok(run("upgrade-restore", volume));
      assert.equal(
        read16(volume, "pgdata/restored"),
        kept.dump.replace("CREATE ROLE optio;\n", ""),
      );
      assert.deepEqual(snapshot(join(volume, "pgdata-16")), kept.old);
      assert.equal(read16(volume, "pg-upgrade/dump-16.sql"), kept.dump);
      ok(run("check-data-version", volume));
    });

    it("killed after the restore, moves the restored cluster into place without restoring again", () => {
      const volume = volumeWith(16);
      ok(run("upgrade-dump", volume));
      ok(run("upgrade-restore", volume));
      // As if killed after `staged`, before the move: the restored cluster in pg-upgrade.
      const up = join(volume, "pg-upgrade");
      rmSync(join(up, "done"));
      spawnSync("mv", [join(volume, "pgdata"), join(up, "pgdata-18")]);
      mkdirSync(join(volume, "pgdata"), { mode: 0o700 });
      const log = join(volume, "..", "upgrade-restore.log");
      rmSync(log, { force: true });
      ok(run("upgrade-restore", volume));
      assert.equal(readdirSync(volume).includes("pgdata"), true);
      assert.equal(read16(volume, "pgdata/PG_VERSION"), "18\n");
      assert.equal(readdirSync(up).includes("pgdata-18"), false);
      assert.ok(statSync(join(up, "done")));
      assert.throws(() => statSync(log), "no server was started");
      // After the move, before `done`: only `done` is written.
      rmSync(join(up, "done"));
      ok(run("upgrade-restore", volume));
      assert.ok(statSync(join(up, "done")));
    });

    it("refuses to dump without room for the dump and the new database", () => {
      const volume = volumeWith(16);
      const result = refuses("upgrade-dump", volume, /needs about \d+ MiB free on the volume/, {
        env: { FAKE_FREE_KB: "1000" },
      });
      assert.match(result.stderr, /postgresql\.majorVersion to "16"/);
    });

    it("refuses to dump over an earlier pgdata-16, or with an image that is not 16", () => {
      const volume = volumeWith(16);
      mkdirSync(join(volume, "pgdata-16"));
      writeFileSync(join(volume, "pgdata-16", "earlier"), "kept");
      refuses("upgrade-dump", volume, /pgdata-16 already exists/);
      refuses("upgrade-dump", volumeWith(16), /postgresql\.image is PostgreSQL 18/, {
        major: "18",
      });
      refuses(
        "upgrade-restore",
        (() => {
          const v = volumeWith(16);
          ok(run("upgrade-dump", v));
          return v;
        })(),
        /postgresql\.image18 is PostgreSQL 16/,
        { major: "16" },
      );
    });

    it("upgrades once: a 16 database put back after a finished upgrade is refused, not upgraded", () => {
      const volume = volumeWith(16);
      upgrade(volume);
      // The way back in docs/postgres-18.md, run as written.
      const back = docBack()(volume);
      assert.equal(back.status, 0, back.stderr);
      assert.deepEqual(readdirSync(volume).sort(), ["pg-upgrade", "pgdata", "pgdata-18"]);
      assert.equal(read16(volume, "pgdata/rows"), "a PostgreSQL 16 database\n");
      ok(run("check-data-version", volume, { extra: pg16 }));
      // The release says 18 again: nothing is dumped or moved, and 18 refuses.
      unchanged("upgrade-dump", volume);
      unchanged("upgrade-restore", volume);
      refuses("check-data-version", volume, /an earlier one finished/);
      // Run again, the way back refuses.
      const twice = snapshot(volume);
      assert.equal(docBack()(volume).status, 1);
      assert.deepEqual(snapshot(volume), twice);
    });
    // The way back's one-off directory command in docs/postgres-18.md (`kubectl run …
    // --overrides`), run as written against the stand-in volume (the doc mounts it at /data).
    const docBack = () => {
      const scripts = [...read("docs/postgres-18.md").matchAll(/--overrides='([^']*)'/g)].map(
        (m) => JSON.parse(m[1]).spec.containers[0].command,
      );
      assert.equal(scripts.length, 1);
      const [command] = scripts;
      assert.deepEqual(command.slice(0, 2), ["sh", "-c"]);
      assert.match(command[2], /^cd \/data && /);
      return (volume) =>
        spawnSync("sh", ["-c", command[2].replace(/^cd \/data/, 'cd "$VOLUME"')], {
          encoding: "utf8",
          env: { PATH: process.env.PATH, VOLUME: volume },
        });
    };

    it("never starts a server on another version's database, and only reads", () => {
      // 18's data on a pinned 16.
      refuses("check-data-version", volumeWith(18), /Set postgresql\.majorVersion to "18"/, {
        extra: pg16,
      });
      refuses("check-data-version", volumeWith(15), /holds a PostgreSQL 15 database/);
      // Only the one newline PostgreSQL writes is ignored.
      for (const content of ["", "\n", "18 ", " 18\n", "18\n\n", "1 8\n", "abc\n", "18.7\n"])
        refuses(
          "check-data-version",
          volumeWith(18, content),
          /does not hold a PostgreSQL version number/,
        );
      // 18's image must be 18; 16's server runs whatever image it is given.
      refuses("check-data-version", volumeWith(null), /this image is PostgreSQL 16/, {
        major: "16",
      });
      ok(run("check-data-version", volumeWith(17), { extra: pg16, major: "17" }));
    });

    it("fails the render for an image with no repository or tag, 16's and 18's", () => {
      const withBackup = ["--set", "backup.enabled=true"];
      for (const [major, key] of [
        ["16", "postgresql.image"],
        ["18", "postgresql.image18"],
        // 18 upgrades a 16 database with 16's image.
        ["18", "postgresql.image"],
      ])
        for (const part of ["repository", "tag"])
          for (const value of ["null", ""])
            assert.match(
              renderFails(
                ...withBackup,
                "--set",
                `postgresql.majorVersion=${major}`,
                "--set",
                `${key}.${part}=${value}`,
              ),
              new RegExp(`${key.replace(".", "\\.")}\\.${part} must be set`),
            );
      // 16 never reads image18 (an older chart's values have none).
      assert.equal(
        backupImage(...pg16, "--set", "postgresql.image18.tag=null"),
        imageOf(chart.postgresql.image),
      );
      // An external database's backup job needs postgresql.image (or backup.image) too.
      const external = [
        "--set",
        "postgresql.enabled=false",
        "--set",
        "externalDatabase.url=postgres://u:p@db.example.com:5432/optio",
      ];
      assert.match(
        renderFails(...withBackup, ...external, "--set", "postgresql.image.tag=null"),
        /postgresql\.image\.tag must be set/,
      );
      assert.equal(
        backupImage(
          ...external,
          "--set",
          "postgresql.image.tag=null",
          "--set",
          "backup.image.tag=mine",
        ),
        "postgres:mine",
      );
    });
  });
  it("generates the Postgres and Redis certificates with RSA 4096 keys", () => {
    const objects = render(
      "--set",
      "postgresql.tls.enabled=true",
      "--set",
      "redis.tls.enabled=true",
    );
    for (const name of ["optio-postgres-tls", "optio-redis-tls"]) {
      const secret = objects.find((o) => o.kind === "Secret" && o.metadata.name === name);
      const value = (key) =>
        secret.stringData?.[key] ?? Buffer.from(secret.data[key], "base64").toString();
      const ca = new X509Certificate(value("ca.crt"));
      const cert = new X509Certificate(value("tls.crt"));
      for (const c of [ca, cert]) {
        assert.equal(c.publicKey.asymmetricKeyType, "rsa", name);
        assert.equal(c.publicKey.asymmetricKeyDetails.modulusLength, 4096, name);
      }
      assert.ok(cert.verify(ca.publicKey), `${name}: server certificate signed by its CA`);
      assert.ok(cert.checkPrivateKey(createPrivateKey(value("tls.key"))), name);
    }
  });
  it("mounts postgresql.tls.existingSecret everywhere, as redis.tls's, and generates none", () => {
    const tlsOn = ["--set", "postgresql.tls.enabled=true", "--set", "backup.enabled=true"];
    const own = ["--set", "postgresql.tls.existingSecret=optio-pg-cert-manager"];
    const secretVolumes = (objects) =>
      objects.flatMap((o) =>
        (o.spec?.template?.spec?.volumes ?? o.spec?.jobTemplate?.spec.template.spec.volumes ?? [])
          .filter((v) => v.secret && /postgres-tls|pg-cert-manager/.test(v.secret.secretName))
          .map((v) => `${o.kind}/${o.metadata.name}:${v.name}=${v.secret.secretName}`),
      );
    const consumers = (secretName) => [
      `Deployment/optio-api:pg-ca=${secretName}`,
      `Deployment/optio-postgres:tls-secret=${secretName}`,
      `CronJob/optio-backup:pg-ca=${secretName}`,
    ];
    const generated = (objects) =>
      objects.some((o) => o.kind === "Secret" && o.metadata.name === "optio-postgres-tls");
    // By default, and with values kept from a release older than the setting.
    for (const extra of [[], ["--set", "postgresql.tls.autoGenerateCert=null"], own]) {
      const objects = render(...tlsOn, ...extra);
      assert.ok(generated(objects));
      assert.deepEqual(secretVolumes(objects).sort(), consumers("optio-postgres-tls").sort());
    }
    // As redis.tls.existingSecret: used once autoGenerateCert is false.
    const objects = render(...tlsOn, ...own, "--set", "postgresql.tls.autoGenerateCert=false");
    assert.ok(!generated(objects));
    assert.deepEqual(secretVolumes(objects).sort(), consumers("optio-pg-cert-manager").sort());
    // PostgreSQL 18 (docs/postgres-18.md) mounts the same Secret in the same places.
    const pg18 = render(
      ...tlsOn,
      ...own,
      "--set",
      "postgresql.tls.autoGenerateCert=false",
      "--set",
      "postgresql.majorVersion=18",
    );
    assert.ok(!generated(pg18));
    assert.deepEqual(secretVolumes(pg18).sort(), consumers("optio-pg-cert-manager").sort());
    const url = objects.find((o) => o.kind === "Secret" && o.metadata.name === "optio-config")
      .stringData.DATABASE_URL;
    assert.match(url, /sslmode=verify-full&sslrootcert=\/etc\/optio\/pg-ca\.crt$/);
  });
  it("refuses Postgres without a certificate, and keeps Redis's hand-made <release>-redis-tls", () => {
    const pg = [
      "--set",
      "postgresql.tls.enabled=true",
      "--set",
      "postgresql.tls.autoGenerateCert=false",
    ];
    assert.match(renderFails(...pg), /postgresql\.tls\.existingSecret is required/);
    assert.match(renderFails(...pg, "--set", "postgresql.tls.existingSecret="), /is required/);
    // As on main: Redis with autoGenerateCert false and no existingSecret mounts a Secret of the
    // generated name, made by hand, and renders none itself.
    const objects = render(
      "--set",
      "redis.tls.enabled=true",
      "--set",
      "redis.tls.autoGenerateCert=false",
    );
    assert.ok(!objects.some((o) => o.kind === "Secret" && o.metadata.name === "optio-redis-tls"));
    const redisVolumes = objects.flatMap((o) =>
      (o.spec?.template?.spec?.volumes ?? [])
        .filter((v) => v.secret && /redis-tls/.test(v.secret.secretName))
        .map((v) => `${o.metadata.name}:${v.name}=${v.secret.secretName}`),
    );
    assert.deepEqual(redisVolumes.sort(), [
      "optio-api:redis-tls-ca=optio-redis-tls",
      "optio-redis:redis-tls=optio-redis-tls",
    ]);
  });
  it("quotes postgresql.tls.existingSecret and redis.tls.existingSecret where they are mounted", () => {
    const name = "own-cert\n  injected: true";
    const file = join(temp(), "values.yaml");
    writeFileSync(
      file,
      JSON.stringify({
        backup: { enabled: true },
        postgresql: { tls: { autoGenerateCert: false, existingSecret: name } },
        redis: { tls: { autoGenerateCert: false, existingSecret: name } },
      }),
    );
    // --set: the suite's base arguments turn TLS off with --set, which beats --values.
    const tlsOn = ["--set", "postgresql.tls.enabled=true", "--set", "redis.tls.enabled=true"];
    const volumes = render("--values", file, ...tlsOn).flatMap(
      (o) =>
        o.spec?.template?.spec?.volumes ?? o.spec?.jobTemplate?.spec.template.spec.volumes ?? [],
    );
    const own = volumes.filter((v) => v.secret?.secretName === name);
    // The Postgres server, the API's two CAs, the backup job, and Redis.
    assert.equal(own.length, 5);
    for (const v of own) assert.equal(v.secret.injected, undefined);
  });
  it("renders the substituted package without creating a Namespace", () => {
    const file = join(temp(), "values.yaml");
    writeFileSync(file, packageValues());
    const objects = render("--values", file);
    assert.ok(!objects.some((object) => object.kind === "Namespace"));
    const api = objects.find(
      (object) => object.kind === "Deployment" && object.metadata.name === "optio-api",
    );
    assert.equal(api.spec.template.spec.containers[0].image, "optio.local/optio-api:0.1.0");
  });
  it("leaves the agent NetworkPolicy off in the plain chart", () => {
    assert.equal(agentPolicy(render()), undefined);
  });
  it("turns the agent NetworkPolicy on in the package, with DNS and the API", () => {
    const objects = packageRender();
    const policy = agentPolicy(objects);
    assertDnsAndApi(policy);
    assert.equal(internalRule(policy), undefined);
    // The chart's own pods (API with the web container, PostgreSQL, Redis)
    // don't carry the agent label, so the policy leaves them alone.
    for (const object of objects.filter((o) => ["Deployment", "StatefulSet"].includes(o.kind)))
      assert.equal(object.spec.template.metadata.labels?.["managed-by"], undefined);
    assert.equal(agentPolicy(packageRender({ NETWORK_POLICY: "false" })), undefined);
  });
  it("renders the package's comma-separated internal services", () => {
    const policy = agentPolicy(
      packageRender({
        AGENT_EGRESS_CIDRS: "10.20.0.0/24, 10.30.4.15/32",
        AGENT_EGRESS_NAMESPACES: "gitlab,registry",
      }),
    );
    assertDnsAndApi(policy);
    assert.deepEqual(internalRule(policy), {
      to: [
        { ipBlock: { cidr: "10.20.0.0/24" } },
        { ipBlock: { cidr: "10.30.4.15/32" } },
        { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "gitlab" } } },
        { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "registry" } } },
      ],
      ports: [443, 80, 22].map((port) => ({ protocol: "TCP", port })),
    });
  });
  it("renders chart allowlists with pod selectors and any-port rules", () => {
    const file = join(temp(), "values.yaml");
    writeFileSync(
      file,
      [
        "networkPolicy:",
        "  enabled: true",
        "  internalEgress:",
        '    cidrs: ["fd00:1::/64"]',
        "    namespaces:",
        "      - namespace: ingress-nginx",
        "        podLabels: { app.kubernetes.io/name: ingress-nginx }",
        "    ports: []",
      ].join("\n"),
    );
    const policy = agentPolicy(render("--values", file));
    assertDnsAndApi(policy);
    assert.deepEqual(internalRule(policy), {
      to: [
        { ipBlock: { cidr: "fd00:1::/64" } },
        {
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress-nginx" } },
          podSelector: { matchLabels: { "app.kubernetes.io/name": "ingress-nginx" } },
        },
      ],
    });
  });
  it("refuses host names, wide, loopback and link-local CIDRs, bad ports and Optio's own namespace", () => {
    const on = ["--set", "networkPolicy.enabled=true"];
    const cidr = (value) => `networkPolicy.internalEgress.cidrs={${value}}`;
    for (const [value, message] of [
      [cidr("gitlab.example.com"), /not host names/],
      [cidr("0.0.0.0/0"), /wider than \/8/],
      [cidr("0.0.0.0/1"), /wider than \/8/],
      [cidr("128.0.0.0/1"), /wider than \/8/],
      [cidr("::/0"), /wider than \/8/],
      [cidr("::/1"), /wider than \/8/],
      [cidr("127.0.0.1/32"), /loopback range/],
      [cidr("127.0.0.0/8"), /loopback range/],
      [cidr("::1/128"), /IPv6 loopback/],
      [cidr("0:0:0:0:0:0:0:1/128"), /IPv6 loopback/],
      [cidr("169.254.169.254/32"), /link-local range \(169\.254/],
      [cidr("169.254.0.0/16"), /link-local range \(169\.254/],
      [cidr("169.0.0.0/8"), /link-local range \(169\.254/],
      [cidr("fe80::1/64"), /link-local range \(fe80/],
      [cidr("FE80::/10"), /link-local range \(fe80/],
      [cidr("fe00::/8"), /link-local range \(fe80/],
      ["networkPolicy.internalEgress.ports={70000}", /isn't a port/],
      ["networkPolicy.internalEgress.namespaces={optio}", /own namespace/],
    ])
      assert.match(renderFails(...on, "--set", value), message);
    // A private range next to the refused ones still renders, as one ipBlock.
    for (const value of ["10.20.0.0/24", "172.16.0.0/12", "169.253.0.0/16", "fd00::/8"])
      assert.deepEqual(internalRule(agentPolicy(render(...on, "--set", cidr(value)))).to, [
        { ipBlock: { cidr: value } },
      ]);
  });
});

describe("CI helpers", () => {
  it("passes explicit arguments and contexts to a builder without calling a daemon", () => {
    const dir = temp();
    const log = join(dir, "calls");
    const docker = join(dir, "docker");
    writeFileSync(
      docker,
      `#!/bin/sh
[ "$1 $2" = 'buildx version' ] && exit 0
printf '%s\\n' "$@" > "$LOG"
while [ $# -gt 0 ]; do
  if [ "$1" = --metadata-file ]; then shift; printf '{}' > "$1"; fi
  shift
done
`,
    );
    chmodSync(docker, 0o755);
    const result = spawnSync(
      "sh",
      [
        join(root, "docs/examples/ci/build-image.sh"),
        "optio-web",
        "Dockerfile.web",
        "--arg",
        "PNPM_OFFLINE=1",
        "--context",
        "pnpm-offline=/transferred/store",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          LOG: log,
          OPTIO_REGISTRY: "registry.example.com/optio",
          OPTIO_IMAGE_TAGS: "test",
          OPTIO_BUILD_NETWORK: "none",
          OPTIO_BUILD_OUT: dir,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const calls = readFileSync(log, "utf8");
    assert.match(calls, /--network\nnone/);
    assert.match(calls, /--build-arg\nPNPM_OFFLINE=1/);
    assert.match(calls, /--build-context\npnpm-offline=\/transferred\/store/);
  });
  it("smoke checks the existing health, sign-in, setup and public endpoints", async () => {
    const server = createServer((req, res) => {
      const responses = {
        "/api/health": { healthy: true },
        "/api/auth/providers": { providers: [{ name: "oidc" }] },
        "/api/setup/status": { isSetUp: true },
        "/": "Optio",
      };
      res.statusCode = req.url in responses ? 200 : 404;
      res.end(JSON.stringify(responses[req.url] ?? { error: "not found" }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const result = await new Promise((resolve, reject) => {
        const child = spawn(
          "bash",
          [
            join(root, "docs/examples/ci/smoke.sh"),
            `http://127.0.0.1:${server.address().port}`,
            "--providers",
            "oidc",
            "--timeout",
            "1",
          ],
          { cwd: root, env: { ...process.env, OPTIO_CA_FILE: "" } },
        );
        let output = "";
        child.stdout.on("data", (data) => {
          output += data;
        });
        child.stderr.on("data", (data) => {
          output += data;
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, output }));
      });
      assert.equal(result.code, 0, result.output);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
