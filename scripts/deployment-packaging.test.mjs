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
  it("sets the PostgreSQL TLS curve only while the chart's PostgreSQL TLS is on", () => {
    const postgresArgs = (...extra) =>
      render(...extra).find((o) => o.kind === "Deployment" && o.metadata.name === "optio-postgres")
        .spec.template.spec.containers[0].args;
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
    const pg18 = ["--set", "postgresql.majorVersion=18"];
    const tlsFlags = [
      "ssl=on",
      "ssl_cert_file=/etc/postgres-tls/tls.crt",
      "ssl_key_file=/etc/postgres-tls/tls.key",
      "ssl_min_protocol_version=TLSv1.3",
    ];
    const backupImage = (...extra) =>
      render("--set", "backup.enabled=true", ...extra).find((o) => o.kind === "CronJob").spec
        .jobTemplate.spec.template.spec.containers[0].image;

    it("stays 16, rendered as before, unless 18 is asked for", () => {
      assert.equal(chart.postgresql.majorVersion, "16");
      assert.match(chart.postgresql.image.tag, /^16@sha256:[0-9a-f]{64}$/);
      assert.match(chart.postgresql.image18.tag, /^18@sha256:[0-9a-f]{64}$/);
      // Naming the default changes nothing, and neither do the values only 18 reads.
      assert.deepEqual(render("--set", "postgresql.majorVersion=16"), render());
      assert.deepEqual(
        render(
          "--set",
          "postgresql.image18.repository=",
          "--set",
          "postgresql.tls.groups=X25519",
          "--set",
          "postgresql.image18.tag=other",
        ),
        render(),
      );
      const spec = postgres(...tlsOn);
      assert.equal(spec.containers[0].image, imageOf(chart.postgresql.image));
      assert.deepEqual(names(spec), ["init-data-perms", "init-tls"]);
      assert.deepEqual(settings(spec), [...tlsFlags, "ssl_ecdh_curve=secp384r1"]);
      assert.equal(backupImage(), imageOf(chart.postgresql.image));
      assert.match(renderFails("--set", "postgresql.majorVersion=17"), /must be "16" or "18"/);
    });

    it("runs 18 with the hybrid group first, never ssl_ecdh_curve", () => {
      const spec = postgres(...tlsOn, ...pg18);
      const image = imageOf(chart.postgresql.image18);
      assert.equal(spec.containers[0].image, image);
      assert.deepEqual(settings(spec), [...tlsFlags, "ssl_groups=X25519MLKEM768:X25519:secp384r1"]);
      // The same volume, mount and data directory as 16: a wrong version meets the old
      // database and refuses, instead of starting empty somewhere else on the volume.
      const sixteen = postgres(...tlsOn);
      const env = (s, name) => s.containers[0].env.find((e) => e.name === name).value;
      assert.equal(env(spec, "PGDATA"), env(sixteen, "PGDATA"));
      assert.deepEqual(spec.containers[0].volumeMounts, sixteen.containers[0].volumeMounts);
      assert.deepEqual(spec.volumes, sixteen.volumes);
      // 16's curve is ignored; the list can be replaced or left to PostgreSQL.
      assert.deepEqual(
        settings(
          postgres(
            ...tlsOn,
            ...pg18,
            "--set",
            "postgresql.tls.ecdhCurve=prime256v1",
            "--set",
            "postgresql.tls.groups=X25519MLKEM768",
          ),
        ),
        [...tlsFlags, "ssl_groups=X25519MLKEM768"],
      );
      assert.deepEqual(
        settings(postgres(...tlsOn, ...pg18, "--set", "postgresql.tls.groups=")),
        tlsFlags,
      );
      assert.equal(postgres(...pg18).containers[0].args, undefined);
      // Values kept from a chart older than these (`helm upgrade --reuse-values`) are refused
      // rather than rendered without the image or with PostgreSQL's classical default.
      for (const missing of ["postgresql.image18=null", "postgresql.tls.groups=null"])
        assert.match(renderFails(...tlsOn, ...pg18, "--set", missing), /--reset-then-reuse-values/);
      // `--set-string` and a quoted value in a file reach the same rendering.
      assert.deepEqual(
        postgres(...tlsOn, "--set-string", "postgresql.majorVersion=18").containers,
        spec.containers,
      );
      // The backup job dumps with the server's version (pg_dump 16 refuses an 18 server),
      // unless it has an image of its own or the database is not the chart's.
      assert.equal(backupImage(...pg18), image);
      assert.equal(backupImage(...pg18, "--set", "backup.image.tag=mine"), "postgres:mine");
      assert.equal(
        backupImage(
          ...pg18,
          "--set",
          "postgresql.enabled=false",
          "--set",
          "externalDatabase.url=postgres://u:p@db.example.com:5432/optio",
        ),
        imageOf(chart.postgresql.image),
      );
    });

    // The rendered check, run the way the pod runs it (`sh -c <script>`), against a
    // directory standing in for the volume and a `postgres` that reports a version.
    const check = (extra, volume, { binary = "18.7", env: more = {} } = {}) => {
      const container = postgres(...pg18, ...extra).initContainers.find(
        (c) => c.name === "check-data-version",
      );
      const bin = temp();
      writeFileSync(
        join(bin, "postgres"),
        `#!/bin/sh\necho "postgres (PostgreSQL) ${binary} (Debian ${binary}-1.pgdg13+5)"\n`,
        { mode: 0o755 },
      );
      const env = Object.fromEntries((container.env ?? []).map((e) => [e.name, e.value]));
      return spawnSync(container.command[0], [...container.command.slice(1), ...container.args], {
        encoding: "utf8",
        env: { ...env, ...more, PATH: `${bin}:${process.env.PATH}`, OPTIO_PG_VOLUME: volume },
      });
    };
    const volumeWith = (version, content = `${version}\n`) => {
      const volume = temp();
      mkdirSync(join(volume, "pgdata"), { mode: 0o700 });
      if (version !== null) {
        writeFileSync(join(volume, "pgdata", "PG_VERSION"), content);
        writeFileSync(join(volume, "pgdata", "rows"), `a PostgreSQL ${version} database`);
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
    const refuses = (volume, pattern, options) => {
      const before = snapshot(volume);
      const result = check([], volume, options);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, pattern);
      assert.equal(result.stdout, "");
      assert.deepEqual(snapshot(volume), before);
      return result;
    };
    // The one-off directory commands in docs/postgres-18.md (`kubectl run … --overrides`),
    // run as written against the stand-in volume (the doc mounts it at /data).
    const docCommand = (name) => {
      const doc = read("docs/postgres-18.md");
      const scripts = [...doc.matchAll(/--overrides='([^']*)'/g)].map(
        (m) => JSON.parse(m[1]).spec.containers[0].command,
      );
      assert.equal(scripts.length, 2);
      const command = scripts[name === "move" ? 0 : 1];
      assert.deepEqual(command.slice(0, 2), ["sh", "-c"]);
      assert.match(command[2], /^cd \/data && /);
      return (volume) =>
        spawnSync("sh", ["-c", command[2].replace(/^cd \/data/, 'cd "$VOLUME"')], {
          encoding: "utf8",
          env: { PATH: process.env.PATH, VOLUME: volume },
        });
    };
    // What PostgreSQL 18 does on first start in an empty pgdata (initdb).
    const initialize18 = (volume) => {
      writeFileSync(join(volume, "pgdata", "PG_VERSION"), "18\n");
      writeFileSync(join(volume, "pgdata", "rows"), "a PostgreSQL 18 database");
    };

    it("checks the data directory before 18 starts, in 18's image, after the volume is owned", () => {
      const spec = postgres(...tlsOn, ...pg18);
      assert.deepEqual(names(spec), ["init-data-perms", "check-data-version", "init-tls"]);
      const container = spec.initContainers[1];
      assert.equal(container.image, spec.containers[0].image);
      assert.deepEqual(container.volumeMounts, [
        { name: "data", mountPath: "/var/lib/postgresql/data" },
      ]);
      // It reads only: no value of the release can tell it to move or replace a database.
      assert.equal(container.env, undefined);
      assert.equal(container.args[0], read("helm/optio/files/postgres-check-data-version.sh"));
      assert.equal(chart.postgresql.confirmEmptyStart, undefined);
      assert.deepEqual(
        render(...pg18, "--set", "postgresql.confirmEmptyStart=true"),
        render(...pg18),
      );
    });

    it("lets 18 start on an empty volume and on its own database, as PostgreSQL writes it", () => {
      for (const volume of [volumeWith(null), volumeWith(18), volumeWith(18, "18")]) {
        const before = snapshot(volume);
        const result = check([], volume);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout + result.stderr, "");
        assert.deepEqual(snapshot(volume), before);
      }
    });

    it("refuses 18 on a 16 database and changes nothing, whatever the values or env say", () => {
      for (const options of [{}, { env: { OPTIO_CONFIRM_EMPTY_START: "true" } }]) {
        const volume = volumeWith(16);
        const result = refuses(volume, /holds a PostgreSQL 16 database/, options);
        assert.match(result.stderr, /docs\/postgres-18\.md/);
      }
      refuses(volumeWith(15), /holds a PostgreSQL 15 database/);
    });

    it("refuses a PG_VERSION that is not a plain version number, and never moves it", () => {
      // Only the one newline PostgreSQL writes is ignored: an empty file, "18 " or
      // "18" with extra lines is not taken for an 18 database, nor for another version.
      for (const content of ["", "\n", "18 ", " 18\n", "18\n\n", "1 8\n", "abc\n", "18.7\n"]) {
        refuses(volumeWith(18, content), /does not hold a PostgreSQL version number/);
      }
      refuses(volumeWith(18, "018\n"), /holds a PostgreSQL 018 database/);
    });

    it("moves a database aside only by the documented one-off command, and only once", () => {
      const move = docCommand("move");
      const volume = volumeWith(16);
      // Step 3: 18 meets the 16 database and refuses.
      refuses(volume, /holds a PostgreSQL 16 database/);
      // Step 4: the move, then 18 starts empty (init-data-perms makes pgdata again).
      const moved = move(volume);
      assert.equal(moved.status, 0, moved.stderr);
      assert.deepEqual(readdirSync(volume).sort(), ["pgdata-16"]);
      assert.equal(
        readFileSync(join(volume, "pgdata-16", "rows"), "utf8"),
        "a PostgreSQL 16 database",
      );
      mkdirSync(join(volume, "pgdata"), { mode: 0o700 });
      assert.equal(check([], volume).status, 0);
      initialize18(volume);
      assert.equal(check([], volume).status, 0);
      // Run again, the move refuses: pgdata holds 18 now, and pgdata-16 exists.
      const before = snapshot(volume);
      const again = move(volume);
      assert.equal(again.status, 1);
      assert.match(again.stderr, /Not moved/);
      assert.deepEqual(snapshot(volume), before);
      // It never moves an 18 directory or onto an earlier set-aside one either.
      for (const v of [volumeWith(18), volumeWith(18, "16 \n")]) {
        const kept = snapshot(v);
        assert.equal(move(v).status, 1);
        assert.deepEqual(snapshot(v), kept);
      }
      const taken = volumeWith(16);
      mkdirSync(join(taken, "pgdata-16"));
      writeFileSync(join(taken, "pgdata-16", "earlier"), "kept");
      const kept = snapshot(taken);
      assert.equal(move(taken).status, 1);
      assert.deepEqual(snapshot(taken), kept);
    });

    it("after the switch, never moves a 16 database aside again: the way back, a snapshot", () => {
      // The reviewer's sequence: switched to 18 by the doc, then back to 16 by the doc.
      const volume = volumeWith(16);
      assert.equal(docCommand("move")(volume).status, 0);
      mkdirSync(join(volume, "pgdata"), { mode: 0o700 });
      initialize18(volume);
      const back = docCommand("back")(volume);
      assert.equal(back.status, 0, back.stderr);
      assert.deepEqual(readdirSync(volume).sort(), ["pgdata", "pgdata-18"]);
      assert.equal(
        readFileSync(join(volume, "pgdata", "rows"), "utf8"),
        "a PostgreSQL 16 database",
      );
      // 18 started again on it (the release still says 18, even with the old
      // confirmation value in it): refused, every time, nothing moved.
      for (const extra of [[], ["--set", "postgresql.confirmEmptyStart=true"]])
        for (let start = 0; start < 2; start++) {
          const before = snapshot(volume);
          const result = check(extra, volume);
          assert.equal(result.status, 1);
          assert.match(result.stderr, /holds a PostgreSQL 16 database/);
          assert.deepEqual(snapshot(volume), before);
        }
      // A volume snapshot from before the switch, restored under an 18 release.
      refuses(volumeWith(16), /holds a PostgreSQL 16 database/);
      // The way back refuses a second run, and a volume that is not as the switch left it.
      const twice = snapshot(volume);
      assert.equal(docCommand("back")(volume).status, 1);
      assert.deepEqual(snapshot(volume), twice);
    });

    it("refuses an image that is not PostgreSQL 18, even on an empty volume", () => {
      for (const volume of [volumeWith(null), volumeWith(16)]) {
        refuses(volume, /this image is PostgreSQL 16/, { binary: "16.15" });
      }
    });

    it("fails the render for an image with no repository or tag, 16's and 18's", () => {
      const withBackup = ["--set", "backup.enabled=true"];
      for (const [major, key] of [
        ["16", "postgresql.image"],
        ["18", "postgresql.image18"],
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
      // The version not in use may be anything (an older chart's values have no image18).
      assert.equal(
        backupImage("--set", "postgresql.image18.tag=null"),
        imageOf(chart.postgresql.image),
      );
      assert.equal(
        backupImage(...pg18, "--set", "postgresql.image.tag=null"),
        imageOf(chart.postgresql.image18),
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
