import { test } from "node:test";
import assert from "node:assert/strict";
import { surfaces } from "./changed-surfaces.mjs";

const none = { android: false, api: false, e2e: false, images: false, web: false };
const all = { android: true, api: true, e2e: true, images: true, web: true };

test("an unknown change runs every suite", () => {
  assert.deepEqual(surfaces(null), all);
});

test("docs, iOS and the site need none of the slow suites", () => {
  assert.deepEqual(
    surfaces(["docs/tasks.md", "apps/ios/Optio/App.swift", "apps/site/page.tsx"]),
    none,
  );
});

test("each app runs its own suites; API changes also run the browser suite", () => {
  assert.deepEqual(surfaces(["apps/android/app/build.gradle.kts"]), { ...none, android: true });
  assert.deepEqual(surfaces(["apps/web/src/app/page.tsx"]), { ...none, web: true });
  assert.deepEqual(surfaces(["apps/api/src/server.ts"]), {
    ...none,
    api: true,
    e2e: true,
    web: true,
  });
});

test("API unit and integration test files alone reach neither server suite", () => {
  assert.deepEqual(
    surfaces(["apps/api/src/services/a.test.ts", "apps/api/src/services/b.int.test.ts"]),
    { ...none, api: true },
  );
  // With anything else of the API, or anything every suite follows, both run.
  for (const other of ["apps/api/src/services/a.ts", "packages/shared/src/index.ts"])
    assert.deepEqual(
      surfaces(["apps/api/src/services/a.test.ts", other]),
      { ...none, api: true, e2e: true, web: true },
      other,
    );
  // The API's own e2e files run the API e2e suite, not the browser's.
  assert.deepEqual(surfaces(["apps/api/e2e/repo-task.e2e.test.ts"]), {
    ...none,
    api: true,
    e2e: true,
  });
  // A test helper is not a test file: harnesses reach both.
  assert.deepEqual(surfaces(["apps/api/src/test-utils/e2e/api-server.ts"]), {
    ...none,
    api: true,
    e2e: true,
    web: true,
  });
});

test("the agent images build from their own inputs only", () => {
  for (const file of [
    "images/base.Dockerfile",
    "scripts/repo-init.sh",
    "scripts/optio-gh-wrapper",
    "packages/mcp-bridge/src/index.ts",
    "patches/some-package.patch",
  ])
    assert.equal(surfaces([file]).images, true, file);
  // mcp-bridge is also a JS package, so the JS suites run for it too.
  assert.deepEqual(surfaces(["packages/mcp-bridge/src/index.ts"]), {
    ...none,
    api: true,
    e2e: true,
    images: true,
    web: true,
  });
  for (const file of ["pnpm-lock.yaml", "apps/api/src/server.ts", "scripts/test-infra.sh"])
    assert.equal(surfaces([file]).images, false, file);
});

test("shared packages, dependencies, scripts and CI run every JS suite", () => {
  for (const file of [
    "packages/shared/src/index.ts",
    "pnpm-lock.yaml",
    "package.json",
    "scripts/test-infra.sh",
    ".npmrc",
  ])
    assert.deepEqual(surfaces([file]), { ...none, api: true, e2e: true, web: true }, file);
  assert.deepEqual(surfaces([".github/workflows/ci.yml"]), all);
});
