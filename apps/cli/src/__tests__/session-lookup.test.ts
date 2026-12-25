import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  allowlistedSpelling,
  lookupSession,
  openersOfAll,
  registeredClaudePid,
  type LookupOptions,
} from "../local/session-lookup.js";

const CLAUDE_ID = "c1545b8e-d116-4761-8921-38509a508395";
const CODEX_ID = "019b0000-1111-7222-8333-444444444444";
const OLD = new Date("2026-12-01T00:00:00Z");
const NOW = new Date("2026-12-11T00:00:00Z").getTime();

const roots: string[] = [];
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A scratch machine: a home with a repo dir, a Claude config dir and a Codex home. */
function machine() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "optio-claim-")));
  roots.push(root);
  const repo = join(root, "repos", "app");
  mkdirSync(join(repo, "packages", "web"), { recursive: true });
  const outside = join(root, "elsewhere");
  mkdirSync(outside, { recursive: true });
  const claudeDir = join(root, "claude");
  const codexHome = join(root, "codex");
  return { root, repo, outside, claudeDir, codexHome };
}

function writeClaude(claudeDir: string, cwd: string, lines: unknown[], id = CLAUDE_ID): string {
  const project = join(claudeDir, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(project, { recursive: true });
  const path = join(project, `${id}.jsonl`);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  utimesSync(path, OLD, OLD);
  return path;
}

const claudeTurn = (cwd: string, content: unknown, type = "user") => ({
  type,
  uuid: `u-${Math.random()}`,
  timestamp: "2026-12-01T00:00:00.000Z",
  cwd,
  sessionId: CLAUDE_ID,
  message: { role: type, content },
});

function writeCodex(codexHome: string, cwd: string, extra: unknown[] = [], subagent = false) {
  const day = join(codexHome, "sessions", "2025", "12", "05");
  mkdirSync(day, { recursive: true });
  const path = join(day, `rollout-2025-12-05T10-00-00-${CODEX_ID}.jsonl`);
  const meta = {
    timestamp: "2025-12-05T10:00:00.000Z",
    type: "session_meta",
    payload: {
      id: CODEX_ID,
      timestamp: "2025-12-05T10:00:00.000Z",
      cwd,
      ...(subagent ? { parent_thread_id: "019b0000-0000-7000-8000-000000000000" } : {}),
    },
  };
  writeFileSync(path, [meta, ...extra].map((l) => JSON.stringify(l)).join("\n") + "\n");
  utimesSync(path, OLD, OLD);
  return path;
}

const quiet: Partial<LookupOptions> = {
  now: NOW,
  listProcesses: async () => [],
  openersOf: async () => [],
  isAlive: () => false,
};

/**
 * A stand-in for `lsof` on the PATH: like the real one it exits 1 when a file
 * isn't open, warns on stderr about a network volume unless `-w` (or `-t`,
 * which implies it) is given, and always reports a file it can't stat.
 */
function fakeLsof(root: string, extra = "") {
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "lsof"),
    `#!/bin/sh
case " $* " in *" -w "*|*" -t "*) ;; *)
  echo "lsof: WARNING: can't stat() smbfs file system /Volumes/backup" >&2
  echo "      Output information may be incomplete." >&2 ;;
esac
while [ "$1" != "--" ]; do shift; done
shift
for f in "$@"; do
  [ -e "$f" ] || echo "lsof: status error on $f: No such file or directory" >&2
  case "$f" in *held*) printf 'p77\\nf9\\nn%s\\n' "$f" ;; esac
done
${extra}
exit 1
`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

describe("lsof", () => {
  afterEach(() => void vi.unstubAllEnvs());

  it("isn't put off by a warning about a network volume", async () => {
    const m = machine();
    fakeLsof(m.root);
    const held = join(m.root, "held.jsonl");
    const free = join(m.root, "free.jsonl");
    for (const path of [held, free]) writeFileSync(path, "");
    expect(await openersOfAll([held, free])).toEqual(new Map([[held, [77]]]));
    // The claim asks about one file.
    writeCodex(m.codexHome, m.repo);
    const claim = await lookupSession({
      ...quiet,
      openersOf: undefined,
      sessionId: CODEX_ID,
      allowedDirs: [m.repo],
      codexHome: m.codexHome,
    });
    expect(claim.session).toBeDefined();
    expect(claim.session!.live).toBeUndefined();
  });

  it("trusts nothing when a file asked for can't be read, or lsof says anything else", async () => {
    const m = machine();
    const held = join(m.root, "held.jsonl");
    writeFileSync(held, "");
    fakeLsof(m.root);
    await expect(openersOfAll([held, join(m.root, "missing.jsonl")])).rejects.toThrow();
    vi.unstubAllEnvs();
    rmSync(join(m.root, "bin"), { recursive: true });
    fakeLsof(m.root, 'echo "lsof: something else" >&2');
    await expect(openersOfAll([held])).rejects.toThrow();
  });
});

describe("lookupSession", () => {
  it("finds a Claude Code session and opens it in the directory it ran in", async () => {
    const m = machine();
    const cwd = join(m.repo, "packages", "web");
    writeClaude(m.claudeDir, cwd, [
      { type: "mode", mode: "normal", sessionId: CLAUDE_ID },
      claudeTurn(cwd, "Fix the flaky login test"),
      claudeTurn(cwd, [{ type: "text", text: "On it." }], "assistant"),
    ]);
    const result = await lookupSession({
      ...quiet,
      sessionId: CLAUDE_ID.toUpperCase(),
      allowedDirs: [m.repo],
      claudeDir: m.claudeDir,
      codexHome: m.codexHome,
    });
    expect(result.error).toBeUndefined();
    expect(result.session).toMatchObject({
      agent: "claude-code",
      sessionId: CLAUDE_ID,
      cwd,
      dir: cwd,
    });
    expect(result.session).not.toHaveProperty("title");
    expect(result.session?.live).toBeUndefined();
  });

  it("finds a Codex thread when no agent is named, and only Codex when it is", async () => {
    const m = machine();
    writeCodex(m.codexHome, m.repo, [
      { type: "event_msg", payload: { type: "user_message", message: "Bump the API to v2" } },
    ]);
    const base = {
      ...quiet,
      sessionId: CODEX_ID,
      allowedDirs: [m.repo],
      claudeDir: m.claudeDir,
      codexHome: m.codexHome,
    };
    const found = await lookupSession(base);
    expect(found.session).toMatchObject({
      agent: "codex",
      dir: m.repo,
    });
    expect(found.session).not.toHaveProperty("title");
    const wrongAgent = await lookupSession({ ...base, agent: "claude-code" });
    expect(wrongAgent.code).toBe("not_found");
    expect(wrongAgent.error).toMatch(/No Claude Code session/);
  });

  it("refuses a Codex subagent's thread", async () => {
    const m = machine();
    writeCodex(m.codexHome, m.repo, [], true);
    const result = await lookupSession({
      ...quiet,
      sessionId: CODEX_ID,
      allowedDirs: [m.repo],
      codexHome: m.codexHome,
      claudeDir: m.claudeDir,
    });
    expect(result.code).toBe("not_found");
    expect(result.error).toMatch(/subagent/);
  });

  it("says not_found for an unknown or malformed id, never touching paths", async () => {
    const m = machine();
    const opts = {
      ...quiet,
      allowedDirs: [m.repo],
      claudeDir: m.claudeDir,
      codexHome: m.codexHome,
    };
    expect((await lookupSession({ ...opts, sessionId: CLAUDE_ID })).code).toBe("not_found");
    for (const bad of ["../../etc/passwd", `${CLAUDE_ID}/../x`, `${CLAUDE_ID}; rm -rf ~`, ""]) {
      const r = await lookupSession({ ...opts, sessionId: bad });
      expect(r.code).toBe("not_found");
      expect(r.session).toBeUndefined();
    }
  });

  it("names where it ran when that is outside the allowlist, and gives no dir", async () => {
    const m = machine();
    writeClaude(m.claudeDir, m.outside, [claudeTurn(m.outside, "hello")]);
    const result = await lookupSession({
      ...quiet,
      sessionId: CLAUDE_ID,
      allowedDirs: [m.repo],
      claudeDir: m.claudeDir,
    });
    expect(result.code).toBe("outside_allowlist");
    expect(result.session?.cwd).toBe(m.outside);
    expect(result.session?.dir).toBeUndefined();
    expect(result.session).not.toHaveProperty("title");
    expect(result.session?.lastActivityAt).toBeUndefined();
  });

  it("validates every directory in history and uses the latest one", async () => {
    const m = machine();
    writeClaude(m.claudeDir, m.repo, [
      claudeTurn(m.repo, "hello"),
      claudeTurn(m.outside, "private"),
    ]);
    const opts = { ...quiet, sessionId: CLAUDE_ID, allowedDirs: [m.repo], claudeDir: m.claudeDir };
    const denied = await lookupSession(opts);
    expect(denied.code).toBe("outside_allowlist");
    expect(denied.session).not.toHaveProperty("title");
    expect((await lookupSession({ ...opts, allowedDirs: [m.repo, m.outside] })).session?.dir).toBe(
      m.outside,
    );

    const path = writeCodex(m.codexHome, m.repo, [
      { type: "turn_context", payload: { cwd: m.outside } },
    ]);
    const codex = { ...opts, sessionId: CODEX_ID, codexHome: m.codexHome };
    expect((await lookupSession(codex)).code).toBe("outside_allowlist");
    writeFileSync(path, readFileSync(path, "utf8").replace(CODEX_ID, CLAUDE_ID));
    expect((await lookupSession(codex)).code).toBe("not_found");
    writeClaude(m.claudeDir, m.repo, [
      { ...claudeTurn(m.repo, "wrong session"), sessionId: CODEX_ID },
    ]);
    expect((await lookupSession(opts)).code).toBe("not_found");
  });

  it("ignores the claiming CLI's own pasted command and fails closed on process errors", async () => {
    const m = machine();
    writeClaude(m.claudeDir, m.repo, [claudeTurn(m.repo, "hello")]);
    const opts = { ...quiet, sessionId: CLAUDE_ID, allowedDirs: [m.repo], claudeDir: m.claudeDir };
    const claim = await lookupSession({
      ...opts,
      listProcesses: async () => [
        { pid: 23, args: `/bin/node /bin/optio local claim claude --resume ${CLAUDE_ID}` },
      ],
    });
    expect(claim.session?.live).toBeUndefined();
    const failed = async () => {
      throw new Error("timed out");
    };
    expect((await lookupSession({ ...opts, listProcesses: failed })).session?.live).toMatch(
      /could not verify/,
    );
    writeCodex(m.codexHome, m.repo);
    expect(
      (
        await lookupSession({
          ...opts,
          sessionId: CODEX_ID,
          codexHome: m.codexHome,
          openersOf: failed,
        })
      ).session?.live,
    ).toMatch(/could not verify/);
  });

  it("says dir_missing when the directory it ran in is gone", async () => {
    const m = machine();
    const gone = join(m.repo, "deleted-worktree");
    writeClaude(m.claudeDir, gone, [claudeTurn(gone, "hello")]);
    const result = await lookupSession({
      ...quiet,
      sessionId: CLAUDE_ID,
      allowedDirs: [m.repo],
      claudeDir: m.claudeDir,
    });
    expect(result.code).toBe("dir_missing");
  });

  it("ignores a transcript that is a symlink to another file", async () => {
    const m = machine();
    const real = writeClaude(m.claudeDir, m.repo, [claudeTurn(m.repo, "hello")], "x");
    const project = join(m.claudeDir, "projects", "planted");
    mkdirSync(project, { recursive: true });
    symlinkSync(real, join(project, `${CLAUDE_ID}.jsonl`));
    const result = await lookupSession({
      ...quiet,
      sessionId: CLAUDE_ID,
      allowedDirs: [m.repo],
      claudeDir: m.claudeDir,
      codexHome: m.codexHome,
    });
    expect(result.code).toBe("not_found");
  });

  describe("a session still open somewhere", () => {
    it("is live when a running claude registered it", async () => {
      const m = machine();
      writeClaude(m.claudeDir, m.repo, [claudeTurn(m.repo, "hello")]);
      mkdirSync(join(m.claudeDir, "sessions"), { recursive: true });
      writeFileSync(
        join(m.claudeDir, "sessions", "4242.json"),
        JSON.stringify({ pid: 4242, sessionId: CLAUDE_ID, cwd: m.repo }),
      );
      const result = await lookupSession({
        ...quiet,
        isAlive: (pid) => pid === 4242,
        sessionId: CLAUDE_ID,
        allowedDirs: [m.repo],
        claudeDir: m.claudeDir,
      });
      expect(result.session?.live).toMatch(/pid 4242/);
      // A registration whose process is gone says nothing.
      expect(registeredClaudePid(CLAUDE_ID, m.claudeDir, () => false)).toBeNull();
    });

    it("is live when a process's command line resumes it", async () => {
      const m = machine();
      writeClaude(m.claudeDir, m.repo, [claudeTurn(m.repo, "hello")]);
      const result = await lookupSession({
        ...quiet,
        listProcesses: async () => [
          { pid: 7, args: `grep ${CLAUDE_ID} notes.txt` },
          { pid: 8, args: `claude --resume ${CLAUDE_ID}` },
        ],
        sessionId: CLAUDE_ID,
        allowedDirs: [m.repo],
        claudeDir: m.claudeDir,
      });
      expect(result.session?.live).toBe("Claude Code (pid 8) is running this session");
    });

    it("refuses an open rollout including an idle client behind an app server", async () => {
      const m = machine();
      writeCodex(m.codexHome, m.repo);
      const opts = {
        ...quiet,
        sessionId: CODEX_ID,
        allowedDirs: [m.repo],
        codexHome: m.codexHome,
        claudeDir: m.claudeDir,
      };
      const appServer = await lookupSession({
        ...opts,
        openersOf: async () => [{ pid: 9, args: "/x/bin/codex app-server --listen unix://" }],
      });
      expect(appServer.session?.live).toMatch(/pid 9/);
      const tui = await lookupSession({
        ...opts,
        openersOf: async () => [{ pid: 10, args: "codex --yolo" }],
      });
      expect(tui.session?.live).toMatch(/pid 10/);
    });

    it("is live when the transcript was just written", async () => {
      const m = machine();
      const path = writeClaude(m.claudeDir, m.repo, [claudeTurn(m.repo, "hello")]);
      const fresh = new Date(NOW - 5_000);
      utimesSync(path, fresh, fresh);
      const result = await lookupSession({
        ...quiet,
        sessionId: CLAUDE_ID,
        allowedDirs: [m.repo],
        claudeDir: m.claudeDir,
      });
      expect(result.session?.live).toBe("its transcript was written 5s ago");
    });
  });
});

describe("allowlistedSpelling", () => {
  it("spells the dir from the allowlist entry, through symlinks", () => {
    const m = machine();
    const link = join(m.root, "link");
    symlinkSync(m.repo, link);
    expect(allowlistedSpelling(join(m.repo, "packages"), [link])).toBe(`${link}/packages`);
    expect(allowlistedSpelling(m.repo, [`${link}/`])).toBe(link);
    expect(allowlistedSpelling(m.outside, [m.repo])).toBeNull();
    // A sibling that shares a prefix is not inside.
    mkdirSync(`${m.repo}-other`);
    expect(allowlistedSpelling(`${m.repo}-other`, [m.repo])).toBeNull();
  });
});
