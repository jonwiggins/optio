/**
 * The protocol scripts, run for real: start a supervisor with bash, attach
 * with `tail --pid`, deliver stdin over the exec's stdin, close it with the
 * sentinel, read the exit, kill a hanging run, and refuse a stale pid file.
 * Needs GNU coreutils, util-linux (`setsid`) and /proc, so it runs on Linux
 * (CI) and skips on macOS, where the Docker check in docs/plans/scale-out.md
 * covers the same ground.
 */
import { describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RUN_FILES,
  STDIN_CLOSED_MARKER,
  STDIN_DELIVERED_MARKER,
  STDIN_EOF_SENTINEL,
  attachRunScript,
  deliverStdinScript,
  killRunScript,
  parseRunProbe,
  probeRunScript,
  startRunPrelude,
  superviseAgent,
} from "./run-protocol.js";

function hasGnuTools(): boolean {
  if (process.platform !== "linux") return false;
  const tail = spawnSync("tail", ["--version"], { encoding: "utf8" });
  const setsid = spawnSync("setsid", ["--version"], { encoding: "utf8" });
  return tail.status === 0 && /GNU coreutils/.test(tail.stdout) && setsid.status === 0;
}

const describeLinux = hasGnuTools() ? describe : describe.skip;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs a script with bash, feeding `input` on stdin, returning stdout. */
function bash(script: string, input: Buffer | string = ""): string {
  return execFileSync("bash", ["-c", script], {
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** The start script as the runtime runs it: prelude + script, stdin bytes fed. */
function startScript(
  runDir: string,
  agent: string[],
  bytes: Buffer,
  opts = {},
  pre: string[] = [],
) {
  return [
    ...startRunPrelude(bytes.length),
    "set -e",
    ...pre,
    ...superviseAgent(runDir, agent, opts),
  ].join("\n");
}

function start(runDir: string, agent: string[], initialStdin: string, opts = {}): number {
  const bytes = Buffer.from(initialStdin, "utf8");
  const out = bash(startScript(runDir, agent, bytes, opts), bytes);
  const pid = Number(out.match(/__OPTIO_RUN_STARTED__:(\d+)/)?.[1]);
  expect(pid).toBeGreaterThan(0);
  return pid;
}

function deliver(runDir: string, line: string): void {
  const bytes = Buffer.from(`${line}\n`, "utf8");
  const out = bash(deliverStdinScript(runDir, bytes.length), bytes);
  expect(out).toContain(STDIN_DELIVERED_MARKER);
}

/** Runs the attach script, resolving with stdout, stderr once it ends. */
function attach(script: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", reject);
    child.on("close", () => resolve({ stdout, stderr }));
  });
}

const ECHO_AGENT = [
  "n=0",
  `while IFS= read -r l; do n=$((n+1)); printf '{"len":%d,"n":%d}\\n' "\${#l}" "$n"; done`,
  `printf '{"done":true,"n":%d}\\n' "$n"`,
  "exit 7",
];

describeLinux("the run protocol scripts under bash", () => {
  it("starts a detached agent, streams its output, feeds stdin until the sentinel, records its exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    try {
      const pid = start(runDir, ECHO_AGENT, '{"first":true}\n');
      const [filePid, startTime] = readFileSync(join(runDir, RUN_FILES.pid), "utf8")
        .trim()
        .split(" ");
      expect(Number(filePid)).toBe(pid);
      expect(startTime).toMatch(/^\d+$/);

      const attached = attach(attachRunScript(runDir, 0));
      await sleep(300);
      deliver(runDir, '{"msg":"second"}');
      await sleep(300);
      const sentAt = Date.now();
      deliver(runDir, STDIN_EOF_SENTINEL);
      const { stdout, stderr } = await attached;
      // The sentinel closes the agent's stdin at once.
      expect(Date.now() - sentAt).toBeLessThan(3_000);
      expect(stdout).toBe('{"len":14,"n":1}\n{"len":16,"n":2}\n{"done":true,"n":2}\n');
      expect(stderr.trim()).toBe("__OPTIO_RUN_EXIT__:7");
      expect(readFileSync(join(runDir, RUN_FILES.exit), "utf8").trim()).toBe("7");

      // A second attach from an offset replays exactly the rest.
      const offset = stdout.indexOf("\n") + 1;
      const again = await attach(attachRunScript(runDir, offset));
      expect(again.stdout).toBe(stdout.slice(offset));
      expect(again.stderr.trim()).toBe("__OPTIO_RUN_EXIT__:7");

      // Nothing of the run is left running.
      await sleep(1500);
      expect(spawnSync("kill", ["-0", String(pid)]).status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("carries a 300 KB first message and a 200 KB delivered line byte-exact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    try {
      const big = `{"big":"${"x".repeat(300_000)}"}`;
      start(runDir, ECHO_AGENT, `${big}\n`);
      const attached = attach(attachRunScript(runDir, 0));
      await sleep(300);
      const line = `{"d":"${"é".repeat(100_000)}"}`; // 200 KB of UTF-8, 100 K characters
      deliver(runDir, line);
      await sleep(500);
      deliver(runDir, STDIN_EOF_SENTINEL);
      const { stdout, stderr } = await attached;
      expect(stderr.trim()).toBe("__OPTIO_RUN_EXIT__:7");
      expect(stdout).toBe(
        `{"len":${big.length},"n":1}\n{"len":${line.length},"n":2}\n{"done":true,"n":2}\n`,
      );
      expect(readFileSync(join(runDir, RUN_FILES.stdin), "utf8")).toBe(
        `${big}\n${line}\n${STDIN_EOF_SENTINEL}\n`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("rechecks EOF, quiet output, the supervisor and exit before a result stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    const pid = start(runDir, ["echo done", "sleep 300"], "prompt\n");
    try {
      const guard = { outputBytes: 5, quietMs: 120000 };
      const script = killRunScript(runDir, "TERM", pid, guard);
      const stale = () =>
        execFileSync("touch", [
          "-d",
          "5 minutes ago",
          join(runDir, RUN_FILES.output),
          join(runDir, RUN_FILES.stderr),
        ]);
      await sleep(300);
      stale();
      expect(bash(script, "confirm\n")).toBe("ready\n");
      deliver(runDir, STDIN_EOF_SENTINEL);
      expect(bash(script)).toBe("ready\n");
      writeFileSync(join(runDir, RUN_FILES.stdin), `prompt\nfollowup\n${STDIN_EOF_SENTINEL}\n`);
      expect(bash(script, "confirm\n")).toBe("ready\n");
      writeFileSync(join(runDir, RUN_FILES.stdin), `prompt\n${STDIN_EOF_SENTINEL}\n`);
      expect(bash(killRunScript(runDir, "TERM", pid + 1, guard), "confirm\n").trim()).toBe(
        "ready\nnone",
      );
      writeFileSync(join(runDir, RUN_FILES.stderr), "new diagnostic");
      expect(bash(script, "confirm\n")).toBe("ready\n");
      stale();
      writeFileSync(join(runDir, RUN_FILES.exit), "0");
      expect(bash(script, "confirm\n")).toBe("ready\n");
      rmSync(join(runDir, RUN_FILES.exit));
      expect(
        bash(killRunScript(runDir, "TERM", pid, { ...guard, outputBytes: 4 }), "confirm\n"),
      ).toBe("ready\n");
      const attached = attach(attachRunScript(runDir, 0));
      expect(bash(script, "confirm\n").trim()).toBe("ready\nkilled");
      expect((await attached).stderr.trim()).toBe("__OPTIO_RUN_EXIT__:143");
    } finally {
      bash(killRunScript(runDir, "TERM", pid));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("kills a hanging run's whole process group and records 143; a SIGKILLed supervisor is lost", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    try {
      const pid = start(runDir, ["echo '{\"init\":1}'", "sleep 1000"], "");
      const attached = attach(attachRunScript(runDir, 0));
      await sleep(300);
      expect(bash(killRunScript(runDir, "TERM")).trim()).toBe("killed");
      const { stdout, stderr } = await attached;
      expect(stdout).toBe('{"init":1}\n');
      expect(stderr.trim()).toBe("__OPTIO_RUN_EXIT__:143");
      expect(bash(killRunScript(runDir, "TERM")).trim()).toBe("none");
      await sleep(200);
      expect(spawnSync("pgrep", ["-f", "sleep 1000"]).status).not.toBe(0);
      expect(spawnSync("kill", ["-0", String(pid)]).status).not.toBe(0);

      rmSync(runDir, { recursive: true, force: true });
      const pid2 = start(runDir, ["echo '{\"init\":1}'", "sleep 1000"], "");
      execFileSync("kill", ["-KILL", "--", `-${pid2}`]);
      await sleep(300);
      const lost = await attach(attachRunScript(runDir, 0));
      expect(lost.stderr.trim()).toBe("__OPTIO_RUN_LOST__");
      expect(existsSync(join(runDir, RUN_FILES.exit))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("a fresh start in the same run directory stops a previous attempt's supervisor first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    try {
      // An attempt whose starter went away before it was recorded: still alive.
      const stale = start(runDir, ["echo '{\"stale\":1}'", "sleep 1000"], "");
      expect(spawnSync("kill", ["-0", String(stale)]).status).toBe(0);
      // The next attempt stops it (and its agent) before truncating the output.
      const fresh = start(runDir, ECHO_AGENT, "only\n");
      expect(fresh).not.toBe(stale);
      await sleep(200);
      expect(spawnSync("kill", ["-0", String(stale)]).status).not.toBe(0);
      expect(spawnSync("pgrep", ["-f", "sleep 1000"]).status).not.toBe(0);
      const attached = attach(attachRunScript(runDir, 0));
      deliver(runDir, STDIN_EOF_SENTINEL);
      const { stdout, stderr } = await attached;
      // Only the fresh attempt's output: one run directory, one agent.
      expect(stdout).toBe('{"len":4,"n":1}\n{"done":true,"n":1}\n');
      expect(stderr.trim()).toBe("__OPTIO_RUN_EXIT__:7");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("a stale supervisor that ignores TERM is KILLed; a straggler's late writes never reach the new attempt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    try {
      // The agent ignores TERM (so its supervisor's trap waits on it), and
      // leaves a straggler in a session of its own, still holding the
      // output file open, that writes after the next attempt started.
      const stale = start(
        runDir,
        [
          "trap '' TERM",
          `( setsid bash -c 'sleep 7; echo "{\\"straggler\\":1}"' & )`,
          "echo '{\"stale\":1}'",
          "while :; do sleep 0.2; done",
        ],
        "",
      );
      await sleep(300);
      const t0 = Date.now();
      const fresh = start(runDir, ECHO_AGENT, "only\n");
      // TERM did not do it: the start waited its 5 s, then KILLed the group.
      expect(Date.now() - t0).toBeGreaterThanOrEqual(4_500);
      expect(fresh).not.toBe(stale);
      expect(spawnSync("kill", ["-0", String(stale)]).status).not.toBe(0);
      // The straggler (sleep 7 from the stale start) writes now.
      await sleep(Math.max(0, 7_500 - (Date.now() - t0)));
      const attached = attach(attachRunScript(runDir, 0));
      deliver(runDir, STDIN_EOF_SENTINEL);
      const { stdout, stderr } = await attached;
      expect(stdout).toBe('{"len":4,"n":1}\n{"done":true,"n":1}\n');
      expect(stdout).not.toContain("straggler");
      expect(stderr.trim()).toBe("__OPTIO_RUN_EXIT__:7");
      // The moved-aside files are removed in the background.
      await sleep(300);
      expect(readdirSync(dir).filter((f) => f.includes(".prev-"))).toEqual([]);
    } finally {
      spawnSync("pkill", ["-f", "sleep 7"]);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);

  it("a stale supervisor that survives KILL fails the start, touching nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    let stale = 0;
    try {
      stale = start(runDir, ["echo '{\"stale\":1}'", "sleep 1000"], "");
      await sleep(300);
      const before = Object.fromEntries(
        [RUN_FILES.agent, RUN_FILES.output, RUN_FILES.pid, RUN_FILES.stdin].map((f) => [
          f,
          readFileSync(join(runDir, f), "utf8"),
        ]),
      );
      // Signals that never land: `kill` only answers `-0` (the probe).
      const shim = [`kill() { case "$1" in -0) builtin kill "$@";; *) return 0;; esac; }`];
      const bytes = Buffer.from("fresh\n", "utf8");
      const t0 = Date.now();
      const res = spawnSync("bash", ["-c", startScript(runDir, ECHO_AGENT, bytes, {}, shim)], {
        input: bytes,
        encoding: "utf8",
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("would not stop");
      expect(res.stdout).not.toContain("__OPTIO_RUN_STARTED__");
      expect(Date.now() - t0).toBeGreaterThanOrEqual(9_000);
      for (const [f, content] of Object.entries(before)) {
        expect(readFileSync(join(runDir, f), "utf8")).toBe(content);
      }
      expect(readdirSync(dir).filter((f) => f.includes(".prev-"))).toEqual([]);
      expect(spawnSync("kill", ["-0", String(stale)]).status).toBe(0);
    } finally {
      if (stale) spawnSync("kill", ["-KILL", "--", `-${stale}`]);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);

  it("a line delivered after the EOF sentinel is refused: the agent's stdin is closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    try {
      start(runDir, ECHO_AGENT, "first\n");
      const attached = attach(attachRunScript(runDir, 0));
      deliver(runDir, STDIN_EOF_SENTINEL);
      const late = Buffer.from("too late\n", "utf8");
      const out = bash(deliverStdinScript(runDir, late.length), late);
      expect(out.trim()).toBe(STDIN_CLOSED_MARKER);
      expect(readFileSync(join(runDir, RUN_FILES.stdin), "utf8")).not.toContain("too late");
      const { stdout } = await attached;
      expect(stdout).toBe('{"len":5,"n":1}\n{"done":true,"n":1}\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("a pid-scoped kill leaves another attempt's supervisor alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    try {
      const pid = start(runDir, ["echo '{\"init\":1}'", "sleep 1000"], "");
      expect(bash(killRunScript(runDir, "TERM", pid + 1)).trim()).toBe("none");
      expect(spawnSync("kill", ["-0", String(pid)]).status).toBe(0);
      expect(bash(killRunScript(runDir, "TERM", pid)).trim()).toBe("killed");
      const { stderr } = await attach(attachRunScript(runDir, 0));
      expect(stderr.trim()).toBe("__OPTIO_RUN_EXIT__:143");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("a pid file naming a live process with another start time is a dead run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    try {
      start(runDir, ["echo '{\"init\":1}'", "sleep 1000"], "");
      const pid = Number(readFileSync(join(runDir, RUN_FILES.pid), "utf8").split(" ")[0]);
      // Pretend the pid was reused after a pod restart: same pid, other start time.
      writeFileSync(join(runDir, RUN_FILES.pid), `${pid} 1\n`);
      expect(bash(killRunScript(runDir, "TERM")).trim()).toBe("none");
      const lost = await attach(attachRunScript(runDir, 0));
      expect(lost.stdout).toBe('{"init":1}\n');
      expect(lost.stderr.trim()).toBe("__OPTIO_RUN_LOST__");
      // The real process is still there: end it.
      execFileSync("kill", ["-KILL", "--", `-${pid}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  /** One reading of a run's process tree, which must be there. */
  function reading(runDir: string) {
    const probe = parseRunProbe(bash(probeRunScript(runDir)));
    expect(probe).not.toBeNull();
    return probe!;
  }

  /**
   * Readings of `runDir` (and of `beside`, at the same moments) until its
   * tree has used `cpuMs` more CPU, however loaded the machine is: the CPU
   * each used meanwhile, in ms.
   */
  async function cpuUsedUntil(runDir: string, cpuMs: number, beside?: string) {
    const first = { run: reading(runDir), beside: beside ? reading(beside) : null };
    let last = first;
    const used = (from: { cpuTicks: number }, to: { cpuTicks: number; ticksPerSecond: number }) =>
      ((to.cpuTicks - from.cpuTicks) * 1000) / to.ticksPerSecond;
    for (let i = 0; i < 100 && used(first.run, last.run) < cpuMs; i++) {
      await sleep(100);
      last = { run: reading(runDir), beside: beside ? reading(beside) : null };
    }
    expect(last.run.pid).toBe(first.run.pid);
    expect(last.run.startTime).toBe(first.run.startTime);
    expect(last.run.uptimeMs).toBeGreaterThan(first.run.uptimeMs);
    return {
      run: used(first.run, last.run),
      beside: first.beside && last.beside ? used(first.beside, last.beside) : 0,
    };
  }

  it("the probe tells quiet work from a stuck command (issue #1014)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const working = join(dir, "working");
    const stuck = join(dir, "stuck");
    try {
      // Like an agent's tool call: a command in a session of its own, some
      // levels below the agent, that prints nothing while it works.
      const workingPid = start(
        working,
        [
          "echo '{\"init\":1}'",
          `setsid bash -c 'bash -c "while :; do :; done"' & echo $! > "$OPTIO_RUN_DIR/command"; wait`,
        ],
        "",
      );
      // (Not `sleep 1000`: other tests here check that none is left behind.)
      const stuckPid = start(
        stuck,
        [
          "echo '{\"init\":1}'",
          `setsid bash -c 'sleep 300' & echo $! > "$OPTIO_RUN_DIR/command"; wait`,
        ],
        "",
      );
      await sleep(200);
      const probe = reading(working);
      expect(probe).toMatchObject({ pid: workingPid, ticksPerSecond: expect.any(Number) });
      expect(probe.startTime).toBe(
        readFileSync(join(working, RUN_FILES.pid), "utf8").trim().split(" ")[1],
      );
      expect(reading(stuck).pid).toBe(stuckPid);

      // Measured side by side: each run's reading is its own tree's alone.
      const used = await cpuUsedUntil(working, 300, stuck);
      expect(used.run).toBeGreaterThanOrEqual(300);
      expect(used.beside * 4).toBeLessThan(used.run);
    } finally {
      for (const runDir of [working, stuck]) {
        // The command left the supervisor's process group (setsid) and leads
        // its own: end that group, then the supervisor's.
        const command = existsSync(join(runDir, "command"))
          ? readFileSync(join(runDir, "command"), "utf8").trim()
          : "";
        if (/^\d+$/.test(command)) spawnSync("kill", ["-KILL", "--", `-${command}`]);
        bash(killRunScript(runDir, "KILL"));
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("the probe reads a process's name as data, whatever it holds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    // The kernel reports a script by its file name: `pid (a) S 1 (b) R …`.
    const hostile = join(dir, "a) S 1 (b");
    writeFileSync(hostile, "#!/bin/bash\nwhile :; do :; done\n");
    chmodSync(hostile, 0o755);
    try {
      start(runDir, ["echo '{\"init\":1}'", `'${hostile}'`], "");
      await sleep(200);
      expect((await cpuUsedUntil(runDir, 200)).run).toBeGreaterThanOrEqual(200);
    } finally {
      bash(killRunScript(runDir, "KILL"));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("the probe has nothing to say about a run that ended, was lost, or is another attempt's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    try {
      expect(parseRunProbe(bash(probeRunScript(runDir)))).toBeNull();
      start(runDir, ["echo '{\"init\":1}'", "sleep 300"], "");
      const pid = Number(readFileSync(join(runDir, RUN_FILES.pid), "utf8").split(" ")[0]);
      expect(parseRunProbe(bash(probeRunScript(runDir)))!.pid).toBe(pid);
      // A reused pid after a pod restart: same pid, other start time.
      const pidFile = readFileSync(join(runDir, RUN_FILES.pid), "utf8");
      writeFileSync(join(runDir, RUN_FILES.pid), `${pid} 1\n`);
      expect(parseRunProbe(bash(probeRunScript(runDir)))).toBeNull();
      writeFileSync(join(runDir, RUN_FILES.pid), pidFile);
      expect(bash(killRunScript(runDir, "TERM")).trim()).toBe("killed");
      await attach(attachRunScript(runDir, 0));
      expect(parseRunProbe(bash(probeRunScript(runDir)))).toBeNull();
    } finally {
      bash(killRunScript(runDir, "KILL"));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("a zero exit is recorded as 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optio-proto-"));
    const runDir = join(dir, "run");
    try {
      start(runDir, ["cat >/dev/null", "exit 0"], `${STDIN_EOF_SENTINEL}\n`, {
        markEnvReady: true,
      });
      const { stderr } = await attach(attachRunScript(runDir, 0));
      expect(stderr.trim()).toBe("__OPTIO_RUN_EXIT__:0");
      expect(readFileSync(join(runDir, RUN_FILES.exit), "utf8").trim()).toBe("0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
