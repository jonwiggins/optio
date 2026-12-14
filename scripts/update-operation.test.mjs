import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { approvalFingerprint, initializeJournal, openUpdater } from "./update-operation.ts";

const bytes = (value) => Buffer.from(JSON.stringify(value));
const digest = (value) => "sha256:" + createHash("sha256").update(value).digest("hex");
const uid = randomUUID;
const success = {
  identity: "target",
  state: "settled",
  replicasReady: true,
  api: true,
  web: true,
  postgres: true,
  redis: true,
};

function candidate() {
  const manifest = JSON.parse(
    readFileSync(new URL("./fixtures/optio-update.json", import.meta.url)),
  );
  const mediaType = "application/vnd.oci.image.manifest.v1+json";
  const index = (image) => {
    const buffer = bytes({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: ["amd64", "arm64"].map((architecture) => ({
        mediaType,
        digest: image.platforms["linux/" + architecture],
        platform: { os: "linux", architecture },
      })),
    });
    image.index = digest(buffer);
    return buffer;
  };
  const archive = Buffer.from("A test chart");
  const chart = bytes({
    schemaVersion: 2,
    mediaType,
    config: { mediaType: "application/vnd.cncf.helm.config.v1+json" },
    layers: [
      { mediaType: "application/vnd.cncf.helm.chart.content.v1.tar+gzip", digest: digest(archive) },
    ],
  });
  const artifacts = {
    archive,
    chart,
    api: index(manifest.images.api),
    web: index(manifest.images.web),
  };
  manifest.chart.archive = digest(archive);
  manifest.chart.manifest = digest(chart);
  manifest.compatibility = {
    mode: "reviewed",
    reviewedCommit: "d".repeat(40),
    constraints: Object.fromEntries(
      Object.keys(manifest.compatibility.constraints).map((k) => [k, false]),
    ),
  };
  return { manifest, artifacts };
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "optio-operation-"));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(directory, { recursive: true, force: true });
  });
  // Only this fixture verifier can be executed by #985 in this process.
  // It checks for a simulated attestation of the exact isolated bytes.
  writeFileSync(
    join(directory, "gh"),
    `#!${process.execPath}
const { readFileSync } = require("node:fs");
const [, , command, verb, subject, flag, bundle] = process.argv;
if (command!=="attestation" || verb!=="verify" || flag!=="--bundle" ||
    !readFileSync(subject).equals(readFileSync(bundle))) process.exit(2);
`,
    { mode: 0o700 },
  );
  process.env.PATH = directory;
  const { manifest, artifacts } = candidate();
  const plan = {
    installationId: uid(),
    operationId: uid(),
    approvalId: uid(),
    actorId: uid(),
    revision: 17,
    baseline: manifest.baseline,
    target: manifest.target,
    baselineDigest: digest("verified enrollment"),
    manifestDigest: digest(bytes(manifest)),
    renderDigest: digest("allowlisted diff"),
    expiresAt: Date.now() + 120_000,
    allowRollback: true,
  };
  const writeProof = () => {
    writeFileSync(join(directory, "optio-update.json"), bytes(manifest));
    writeFileSync(join(directory, "optio-update.sigstore.json"), bytes(manifest));
  };
  writeProof();
  const calls = [];
  let paused = false;
  let fingerprint = approvalFingerprint(plan);
  const live = {
    installationId: plan.installationId,
    revision: 17,
    baselineDigest: plan.baselineDigest,
    renderDigest: plan.renderDigest,
    compatible: true,
  };
  const backup = {
    operationId: plan.operationId,
    checksumVerified: true,
    catalogVerified: true,
    protectedOffCluster: true,
  };
  let receipt = null;
  const ports = {
    enabled: () => true,
    authorized: async (_plan, requested) => requested === fingerprint,
    resolve: async () => ({
      directory,
      target: manifest.target,
      baseline: manifest.baseline,
      artifacts,
    }),
    inspect: async () => live,
    idle: async () => true,
    paused: async () => paused,
    pause: async () => {
      paused = true;
      return true;
    },
    backup: async () => backup,
    apply: async (_attempt, pins, archive) => {
      assert.deepEqual(archive, artifacts.archive);
      assert.deepEqual(pins, {
        api: manifest.images.api.index,
        web: manifest.images.web.index,
        chart: manifest.chart.manifest,
      });
    },
    observe: async () => success,
    verifiedRollback: async () => true,
    rollback: async () => {},
    releaseReceipt: async () => receipt,
    resume: async (_attempt, expected) => {
      receipt = expected;
      paused = false;
      return true;
    },
  };
  const open = () => {
    const runner = openUpdater(
      directory,
      plan.installationId,
      new Proxy(ports, {
        get(target, name) {
          return (...args) => {
            calls.push({ name, fence: args[0]?.fence });
            return target[name](...args);
          };
        },
      }),
    );
    return runner;
  };
  initializeJournal(directory, plan.installationId);
  let runner = open();
  t.after(() => runner.close());
  const advance = async () => (await runner.advance(plan.operationId)).phase;
  return {
    directory,
    plan,
    manifest,
    artifacts,
    writeProof,
    live,
    backup,
    ports,
    calls,
    open,
    count: (name) => calls.filter((c) => c.name === name).length,
    paused: () => paused,
    advance,
    get runner() {
      return runner;
    },
    restart() {
      runner.close();
      runner = open();
    },
    approve() {
      fingerprint = approvalFingerprint(plan);
    },
  };
}

test("one approval binds the exact plan and one enrolled installation", async (t) => {
  const f = fixture(t);
  const { runner, plan, directory } = f;
  assert.throws(() => initializeJournal(directory, plan.installationId));
  assert.throws(() => openUpdater(directory, uid(), f.ports));
  for (const change of [
    { installationId: uid() },
    { operationId: uid() },
    { approvalId: uid() },
    { actorId: uid() },
    { expiresAt: plan.expiresAt + 1 },
    { revision: 18 },
    { baseline: { ...plan.baseline, sha: "c".repeat(40) } },
    { target: { ...plan.target, version: "1.11.0" } },
    { baselineDigest: digest("different") },
    { renderDigest: digest("different") },
    { manifestDigest: digest("different") },
    { allowRollback: false },
  ])
    await assert.rejects(runner.accept({ ...plan, ...change }));
  assert.equal(runner.active(), undefined);
  const [first, second] = await Promise.all([runner.accept(plan), runner.accept(plan)]);
  assert.deepEqual(first, second);
  await assert.rejects(runner.accept({ ...plan, revision: 18 }));
  assert.equal(runner.active(), plan.operationId);
  f.ports.authorized = async () => true;
  await assert.rejects(runner.accept({ ...plan, operationId: uid(), approvalId: uid() }));
  assert.equal(runner.cancel(plan.operationId), true);
  assert.equal(await f.advance(), "cancelled");
  assert.equal(runner.active(), undefined);
  await assert.rejects(runner.accept({ ...plan, operationId: uid() }));
  assert.equal((await runner.accept(plan)).phase, "cancelled");
  assert.equal(f.count("apply"), 0);
});

test("a second runner cannot dispatch, but can cancel during a backup", async (t) => {
  const f = fixture(t);
  await f.runner.accept(f.plan);
  const other = f.open();
  t.after(() => other.close());
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  f.ports.backup = async () => {
    started.resolve();
    return finish.promise;
  };
  const running = f.advance();
  await started.promise;
  assert.equal(f.paused(), true);
  assert.equal(other.status(f.plan.operationId).phase, "backing_up");
  await assert.rejects(other.advance(f.plan.operationId), /locked/);
  assert.equal(other.cancel(f.plan.operationId), true);
  finish.resolve(f.backup);
  assert.equal(await running, "cancelled");
  assert.equal(f.count("apply"), 0);
  assert.equal(f.count("resume"), 1);
  assert.equal(f.paused(), false);
});

test("busy installations wait, then expire without pausing or fetching", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture(t);
  f.ports.idle = async () => false;
  await f.runner.accept(f.plan);
  assert.equal(await f.advance(), "waiting");
  t.mock.timers.tick(120_000);
  assert.equal(await f.advance(), "expired");
  assert.equal(f.count("resolve"), 0);
  assert.equal(f.count("pause"), 0);
  await assert.rejects(f.runner.accept({ ...f.plan, operationId: uid(), approvalId: uid() }));
});

test("disabled checks refuse acceptance and stop waiting work without outbound checks", async (t) => {
  const f = fixture(t);
  f.ports.enabled = () => false;
  await assert.rejects(f.runner.accept(f.plan));
  assert.equal(f.count("authorized"), 0);
  f.ports.enabled = () => true;
  await f.runner.accept(f.plan);
  f.ports.enabled = () => false;
  assert.equal(await f.advance(), "blocked");
  assert.equal(f.count("idle"), 0);
  assert.equal(f.count("resolve"), 0);
});

test("only verified, reviewed and byte-matching releases can reach a pause", async (t) => {
  for (const [label, mutate] of Object.entries({
    unsigned: (f) => writeFileSync(join(f.directory, "optio-update.sigstore.json"), "invalid"),
    manual: (f) => {
      f.manifest.compatibility = JSON.parse(
        readFileSync(new URL("./fixtures/optio-update.json", import.meta.url)),
      ).compatibility;
      f.plan.manifestDigest = digest(bytes(f.manifest));
      f.writeProof();
      f.approve();
    },
    mutated: (f) => {
      f.artifacts.api = Buffer.from("tampered");
    },
    incompatible: (f) => {
      f.live.compatible = false;
    },
    drifted: (f) => {
      f.live.baselineDigest = digest("other settings");
    },
    replaced: (f) => {
      f.live.installationId = uid();
    },
    republished: (f) => {
      f.manifest.compatibility.reviewedCommit = "9".repeat(40);
      f.writeProof();
    },
  }))
    await t.test(label, async (sub) => {
      const f = fixture(sub);
      mutate(f);
      await f.runner.accept(f.plan);
      assert.equal(await f.advance(), "blocked");
      assert.equal(f.count("pause"), 0);
      assert.equal(f.count("apply"), 0);
    });
});

test("recheck the pause, backup, idle state, authority and current render before dispatch", async (t) => {
  for (const [label, mutate] of Object.entries({
    "idle race": (f) => {
      f.ports.idle = async () => !f.paused();
    },
    "no off-cluster copy": (f) => {
      f.backup.protectedOffCluster = false;
    },
    "missing checksum": (f) => {
      f.backup.checksumVerified = false;
    },
    "bad catalog": (f) => {
      f.backup.catalogVerified = false;
    },
    "wrong backup": (f) => {
      f.backup.operationId = uid();
    },
    revoked: (f) => {
      f.ports.backup = async () => {
        f.ports.authorized = async () => false;
        return f.backup;
      };
    },
    released: (f) => {
      f.ports.backup = async () => {
        f.ports.paused = async () => false;
        return f.backup;
      };
    },
    "new revision": (f) => {
      f.ports.backup = async () => {
        f.live.revision++;
        return f.backup;
      };
    },
    "new diff": (f) => {
      f.ports.backup = async () => {
        f.live.renderDigest = digest("drift");
        return f.backup;
      };
    },
  }))
    await t.test(label, async (sub) => {
      const f = fixture(sub);
      mutate(f);
      await f.runner.accept(f.plan);
      assert.equal(await f.advance(), "blocked");
      assert.equal(f.count("apply"), 0);
      assert.equal(f.paused(), false);
      assert.equal(f.count("resume"), 1);
    });
});

test("an actual worker exit leaves durable intent, a later worker observes without reapplying", async (t) => {
  const f = fixture(t);
  await f.runner.accept(f.plan);
  const module = new URL("./update-operation.ts", import.meta.url).href;
  const id = f.plan.operationId;
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { openUpdater } from ${JSON.stringify(module)};
    const input=JSON.parse(process.env.FIXTURE);
    const {directory,plan,live,backup}=input;
    const artifacts=Object.fromEntries(Object.entries(input.artifacts).map(([k,v])=>[k,Buffer.from(v)]));
    const updater=openUpdater(directory,plan.installationId,{
      enabled:()=>true,authorized:async()=>true,
      resolve:async()=>({directory,target:plan.target,baseline:plan.baseline,artifacts}),
      inspect:async()=>live,idle:async()=>true,pause:async()=>true,paused:async()=>true,
      backup:async()=>backup,apply:async()=>process.exit(17),
    });
    await updater.advance(plan.operationId);
  `,
    ],
    {
      env: {
        PATH: f.directory,
        FIXTURE: JSON.stringify({
          directory: f.directory,
          plan: f.plan,
          live: f.live,
          backup: f.backup,
          artifacts: f.artifacts,
        }),
      },
    },
  );
  assert.equal(child.status, 17, child.stderr.toString());
  assert.equal(f.runner.status(id).phase, "applying");
  f.ports.paused = async () => true;
  assert.equal(f.runner.cancel(id), false);
  assert.equal(await f.advance(), "completed");
  assert.equal(f.count("apply"), 0);
  assert.equal(f.calls.find((c) => c.name === "observe").fence, 2);
  assert.equal(f.runner.active(), undefined);
  const db = new DatabaseSync(join(f.directory, "operations.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare("SELECT event FROM events ORDER BY seq")
        .all()
        .map((row) => row.event),
      ["waiting", "pausing", "backing_up", "applying", "resuming", "completed"],
    );
  } finally {
    db.close();
  }
});

test("rollback needs explicit authorization and independent confirmation of the prior revision", async (t) => {
  for (const scenario of ["denied", "unsafe", "unknown", "unhealthy", "success", "uncertain"]) {
    await t.test(scenario, async (sub) => {
      const f = fixture(sub);
      if (scenario === "denied") {
        f.plan.allowRollback = false;
        f.approve();
      }
      f.ports.verifiedRollback = async () => scenario !== "unsafe";
      f.ports.observe = async () => ({
        ...success,
        state: scenario === "unknown" ? "unknown" : "failed",
      });
      await f.runner.accept(f.plan);
      assert.equal(await f.advance(), "verifying");
      if (scenario === "uncertain")
        f.ports.rollback = async () => {
          throw new Error("lost acknowledgement");
        };
      if (["denied", "unsafe", "unknown"].includes(scenario)) {
        assert.equal(await f.advance(), "recovery");
        assert.equal(f.count("rollback"), 0);
      } else {
        assert.equal(await f.advance(), "rolling_back");
        f.restart();
        f.ports.observe = async () => ({
          ...success,
          identity: "rollback",
          postgres: scenario !== "unhealthy",
        });
        assert.equal(await f.advance(), scenario === "unhealthy" ? "recovery" : "rolled_back");
        assert.equal(f.count("rollback"), 1);
      }
      const done = ["success", "uncertain"].includes(scenario);
      assert.equal(await f.advance(), done ? "rolled_back" : "recovery");
      assert.equal(f.count("apply"), 1);
      assert.equal(f.paused(), !done);
      if (!done) assert.equal(f.runner.active(), f.plan.operationId);
    });
  }
});

test("unverified state prevents resumption and even authorized operations cannot overlap recovery", async (t) => {
  const f = fixture(t);
  f.ports.apply = async () => {
    throw new Error("sensitive provider message");
  };
  f.ports.observe = async () => ({ ...success, identity: "unknown" });
  await f.runner.accept(f.plan);
  assert.equal(await f.advance(), "applying");
  f.restart();
  assert.equal(await f.advance(), "recovery");
  assert.equal(await f.advance(), "recovery");
  assert.equal(f.paused(), true);
  assert.equal(f.count("apply"), 1);
  assert.equal(f.count("rollback"), 0);
  f.ports.authorized = async () => true;
  await assert.rejects(f.runner.accept({ ...f.plan, approvalId: uid(), operationId: uid() }));
  assert.ok(
    !readFileSync(join(f.directory, "operations.sqlite")).includes("sensitive provider message"),
  );
});

test("an undelivered resume requires a new observation and status omits private approval fields", async (t) => {
  const f = fixture(t);
  await f.runner.accept(f.plan);
  assert.equal(await f.advance(), "verifying");
  const resume = f.ports.resume;
  f.ports.resume = async () => {
    throw new Error("connection lost");
  };
  assert.equal(await f.advance(), "resuming");
  f.restart();
  f.ports.resume = resume;
  assert.equal(await f.advance(), "completed");
  assert.deepEqual(f.runner.status(f.plan.operationId), {
    operationId: f.plan.operationId,
    phase: "completed",
    from: f.plan.baseline.version,
    to: f.plan.target.version,
    cancellationRequested: false,
  });
  assert.equal(f.count("apply"), 1);
  assert.equal(f.count("resume"), 2);
  assert.equal(f.count("observe"), 2);
});

test("revoked authority or expiration at the final check releases the pause without dispatch", async (t) => {
  for (const expired of [true, false])
    await t.test(expired ? "expired" : "revoked", async (sub) => {
      sub.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const f = fixture(sub);
      await f.runner.accept(f.plan);
      f.ports.authorized = async () => {
        if (f.count("inspect") < 2) return true;
        if (expired) sub.mock.timers.tick(120_000);
        return expired;
      };
      assert.equal(await f.advance(), expired ? "expired" : "blocked");
      assert.equal(f.count("backup"), 1);
      assert.equal(f.count("apply"), 0);
      assert.equal(f.count("resume"), 1);
      assert.equal(f.paused(), false);
    });
});

test("an unverified rollout cannot silently release admission", async (t) => {
  for (const check of ["replicasReady", "api", "web", "postgres", "redis"])
    await t.test(check, async (sub) => {
      const f = fixture(sub);
      f.ports.observe = async () => ({ ...success, [check]: false });
      await f.runner.accept(f.plan);
      assert.equal(await f.advance(), "verifying");
      assert.equal(await f.advance(), "recovery");
      assert.equal(f.paused(), true);
      assert.equal(f.count("rollback"), 0);
      assert.equal(f.count("apply"), 1);
    });
});

for (const result of ["completed", "rolled_back"]) {
  test(`reconcile interrupted admission release for ${result}`, async (t) => {
    const rollback = result === "rolled_back";
    for (const scenario of [
      "healthy",
      "lost ack",
      "missing receipt",
      "wrong operation",
      "wrong plan",
      "wrong outcome",
      "identity changed",
      "unhealthy",
      "observation unavailable",
    ]) {
      await t.test(scenario, async (sub) => {
        const f = fixture(sub);
        await f.runner.accept(f.plan);
        assert.equal(await f.advance(), "verifying");
        if (rollback) {
          f.ports.observe = async () => ({ ...success, state: "failed" });
          assert.equal(await f.advance(), "rolling_back");
        }
        const good = { ...success, identity: rollback ? "rollback" : "target" };
        f.ports.observe = async () => good;
        const release = f.ports.resume;
        let expected;
        const committed = ["lost ack", "missing receipt"].includes(scenario);
        f.ports.resume = async (attempt, receipt) => {
          expected = receipt;
          if (committed) await release(attempt, receipt);
          throw new Error("connection lost");
        };
        assert.equal(await f.advance(), "resuming");
        assert.deepEqual(expected, {
          operationId: f.plan.operationId,
          fingerprint: approvalFingerprint(f.plan),
          result,
        });
        assert.equal(f.paused(), !committed);
        const before = f.count("observe");
        f.restart();
        f.ports.resume = release;
        if (scenario === "missing receipt") f.ports.releaseReceipt = async () => null;
        if (scenario === "wrong operation")
          f.ports.releaseReceipt = async () => ({ ...expected, operationId: uid() });
        if (scenario === "wrong plan")
          f.ports.releaseReceipt = async () => ({
            ...expected,
            fingerprint: digest("another plan"),
          });
        if (scenario === "wrong outcome")
          f.ports.releaseReceipt = async () => ({
            ...expected,
            result: rollback ? "completed" : "rolled_back",
          });
        if (scenario === "identity changed")
          f.ports.observe = async () => ({ ...good, identity: "unknown" });
        if (scenario === "unhealthy") f.ports.observe = async () => ({ ...good, redis: false });
        if (scenario === "observation unavailable")
          f.ports.observe = async () => {
            throw new Error("outage");
          };
        const complete = scenario === "healthy" || scenario === "lost ack";
        assert.equal(await f.advance(), complete ? result : "recovery");
        assert.equal(f.count("releaseReceipt"), 1);
        assert.equal(f.count("resume"), scenario === "healthy" ? 2 : 1);
        assert.equal(f.count("apply"), 1);
        assert.equal(f.count("rollback"), Number(rollback));
        assert.equal(f.paused(), !committed && !complete);
        if (scenario === "lost ack") assert.equal(f.count("observe"), before);
        if (scenario === "healthy") assert.equal(f.count("observe"), before + 1);
      });
    }
  });
}

test("pre-dispatch cleanup retries its scoped cancellation without a rollout check", async (t) => {
  const f = fixture(t);
  await f.runner.accept(f.plan);
  f.ports.backup = async () => {
    f.runner.cancel(f.plan.operationId);
    return f.backup;
  };
  const release = f.ports.resume;
  f.ports.resume = async () => false;
  assert.equal(await f.advance(), "resuming");
  f.restart();
  f.ports.resume = release;
  assert.equal(await f.advance(), "cancelled");
  assert.equal(f.paused(), false);
  assert.equal(f.count("apply"), 0);
  assert.equal(f.count("observe"), 0);
  assert.equal(f.count("releaseReceipt"), 0);
});
