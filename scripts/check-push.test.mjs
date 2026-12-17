import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedSince,
  diffBase,
  freePort,
  lightRefOk,
  modeFor,
  plan,
  runChecks,
  verify,
  verifyUpdates,
} from "./check-push.mjs";

function repo(t) {
  const root = mkdtempSync(join(tmpdir(), "optio-push-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  writeFileSync(join(root, "source.txt"), "original\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  return { root, git };
}

test("only a successful check of the current commit authorizes its push", (t) => {
  const { root, git } = repo(t);
  assert.throws(() => verify(root), /No successful/);
  runChecks(root, [[process.execPath, "-e", "process.exit(0)"]], { mode: "heavy" });
  const sha = git("rev-parse", "HEAD");
  assert.doesNotThrow(() =>
    verifyUpdates(root, `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n`),
  );
  git("commit", "--allow-empty", "-qm", "new commit");
  assert.throws(() => verify(root), /changed/);
  runChecks(root, []);
  assert.throws(
    () => verifyUpdates(root, `refs/heads/old ${sha} refs/heads/old ${"0".repeat(40)}\n`),
    /other than/,
  );
});

test("edits and newly introduced source files invalidate verification", (t) => {
  const { root } = repo(t);
  runChecks(root, []);
  writeFileSync(join(root, "source.txt"), "edited\n");
  assert.throws(() => verify(root), /changed/);
  writeFileSync(join(root, "source.txt"), "original\n");
  assert.doesNotThrow(() => verify(root));
  writeFileSync(join(root, "new-source.txt"), "new\n");
  assert.throws(() => verify(root), /changed/);
});

test("a failing recheck revokes an older successful receipt", (t) => {
  const { root } = repo(t);
  runChecks(root, []);
  assert.throws(() => runChecks(root, [[process.execPath, "-e", "process.exit(1)"]]), /failed/);
  assert.throws(() => verify(root), /changed/);
});

test("checks cannot certify source that changes while they run", (t) => {
  const { root } = repo(t);
  assert.throws(
    () =>
      runChecks(root, [
        [process.execPath, "-e", "require('node:fs').writeFileSync('source.txt', 'changed')"],
      ]),
    /Files changed during/,
  );
  assert.throws(() => verify(root), /changed/);
});

test("the base is where the branch left its upstream, else main, and the last commit on it", (t) => {
  const { root, git } = repo(t);
  assert.equal(diffBase(root), null); // one commit, nothing to compare with
  git("branch", "baseline");
  git("branch", "--set-upstream-to=baseline");
  assert.equal(diffBase(root, { workingTree: true }).ref, "HEAD"); // on the base: only the edits
  const first = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-qm", "second");
  assert.equal(diffBase(root).sha, first); // on the base: the last commit
  git("branch", "-f", "baseline", "HEAD");
  mkdirSync(join(root, "apps/android"), { recursive: true });
  writeFileSync(join(root, "apps/android/model.kt"), "model");
  git("add", ".");
  git("commit", "-qm", "model change");
  git("commit", "--allow-empty", "-qm", "another commit");
  const base = diffBase(root);
  assert.equal(base.ref, "@{upstream}");
  assert.deepEqual(changedSince(root, base), ["apps/android/model.kt"]);
  // The working tree adds its edits and new files; the commits alone don't.
  writeFileSync(join(root, "source.txt"), "edited");
  writeFileSync(join(root, "untracked.txt"), "new");
  assert.deepEqual(changedSince(root, base), ["apps/android/model.kt"]);
  assert.deepEqual(changedSince(root, base, { workingTree: true }), [
    "apps/android/model.kt",
    "source.txt",
    "untracked.txt",
  ]);
  assert.equal(changedSince(root, null), null);
});

const Z = "0".repeat(40);
const update = (remoteRef, sha) => `refs/heads/local ${sha} ${remoteRef} ${Z}\n`;

test("the mode follows the flags: light by default, heavy for --main or --heavy, full for --full", () => {
  assert.equal(modeFor([]), "light");
  assert.equal(modeFor(["--plan"]), "light");
  assert.equal(modeFor(["--working-tree"]), "light");
  assert.equal(modeFor(["--main"]), "heavy");
  assert.equal(modeFor(["--heavy", "--plan"]), "heavy");
  assert.equal(modeFor(["--full"]), "full");
  assert.equal(modeFor(["--main", "--full"]), "full");
  assert.ok(lightRefOk("refs/heads/feat/x") && lightRefOk("refs/heads/mainline"));
  assert.ok(!lightRefOk("refs/heads/main") && !lightRefOk("refs/tags/v1.0.0"));
  assert.ok(!lightRefOk("refs/notes/commits") && !lightRefOk(""));
});

test("a light receipt pushes feature branches, never main, tags, or a push that mixes them in", (t) => {
  const { root, git } = repo(t);
  runChecks(root, []);
  const sha = git("rev-parse", "HEAD");
  assert.doesNotThrow(() => verifyUpdates(root, update("refs/heads/feat/a", sha)));
  assert.doesNotThrow(() =>
    verifyUpdates(root, update("refs/heads/feat/a", sha) + update("refs/heads/feat/b", sha)),
  );
  // Deleting main pushes no commit and needs no checks of it.
  assert.doesNotThrow(() => verifyUpdates(root, `(delete) ${Z} refs/heads/main ${sha}\n`));
  assert.throws(
    () => verifyUpdates(root, update("refs/heads/main", sha)),
    /refs\/heads\/main needs the full gate.*check:push --main/s,
  );
  git("tag", "-a", "v1.0.0", "-m", "release");
  const tag = git("rev-parse", "v1.0.0"); // the tag object; the hook peels it to the commit
  assert.throws(
    () => verifyUpdates(root, `refs/tags/v1.0.0 ${tag} refs/tags/v1.0.0 ${Z}\n`),
    /refs\/tags\/v1.0.0 needs the full gate/,
  );
  assert.throws(
    () => verifyUpdates(root, update("refs/heads/feat/a", sha) + update("refs/heads/main", sha)),
    /refs\/heads\/main needs the full gate/,
  );
  // A heavy (or full) receipt covers all of them.
  for (const mode of ["heavy", "full"]) {
    runChecks(root, [], { mode });
    assert.doesNotThrow(() =>
      verifyUpdates(
        root,
        update("refs/heads/feat/a", sha) +
          update("refs/heads/main", sha) +
          `refs/tags/v1.0.0 ${tag} refs/tags/v1.0.0 ${Z}\n`,
      ),
    );
  }
});

test("heavy mode measures from origin/main, so a branch pushed light can't reach main narrowed", (t) => {
  const { root, git } = repo(t);
  const remote = mkdtempSync(join(tmpdir(), "optio-push-remote-"));
  t.after(() => rmSync(remote, { recursive: true, force: true }));
  git("branch", "-M", "main");
  git("init", "-q", "--bare", remote);
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", "main");
  const mainSha = git("rev-parse", "HEAD");
  // 1. An API change on a feature branch, pushed light.
  git("checkout", "-q", "-b", "feat/api");
  mkdirSync(join(root, "apps/api/src"), { recursive: true });
  writeFileSync(join(root, "apps/api/src/x.ts"), "export const x = 1;\n");
  git("add", ".");
  git("commit", "-qm", "api change");
  git("push", "-q", "-u", "origin", "feat/api");
  // 2. One more commit touching only a.txt.
  writeFileSync(join(root, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-qm", "a.txt");
  const head = git("rev-parse", "HEAD");
  // The light base is the upstream (only a.txt); the heavy base is origin/main (the API change too).
  const upstream = diffBase(root);
  assert.equal(upstream.ref, "@{upstream}");
  assert.deepEqual(changedSince(root, upstream), ["a.txt"]);
  const heavyBase = diffBase(root, { refs: ["origin/main", "main"] });
  assert.equal(heavyBase.sha, mainSha);
  const heavyFiles = changedSince(root, heavyBase);
  assert.deepEqual(heavyFiles, ["a.txt", "apps/api/src/x.ts"]);
  const heavy = plan(heavyFiles, { base: heavyBase, heavy: true });
  assert.ok(has(heavy, "@optio/api test:e2e") && has(heavy, "@optio/web test:e2e"));
  assert.ok(has(heavy, "vitest.integration.config.ts"));
  // 3–4. A heavy receipt measured from the upstream (the old bug) can't push main or a tag.
  const toMain = `refs/heads/feat/api ${head} refs/heads/main ${mainSha}\n`;
  git("tag", "-a", "v9.9.9", "-m", "release");
  const tag = `refs/tags/v9.9.9 ${git("rev-parse", "v9.9.9")} refs/tags/v9.9.9 ${Z}\n`;
  runChecks(root, [], { mode: "heavy", base: upstream });
  assert.throws(() => verifyUpdates(root, toMain), /does not cover.*check:push --main/s);
  assert.throws(() => verifyUpdates(root, tag), /does not cover/);
  assert.doesNotThrow(() => verifyUpdates(root, update("refs/heads/feat/api", head)));
  // Measured from origin/main, it covers both.
  runChecks(root, [], { mode: "heavy", base: heavyBase });
  assert.doesNotThrow(() => verifyUpdates(root, toMain + tag));
  // If the remote's main moved past what we fetched, a push of main is refused until refetched.
  const unknown = "1".repeat(40);
  assert.throws(
    () => verifyUpdates(root, `refs/heads/feat/api ${head} refs/heads/main ${unknown}\n`),
    /git fetch origin main/,
  );
  // A heavy receipt with no base field (hand-made or older) covers nothing beyond branches.
  const receipt = git("rev-parse", "--git-path", "optio-push-check.json");
  const { base: _base, ...noBase } = JSON.parse(readFileSync(join(root, receipt), "utf8"));
  writeFileSync(join(root, receipt), JSON.stringify(noBase));
  assert.throws(() => verifyUpdates(root, toMain), /names no base/);
});

test("a receipt from before modes counts as light", (t) => {
  const { root, git } = repo(t);
  runChecks(root, [], { mode: "heavy" });
  const receipt = git("rev-parse", "--git-path", "optio-push-check.json");
  const { mode: _mode, ...old } = JSON.parse(readFileSync(join(root, receipt), "utf8"));
  writeFileSync(join(root, receipt), JSON.stringify(old));
  const sha = git("rev-parse", "HEAD");
  assert.doesNotThrow(() => verifyUpdates(root, update("refs/heads/feat/a", sha)));
  assert.throws(() => verifyUpdates(root, update("refs/heads/main", sha)), /full gate/);
});

const base = { ref: "origin/main", sha: "0123456789abcdef0123456789abcdef01234567" };
const flat = (selection) => selection.groups.flat().map((c) => c.join(" "));
const has = (selection, text) => flat(selection).some((c) => c.includes(text));

test("an unknown change, or --full, runs everything CI runs", () => {
  const all = plan(null);
  assert.ok(has(all, "pnpm format:check"));
  assert.ok(has(all, "pnpm lint"));
  assert.ok(has(all, "pnpm knip"));
  assert.ok(has(all, "pnpm turbo typecheck") && !has(all, "--filter=..."));
  assert.ok(has(all, "pnpm turbo test") && !has(all, "--changed"));
  assert.ok(has(all, "check-swift-types") && has(all, "check-kotlin-types"));
  assert.ok(
    has(all, "security:audit") &&
      has(all, "npm audit --prefix images/pi") &&
      has(all, "audit-openclaw-image.mjs"),
  );
  assert.ok(has(all, "check-android.sh"));
  assert.ok(has(all, "check-infra.sh"));
  assert.ok(has(all, "@optio/api test:coverage") && has(all, "@optio/api test:e2e"));
  assert.ok(has(all, "@optio/web test:e2e"));
  assert.deepEqual(all.skipped, []);
});

test("light mode leaves the server suites to PR CI and keeps everything else", () => {
  const light = plan(null, { heavy: false });
  for (const suite of ["@optio/api test:coverage", "@optio/api test:e2e", "@optio/web test:e2e"])
    assert.ok(!has(light, suite), suite);
  for (const check of [
    "pnpm format:check",
    "pnpm lint",
    "pnpm knip",
    "pnpm turbo typecheck",
    "pnpm turbo test",
    "check-swift-types",
    "security:audit",
    "check-infra.sh",
    "check-android.sh",
  ])
    assert.ok(has(light, check), check);
  assert.deepEqual(light.skipped, [
    "API integration, API e2e, web e2e (light mode: left to PR CI; pnpm check:push --main runs them here)",
  ]);
  // Narrowed the same way: only the server suites the change reaches are named.
  const api = plan(["apps/api/src/a.test.ts"], { base, heavy: false });
  assert.ok(!has(api, "vitest.integration.config.ts"));
  assert.ok(api.skipped.some((s) => s.startsWith("API integration (light mode")));
  assert.ok(api.skipped.includes("API e2e (only API test files changed)"));
  const docs = plan(["README.md"], { base, heavy: false });
  assert.ok(!docs.skipped.some((s) => s.includes("light mode")));
});

test("heavy mode reads the e2e and web surfaces: API test files alone reach no server", () => {
  const tests = plan(["apps/api/src/services/a.test.ts", "apps/api/src/b.int.test.ts"], { base });
  assert.ok(has(tests, "vitest.integration.config.ts"));
  assert.ok(!has(tests, "test:e2e"));
  assert.ok(tests.skipped.includes("API e2e (only API test files changed)"));
  assert.ok(tests.skipped.some((s) => s.startsWith("web e2e")));
  // The API's own e2e files run its e2e suite, not the browser's.
  const e2e = plan(["apps/api/e2e/repo-task.e2e.test.ts"], { base });
  assert.ok(has(e2e, "@optio/api test:e2e"));
  assert.ok(!has(e2e, "@optio/web"));
});

test("a docs change formats that file and type-checks what reaches it, nothing more", (t) => {
  const { root } = repo(t);
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs/tasks.md"), "# Tasks");
  const docs = plan(["docs/tasks.md", "docs/gone.md"], { base, root });
  assert.ok(has(docs, "prettier --check --ignore-unknown docs/tasks.md"));
  assert.ok(!has(docs, "docs/gone.md")); // deleted: nothing to format
  assert.ok(has(docs, "pnpm lint")); // whole repository, every time: cached and quick
  assert.ok(!has(docs, "pnpm knip")); // a document can't make an export unused
  assert.ok(has(docs, `pnpm turbo typecheck --filter=...[${base.sha}]`));
  assert.ok(
    has(
      docs,
      `pnpm turbo test --filter=...[${base.sha}] -- --changed ${base.sha} --passWithNoTests --coverage.enabled=false`,
    ),
  );
  for (const suite of [
    "format:check",
    "check-swift",
    "audit",
    "check-android",
    "check-infra",
    "@optio/api",
    "@optio/web",
  ])
    assert.ok(!has(docs, suite), suite);
  assert.equal(docs.skipped.length, 7);
});

test("an API service change narrows the integration tier and runs both server tiers", () => {
  const api = plan(["apps/api/src/services/task-service.ts"], { base });
  assert.ok(
    has(
      api,
      `vitest run --config vitest.integration.config.ts --changed ${base.sha} --passWithNoTests`,
    ),
  );
  assert.ok(!has(api, "test:coverage"));
  assert.ok(has(api, "@optio/api test:e2e") && has(api, "@optio/web test:e2e"));
  assert.ok(!has(api, "check-android") && !has(api, "check-swift") && !has(api, "audit"));
  assert.ok(has(api, "pnpm knip")); // a source change can leave an export unused anywhere
  assert.ok(has(plan(["apps/cli/package.json"], { base }), "pnpm knip")); // or a dependency
  // knip resolves imports through each workspace's tsconfig paths; .jsx is a source file too.
  assert.ok(has(plan(["apps/web/tsconfig.test.json"], { base }), "pnpm knip"));
  assert.ok(has(plan(["apps/site/src/x.jsx"], { base }), "pnpm knip"));
  assert.ok(!has(plan(["apps/web/public/favicon.svg"], { base }), "pnpm knip"));
});

test("the browser suite runs on the ports the gate picked", async () => {
  const web = plan(["apps/web/src/app/page.tsx"], { base, webPorts: { api: 40001, web: 40002 } });
  assert.ok(
    has(
      web,
      "env OPTIO_E2E_API_PORT=40001 OPTIO_E2E_WEB_PORT=40002 pnpm --filter @optio/web test:e2e",
    ),
  );
  assert.ok(!has(plan(["apps/web/src/app/page.tsx"], { base }), "OPTIO_E2E"));
  const port = await freePort();
  assert.ok(Number.isInteger(port) && port > 1024);
});

test("a change to API test files alone reaches no server", () => {
  const tests = plan(
    ["apps/api/src/services/task-service.test.ts", "apps/api/src/db/x.int.test.ts"],
    { base },
  );
  assert.ok(has(tests, "--changed")); // the changed tests themselves run
  assert.ok(!has(tests, "@optio/api test:e2e") && !has(tests, "@optio/web test:e2e"));
  const withWeb = plan(["apps/api/src/a.test.ts", "apps/web/src/app/page.tsx"], { base });
  assert.ok(has(withWeb, "@optio/web test:e2e") && !has(withWeb, "@optio/api test:e2e"));
});

test("migrations, harnesses and dependency changes run the whole API tier", () => {
  for (const file of [
    "apps/api/src/db/migrations/1_x.sql",
    "apps/api/src/test-utils/e2e/setup.ts",
    "apps/api/vitest.config.ts",
  ]) {
    const wide = plan([file], { base });
    assert.ok(has(wide, "@optio/api test:coverage") && has(wide, "@optio/api test:e2e"), file);
    assert.ok(has(wide, "--filter=..."), file); // other packages still narrow
  }
  const lock = plan(["pnpm-lock.yaml"], { base });
  assert.ok(has(lock, "pnpm format:check") && has(lock, "security:audit"));
  assert.ok(
    has(lock, "pnpm turbo typecheck") && !has(lock, "--filter=...") && !has(lock, "--changed"),
  );
  assert.ok(
    has(lock, "@optio/api test:coverage") &&
      has(lock, "@optio/api test:e2e") &&
      has(lock, "@optio/web test:e2e"),
  );
});

test("shared types regenerate the Swift and Kotlin models; the gate always tests itself", () => {
  const shared = plan(["packages/shared/src/types/task.ts"], { base });
  assert.ok(has(shared, "check-swift-types") && has(shared, "check-kotlin-types"));
  assert.ok(has(shared, "--changed")); // vitest follows the import into the package source
  assert.ok(has(shared, "@optio/api test:e2e"));
  assert.ok(
    has(shared, "node --test scripts/check-push.test.mjs scripts/changed-surfaces.test.mjs"),
  );
  const scripts = plan(["scripts/test-infra.sh"], { base });
  assert.ok(has(scripts, "bash scripts/check-infra.sh")); // a shell script: the infra lint
  assert.ok(
    has(scripts, "node --test scripts/check-push.test.mjs scripts/changed-surfaces.test.mjs"),
  );
  assert.ok(!has(scripts, "scripts/offline")); // those need the self-hosting toolchain: CI's job
});
