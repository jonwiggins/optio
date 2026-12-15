// Trusted updater component only. There is deliberately no HTTP, MCP, CLI,
// shell, Kubernetes or Helm adapter in this module. See docs/update-operation.md.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verifyReleaseArtifacts, verifyUpdateManifest } from "./update-manifest.mjs";

type Release = Readonly<{ version: string; sha: string }>;
export type UpdatePlan = Readonly<{
  installationId: string;
  operationId: string;
  approvalId: string;
  actorId: string;
  expiresAt: number;
  revision: number;
  baseline: Release;
  target: Release;
  baselineDigest: string;
  manifestDigest: string;
  renderDigest: string;
  allowRollback: boolean;
}>;

type Attempt = Readonly<{ plan: UpdatePlan; fence: number }>;
type Artifacts = { api: Buffer; web: Buffer; chart: Buffer; archive: Buffer };
type Pins = Readonly<{ chart: string; api: string; web: string }>;
type Receipt = Readonly<{ operationId: string; fingerprint: string; result: Result }>;
type Rollout = {
  identity: "target" | "rollback" | "unknown";
  state: "settled" | "failed" | "unknown";
  replicasReady: boolean;
  api: boolean;
  web: boolean;
  postgres: boolean;
  redis: boolean;
};

// All adapters are trusted, local to the enrolled updater. They must reject
// stale fences, enforce the installation and verify live preconditions at
// mutation time. No adapter implementation or pathname comes from a request.
export interface UpdaterPorts {
  enabled(): boolean;
  authorized(plan: UpdatePlan, fingerprint: string): Promise<boolean>;
  resolve(attempt: Attempt): Promise<{
    directory: string;
    target: Release;
    baseline: Release;
    artifacts: Artifacts;
  }>;
  inspect(
    attempt: Attempt,
    pins: Pins,
    archive: Buffer,
  ): Promise<{
    installationId: string;
    revision: number;
    baselineDigest: string;
    renderDigest: string;
    compatible: boolean;
  }>;
  idle(attempt: Attempt): Promise<boolean>;
  pause(attempt: Attempt): Promise<boolean>;
  paused(attempt: Attempt): Promise<boolean>;
  backup(attempt: Attempt): Promise<{
    operationId: string;
    checksumVerified: boolean;
    catalogVerified: boolean;
    protectedOffCluster: boolean;
  }>;
  apply(attempt: Attempt, pins: Pins, archive: Buffer): Promise<void>;
  observe(attempt: Attempt): Promise<Rollout>;
  verifiedRollback(attempt: Attempt): Promise<boolean>;
  rollback(attempt: Attempt): Promise<void>;
  // Read the durable receipt for this exact operation. Null means no receipt.
  releaseReceipt(attempt: Attempt): Promise<Receipt | null>;
  // Commit receipt + release atomically, conditional on the owning pause and
  // (for completed/rolled_back) the expected revision and current health.
  resume(attempt: Attempt, expected: Receipt): Promise<boolean>;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const pin = /^sha256:(?!0{64}$)[0-9a-f]{64}$/;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const hash = (value: unknown) =>
  "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");

function requireTrue(value: unknown): asserts value {
  if (value !== true) throw new Error("Update precondition failed");
}

function release({ version, sha }: Release): Release {
  requireTrue(
    typeof version === "string" &&
      version.length <= 64 &&
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version),
  );
  requireTrue(typeof sha === "string" && /^(?!0{40}$)[a-f0-9]{40}$/.test(sha));
  return Object.freeze({ version, sha });
}

// A fixed field order and fresh, frozen objects throughout. Never journal a
// raw approval, an extra request field, a credential or an adapter exception.
function normalize(input: UpdatePlan): UpdatePlan {
  const {
    installationId,
    operationId,
    approvalId,
    actorId,
    expiresAt,
    revision,
    baselineDigest,
    manifestDigest,
    renderDigest,
    allowRollback,
  } = input;
  for (const id of [installationId, operationId, approvalId, actorId])
    requireTrue(typeof id === "string" && uuid.test(id));
  for (const digest of [baselineDigest, manifestDigest, renderDigest])
    requireTrue(typeof digest === "string" && pin.test(digest));
  requireTrue(positive(expiresAt) && positive(revision) && typeof allowRollback === "boolean");
  const baseline = release(input.baseline);
  const target = release(input.target);
  return Object.freeze({
    installationId,
    operationId,
    approvalId,
    actorId,
    expiresAt,
    revision,
    baseline,
    target,
    baselineDigest,
    manifestDigest,
    renderDigest,
    allowRollback,
  });
}

export function approvalFingerprint(plan: UpdatePlan) {
  return hash(["optio.update.v1", normalize(plan)]);
}

type Result = "completed" | "rolled_back" | "cancelled" | "expired" | "blocked";
type Phase =
  | "waiting"
  | "pausing"
  | "backing_up"
  | "applying"
  | "verifying"
  | "rolling_back"
  | "resuming"
  | "recovery"
  | Result;
type RecordState = {
  plan: string;
  fingerprint: string;
  phase: Phase;
  result: Result | null;
  active: number;
  cancel: number;
};

function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function checkPrivate(path: string, directory = false) {
  const info = lstatSync(path);
  requireTrue(directory ? info.isDirectory() : info.isFile() && info.nlink === 1);
  requireTrue(info.uid === process.getuid?.() && (info.mode & 0o077) === 0);
}

const journal = "operations.sqlite";
const lock = "runner.sqlite";

// Explicit, one-time initialization by the operator. An absent volume or
// missing journal must never silently recreate the replay protection.
export function initializeJournal(directory: string, installationId: string) {
  checkPrivate(directory, true);
  requireTrue(typeof installationId === "string" && uuid.test(installationId));
  for (const name of [journal, lock]) closeSync(openSync(join(directory, name), "wx", 0o600));
  const db = new DatabaseSync(join(directory, journal));
  try {
    db.exec(`
      CREATE TABLE installation(id TEXT PRIMARY KEY, fence INTEGER NOT NULL) STRICT;
      CREATE TABLE operations(
        id TEXT PRIMARY KEY, approval TEXT NOT NULL UNIQUE, plan TEXT NOT NULL,
        fingerprint TEXT NOT NULL, phase TEXT NOT NULL, result TEXT, active INTEGER NOT NULL,
        cancel INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE UNIQUE INDEX one_active ON operations(active) WHERE active=1;
      CREATE TABLE events(
        seq INTEGER PRIMARY KEY, operation TEXT NOT NULL REFERENCES operations(id),
        at INTEGER NOT NULL, fence INTEGER NOT NULL, event TEXT NOT NULL
      ) STRICT;
    `);
    db.prepare("INSERT INTO installation VALUES (?,0)").run(installationId);
  } finally {
    db.close();
  }
}

function read(db: DatabaseSync, id: string) {
  return db.prepare("SELECT * FROM operations WHERE id=?").get(id) as RecordState | undefined;
}

function event(db: DatabaseSync, id: string, next: string) {
  db.prepare(
    "INSERT INTO events(operation,at,fence,event) SELECT ?,?,fence,? FROM installation",
  ).run(id, Date.now(), next);
}

function transition(db: DatabaseSync, id: string, phase: Phase, result: Result | null = null) {
  db.prepare("UPDATE operations SET phase=?, result=?, active=? WHERE id=?").run(
    phase,
    result,
    phase === result ? 0 : 1,
    id,
  );
  event(db, id, phase);
}

function status(row: RecordState) {
  const plan = normalize(JSON.parse(row.plan));
  requireTrue(approvalFingerprint(plan) === row.fingerprint);
  return {
    operationId: plan.operationId,
    phase: row.phase,
    from: plan.baseline.version,
    to: plan.target.version,
    cancellationRequested: row.cancel === 1,
  };
}

// This process lock covers remote calls. A second process can still read
// status or record cancellation in the journal while the runner is busy.
export function openUpdater(directory: string, installationId: string, ports: UpdaterPorts) {
  checkPrivate(directory, true);
  const connect = (file: string) => {
    const path = join(directory, file);
    checkPrivate(path);
    const connection = new DatabaseSync(path, { timeout: 0 });
    connection.exec("PRAGMA synchronous = FULL");
    return connection;
  };
  const db = connect(journal);
  if (db.prepare("SELECT id FROM installation").get()?.id !== installationId) {
    db.close();
    throw new Error("Journal belongs to a different installation");
  }
  const lookup = (id: string) => {
    const row = read(db, id);
    if (!row) throw new Error("Unknown operation");
    return row;
  };
  const authorize = async (plan: UpdatePlan) => {
    requireTrue(ports.enabled());
    requireTrue(await ports.authorized(plan, approvalFingerprint(plan)));
    requireTrue(ports.enabled());
  };

  return {
    close: () => db.close(),
    status: (id: string) => status(lookup(id)),
    active: () =>
      db.prepare("SELECT id FROM operations WHERE active=1").get()?.id as string | undefined,
    async accept(input: UpdatePlan) {
      const plan = normalize(input);
      const id = plan.operationId;
      requireTrue(plan.installationId === installationId);
      const fingerprint = approvalFingerprint(plan);
      const existing = read(db, id);
      if (existing) {
        requireTrue(existing.fingerprint === fingerprint);
        return status(existing);
      }
      try {
        await authorize(plan);
      } catch {
        throw new Error("Approval unavailable");
      }
      return transaction(db, () => {
        const duplicate = read(db, id);
        if (duplicate) {
          requireTrue(duplicate.fingerprint === fingerprint);
          return status(duplicate);
        }
        const now = Date.now();
        requireTrue(plan.expiresAt > now && plan.expiresAt <= now + 30 * 60_000);
        db.prepare(
          `INSERT INTO operations(id,approval,plan,fingerprint,phase,active)
                    VALUES (?,?,?,?,'waiting',1)`,
        ).run(id, plan.approvalId, JSON.stringify(plan), fingerprint);
        event(db, id, "waiting");
        return status(lookup(id));
      });
    },
    cancel(id: string) {
      return transaction(db, () => {
        const row = lookup(id);
        if (!["waiting", "pausing", "backing_up"].includes(row.phase)) return false;
        if (!row.cancel) {
          db.prepare("UPDATE operations SET cancel=1 WHERE id=?").run(id);
          event(db, id, "cancel_requested");
        }
        return true;
      });
    },
    async advance(id: string) {
      const lease = connect(lock);
      try {
        // Held until close, including across await. A dead worker loses this
        // lock. Never steal it from a stalled or suspended worker.
        lease.exec("BEGIN IMMEDIATE");
        const row = lookup(id);
        if (!row.active || row.phase === "recovery") return status(row);
        const plan = normalize(JSON.parse(row.plan));
        requireTrue(
          plan.installationId === installationId &&
            plan.operationId === id &&
            approvalFingerprint(plan) === row.fingerprint,
        );
        const fence = db
          .prepare("UPDATE installation SET fence=fence+1 RETURNING fence")
          .get()?.fence;
        requireTrue(typeof fence === "number" && positive(fence));
        const attempt = Object.freeze({ plan, fence });
        const save = (phase: Phase, result: Result | null = null) =>
          transaction(db, () => transition(db, id, phase, result));

        const observe = async (rollingBack: boolean) => {
          requireTrue(ports.enabled());
          requireTrue(await ports.paused(attempt));
          requireTrue(ports.enabled());
          const observation = await ports.observe(attempt);
          requireTrue(observation.identity === (rollingBack ? "rollback" : "target"));
          return observation;
        };
        const healthy = (observation: Rollout) =>
          observation.state === "settled" &&
          [
            observation.replicasReady,
            observation.api,
            observation.web,
            observation.postgres,
            observation.redis,
          ].every((check) => check === true);

        // A recorded outcome is only intent. A lost reply can mean the release
        // succeeded OR the old deployment is still paused and has since drifted.
        const finish = async (result: Result) => {
          const phase = lookup(id).phase;
          if (phase === "waiting") return save(result, result);
          const expected = Object.freeze({ operationId: id, fingerprint: row.fingerprint, result });
          if (phase !== "resuming") save("resuming", result);
          else if (result === "completed" || result === "rolled_back") {
            try {
              const receipt = await ports.releaseReceipt(attempt);
              if (receipt !== null) {
                requireTrue(
                  receipt.operationId === id &&
                    receipt.fingerprint === row.fingerprint &&
                    receipt.result === result,
                );
                return save(result, result);
              }
              requireTrue(healthy(await observe(result === "rolled_back")));
            } catch {
              return save("recovery");
            }
          }
          try {
            if ((await ports.resume(attempt, expected)) === true) save(result, result);
          } catch {
            /* Reconcile the release on the next advance. */
          }
        };
        const cancelled = () => lookup(id).cancel === 1;
        const current = () => {
          requireTrue(!cancelled() && Date.now() < plan.expiresAt && ports.enabled() === true);
        };
        const prepare = async () => {
          current();
          await authorize(plan);
          current();
          const { directory, target, baseline, artifacts } = await ports.resolve(attempt);
          current();
          const manifest = verifyUpdateManifest({
            directory,
            target,
            baseline,
            trustedRoot: undefined,
          });
          requireTrue(
            manifest.compatibility.mode === "reviewed" &&
              hash(manifest) === plan.manifestDigest &&
              hash(release(target)) === hash(plan.target) &&
              hash(release(baseline)) === hash(plan.baseline),
          );
          const archive = Buffer.from(artifacts.archive);
          verifyReleaseArtifacts(manifest, { ...artifacts, archive });
          const pins = Object.freeze({
            api: manifest.images.api.index,
            web: manifest.images.web.index,
            chart: manifest.chart.manifest,
          });
          current();
          const live = await ports.inspect(attempt, pins, Buffer.from(archive));
          requireTrue(
            live.compatible === true &&
              live.installationId === installationId &&
              live.revision === plan.revision &&
              live.baselineDigest === plan.baselineDigest &&
              live.renderDigest === plan.renderDigest,
          );
          return { pins, archive };
        };

        const run = async () => {
          if (row.phase === "resuming" && row.result) return finish(row.result);
          if (["applying", "verifying", "rolling_back"].includes(row.phase)) {
            const rollingBack = row.phase === "rolling_back";
            const observation = await observe(rollingBack);
            if (healthy(observation)) return finish(rollingBack ? "rolled_back" : "completed");
            requireTrue(!rollingBack && observation.state === "failed" && plan.allowRollback);
            requireTrue(ports.enabled());
            requireTrue(await ports.verifiedRollback(attempt));
            requireTrue(await ports.paused(attempt));
            requireTrue(ports.enabled());
            save("rolling_back");
            await ports.rollback(attempt);
            return;
          }

          // A crash before dispatch may have left an admission pause or a
          // backup job behind. Reconcile both by operation ID.
          requireTrue(["waiting", "pausing", "backing_up"].includes(row.phase));
          current();
          if (row.phase === "waiting" && (await ports.idle(attempt)) !== true) {
            current();
            return;
          }
          await prepare();
          current();
          if (row.phase === "waiting") save("pausing");
          if (lookup(id).phase === "pausing") {
            current();
            await authorize(plan);
            current();
            requireTrue(await ports.pause(attempt));
            save("backing_up");
          }
          current();
          requireTrue(await ports.paused(attempt));
          requireTrue(await ports.idle(attempt));
          current();
          await authorize(plan);
          current();
          const backup = await ports.backup(attempt);
          requireTrue(
            backup.operationId === id &&
              backup.checksumVerified === true &&
              backup.catalogVerified === true &&
              backup.protectedOffCluster === true,
          );
          const { pins, archive } = await prepare();
          current();
          requireTrue(await ports.paused(attempt));
          requireTrue(await ports.idle(attempt));
          current();
          await authorize(plan);
          // Serialize this final cancellation check with cancel(). Persist
          // intent before *any* dispatch. Never retry a lost acknowledgement.
          transaction(db, () => {
            current();
            transition(db, id, "applying");
          });
          await ports.apply(attempt, pins, archive);
          save("verifying");
        };
        try {
          await run();
        } catch {
          const phase = lookup(id).phase;
          if (["waiting", "pausing", "backing_up"].includes(phase)) {
            await finish(
              cancelled() ? "cancelled" : Date.now() >= plan.expiresAt ? "expired" : "blocked",
            );
          } else if (phase !== "resuming" && phase === row.phase) {
            // An ambiguous initial dispatch stays at its recorded intent for
            // one observation. An ambiguous observation needs an operator.
            save("recovery");
          }
        }
        return status(lookup(id));
      } finally {
        lease.close();
      }
    },
  };
}
