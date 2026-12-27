import { describe, it, expect, vi, beforeEach } from "vitest";

const runDaemon = vi.hoisted(() => vi.fn(async (_opts: unknown) => {}));
vi.mock("../local/supervisor.js", () => ({ runDaemon }));

import { createProgram } from "../program.js";

function parse(args: string[]) {
  return createProgram().parseAsync([
    "node",
    "optio",
    "--server",
    "https://optio.example.com",
    "--api-key",
    "optio_pat_test",
    "local",
    "up",
    ...args,
  ]);
}

describe("optio local up", () => {
  beforeEach(() => {
    runDaemon.mockClear();
  });

  // The commands are module singletons. Commander 12 kept their option values between parses
  // (13 and later reset them), so the default case goes first.
  it("passes no extra directories and no name by default", async () => {
    await parse([]);
    expect(runDaemon).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteDirs: true,
        sessionTitles: true,
        dirs: [],
        name: undefined,
      }),
    );
  });

  it("passes --no-session-titles to the daemon", async () => {
    await parse(["--no-session-titles"]);
    expect(runDaemon).toHaveBeenCalledWith(expect.objectContaining({ sessionTitles: false }));
  });

  it("passes every --dir, --name and --no-remote-dirs to the daemon", async () => {
    await parse([
      "--no-remote-dirs",
      "--dir",
      "/home/coder/repo",
      "--dir",
      "/srv/data",
      "--name",
      "alice-fix-login",
    ]);
    expect(runDaemon).toHaveBeenCalledTimes(1);
    expect(runDaemon).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteDirs: false,
        dirs: ["/home/coder/repo", "/srv/data"],
        name: "alice-fix-login",
      }),
    );
  });
});
