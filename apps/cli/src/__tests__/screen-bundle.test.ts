import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "tsup";
import { ScreenModel } from "../local/screen.js";

/**
 * The screen model as the air-gapped CLI bundle carries it
 * (scripts/build-cli-tarball.sh, which the API image ships): every npm
 * dependency bundled in, so the bundler resolves each package itself — an
 * xterm addon's ESM build (`module`) rather than the CommonJS Node and
 * vitest load. An import that works here under vitest can still fail to
 * bundle (a default import of an ESM-only-named-exports addon did, after
 * xterm 6), so build it the way the script does and run what comes out.
 */
const out = mkdtempSync(join(tmpdir(), "optio-screen-bundle-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

async function sample(Model: typeof ScreenModel): Promise<string> {
  const screen = new Model(20, 4);
  screen.write("hi \u{1F600} there\r\n\x1b[1mbold\x1b[0m");
  await screen.flush();
  const lines = screen.lines().join("\n");
  const snapshot = screen.snapshot(64 * 1024).toString("utf8");
  screen.dispose();
  return `${lines}\n---\n${snapshot}`;
}

describe("ScreenModel in the bundled CLI", () => {
  it("bundles with every dependency inlined and runs as the source does", async () => {
    await build({
      config: false,
      entry: { screen: fileURLToPath(new URL("../local/screen.ts", import.meta.url)) },
      format: "esm",
      target: "node22",
      bundle: true,
      outDir: out,
      dts: false,
      silent: true,
      // The script's options: everything but ws and node-pty bundled, and a
      // `require` for the CommonJS packages.
      external: ["ws", "node-pty"],
      noExternal: [/^(?!ws$|node-pty$)/],
      banner: {
        js: [
          'import { createRequire as __optioCreateRequire } from "node:module";',
          "const require = __optioCreateRequire(import.meta.url);",
        ].join("\n"),
      },
      shims: false,
    });
    const bundled = (await import(pathToFileURL(join(out, "screen.js")).href)) as {
      ScreenModel: typeof ScreenModel;
    };
    const got = await sample(bundled.ScreenModel);
    expect(got).toContain("hi \u{1F600} there");
    expect(got).toBe(await sample(ScreenModel));
  }, 60_000);
});
