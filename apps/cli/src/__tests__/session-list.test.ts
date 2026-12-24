import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionLister, type ListOptions } from "../local/session-list.js";
import { lookupSession } from "../local/session-lookup.js";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

const NOW = Date.parse("2026-12-11T00:00:00Z");
const roots: string[] = [];
afterEach(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

const claudeId = (n: number) => `c1545b8e-d116-4761-8921-${String(n).padStart(12, "0")}`;
const codexId = (n: number) => `019b0000-1111-7222-8333-${String(n).padStart(12, "0")}`;

/** A scratch machine sharing `repo`, with a Claude config dir and a Codex home. */
function machine() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "optio-list-")));
  roots.push(root);
  const repo = join(root, "repos", "app");
  mkdirSync(join(repo, "web"), { recursive: true });
  const outside = join(root, "elsewhere");
  mkdirSync(outside);
  const claudeDir = join(root, "claude");
  const codexHome = join(root, "codex");
  const lister = new SessionLister();
  const list = (over: Partial<ListOptions> = {}) =>
    lister.list({
      allowedDirs: [repo],
      titles: true,
      claudeDir,
      codexHome,
      now: NOW,
      listProcesses: async () => [],
      openersOfAll: async () => new Map(),
      isAlive: () => false,
      ...over,
    });
  let age = 0;
  const write = (path: string, records: unknown[]) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
    // Each one older than the last.
    const at = new Date(NOW - ++age * 3_600_000);
    utimesSync(path, at, at);
    return path;
  };
  const claude = (n: number, dirs: string[], extra: unknown[] = [], entrypoint = "cli") =>
    write(join(claudeDir, "projects", "p", `${claudeId(n)}.jsonl`), [
      ...dirs.map((cwd) => ({
        type: "user",
        sessionId: claudeId(n),
        cwd,
        entrypoint,
        gitBranch: "main",
        message: { role: "user", content: "SECRET PROMPT" },
      })),
      ...extra,
    ]);
  const codex = (n: number, dirs: string[], source: unknown = "cli") =>
    write(
      join(codexHome, "sessions/2025/12/05", `rollout-2025-12-05T10-00-00-${codexId(n)}.jsonl`),
      [
        {
          type: "session_meta",
          payload: { id: codexId(n), cwd: dirs[0], source, git: { branch: "fix/login" } },
        },
        { type: "event_msg", payload: { type: "user_message", message: "SECRET PROMPT" } },
        ...dirs.slice(1).map((cwd) => ({ type: "turn_context", payload: { cwd } })),
      ],
    );
  return { root, repo, outside, claudeDir, codexHome, list, claude, codex };
}

const ids = (page: { sessions: Array<{ sessionId: string }> }) =>
  page.sessions.map((s) => s.sessionId);

/** A record that pushes what follows it out of a transcript's head and tail. */
const filler = (n: number) =>
  Array.from({ length: 40 }, () => ({
    type: "assistant",
    sessionId: claudeId(n),
    message: { content: "x".repeat(8000) },
  }));

describe("what is listed", () => {
  it("lists both agents' sessions newest first, with their own titles and never a prompt", async () => {
    const m = machine();
    m.claude(
      1,
      [m.repo],
      [
        { type: "ai-title", aiTitle: "Fix the login test", sessionId: claudeId(1) },
        { type: "last-prompt", lastPrompt: "SECRET PROMPT", sessionId: claudeId(1) },
      ],
    );
    m.codex(2, [m.repo, join(m.repo, "web")]);
    m.claude(3, [m.repo]);
    writeFileSync(
      join(m.codexHome, "session_index.jsonl"),
      `${JSON.stringify({ id: codexId(2), thread_name: "Old name" })}\n` +
        `${JSON.stringify({ id: codexId(2), thread_name: "Bump the API" })}\n`,
    );
    const page = await m.list();
    expect(page).toEqual({
      sessions: [
        {
          agent: "claude-code",
          sessionId: claudeId(1),
          dir: m.repo,
          branch: "main",
          title: "Fix the login test",
          lastActivityAt: "2026-12-10T23:00:00.000Z",
          open: false,
        },
        {
          agent: "codex",
          sessionId: codexId(2),
          dir: join(m.repo, "web"),
          branch: "fix/login",
          title: "Bump the API",
          lastActivityAt: "2026-12-10T22:00:00.000Z",
          open: false,
        },
        {
          agent: "claude-code",
          sessionId: claudeId(3),
          dir: m.repo,
          branch: "main",
          lastActivityAt: "2026-12-10T21:00:00.000Z",
          open: false,
        },
      ],
      nextCursor: null,
      hiddenCount: 0,
      missingCount: 0,
      titlesHidden: false,
    });
    expect(JSON.stringify(page)).not.toContain("SECRET");
  });

  it("prefers a title the person gave over the agent's own", async () => {
    const m = machine();
    m.claude(
      1,
      [m.repo],
      [
        { type: "custom-title", customTitle: "Mine", sessionId: claudeId(1) },
        { type: "ai-title", aiTitle: "Generated", sessionId: claudeId(1) },
      ],
    );
    expect((await m.list()).sessions[0].title).toBe("Mine");
  });

  it("leaves out Codex subagents, and scripted runs unless asked for", async () => {
    const m = machine();
    m.codex(1, [m.repo], { subagent: { thread_spawn: {} } });
    m.codex(2, [m.repo], "exec");
    m.claude(3, [m.repo], [], "sdk-cli");
    m.claude(4, [m.repo]);
    expect(ids(await m.list())).toEqual([claudeId(4)]);
    const all = await m.list({ includeScripted: true });
    expect(all.sessions.map((s) => [s.sessionId, s.scripted])).toEqual([
      [codexId(2), true],
      [claudeId(3), true],
      [claudeId(4), undefined],
    ]);
  });

  it("strips control and direction characters, and bounds a title", async () => {
    const m = machine();
    m.claude(
      1,
      [m.repo],
      [
        {
          type: "ai-title",
          aiTitle: `\u001b[31mred\u202e\n\u0000 ${"é".repeat(5000)}`,
          sessionId: claudeId(1),
        },
      ],
    );
    const title = (await m.list()).sessions[0].title!;
    expect(title.startsWith("[31mred é")).toBe(true);
    expect([...title]).toHaveLength(200);
  });

  it("ignores symlinks, foreign ids and files that aren't transcripts", async () => {
    const m = machine();
    const real = m.claude(1, [m.repo]);
    const project = dirname(real);
    symlinkSync(real, join(project, `${claudeId(2)}.jsonl`));
    symlinkSync(project, join(dirname(project), "linked"));
    writeFileSync(join(project, `${claudeId(3)}.jsonl`), "not json\n");
    writeFileSync(join(project, "notes.jsonl"), "{}\n");
    // Another session's transcript under this id.
    writeFileSync(
      join(project, `${claudeId(4)}.jsonl`),
      `${JSON.stringify({ sessionId: claudeId(9), cwd: m.repo })}\n`,
    );
    expect(ids(await m.list())).toEqual([claudeId(1)]);
  });
});

describe("what stays on the machine", () => {
  it("only counts a session that touched a folder that isn't shared, or is gone", async () => {
    const m = machine();
    m.claude(1, [m.repo]);
    m.claude(2, [m.outside]);
    m.claude(3, [m.repo, m.outside, m.repo]);
    m.codex(4, [m.repo, m.outside]);
    m.claude(5, [join(m.repo, "deleted")]);
    const page = await m.list();
    expect(ids(page)).toEqual([claudeId(1)]);
    expect(page).toMatchObject({ hiddenCount: 3, missingCount: 1 });
    expect(JSON.stringify(page)).not.toContain(m.outside);
  });

  it("finds an unshared folder recorded only in the middle of a long transcript", async () => {
    const m = machine();
    const title = { type: "ai-title", aiTitle: "Private work", sessionId: claudeId(1) };
    const at = (cwd: string) => ({ type: "user", sessionId: claudeId(1), cwd });
    m.claude(1, [m.repo], [...filler(1), at(m.outside), ...filler(1), at(m.repo), title]);
    const page = await m.list();
    expect(page).toMatchObject({ sessions: [], hiddenCount: 1 });
    // The claim refuses it for the same reason.
    const lookup = await lookupSession({
      sessionId: claudeId(1),
      allowedDirs: [m.repo],
      claudeDir: m.claudeDir,
      codexHome: m.codexHome,
    });
    expect(lookup.code).toBe("outside_allowlist");
  });

  it("notices an unshared folder appended after it was listed", async () => {
    const m = machine();
    const path = m.claude(1, [m.repo], filler(1));
    expect(ids(await m.list())).toEqual([claudeId(1)]);
    const more = [{ sessionId: claudeId(1), cwd: m.outside }, ...filler(1)];
    appendFileSync(path, more.map((r) => `${JSON.stringify(r)}\n`).join(""));
    expect(await m.list()).toMatchObject({ sessions: [], hiddenCount: 1 });
  });

  it("reads a transcript that was rewritten from its start again", async () => {
    const m = machine();
    const path = m.claude(1, [m.repo], filler(1));
    await m.list();
    const rewritten = [
      { sessionId: claudeId(1), cwd: m.repo },
      { sessionId: claudeId(1), note: "y".repeat(9000) },
      ...filler(1),
      { sessionId: claudeId(1), cwd: m.outside },
      ...filler(1),
    ];
    writeFileSync(path, rewritten.map((r) => `${JSON.stringify(r)}\n`).join(""));
    expect(await m.list()).toMatchObject({ sessions: [], hiddenCount: 1 });
  });

  it("is not fooled by a folder quoted inside the conversation", async () => {
    const m = machine();
    m.claude(
      1,
      [m.repo],
      [
        {
          type: "user",
          sessionId: claudeId(1),
          cwd: m.repo,
          message: { content: JSON.stringify({ cwd: m.outside }) },
          toolUseResult: { cwd: m.outside },
        },
      ],
    );
    expect(ids(await m.list())).toEqual([claudeId(1)]);
  });

  it("sends no titles when they are off, and doesn't answer a search by one", async () => {
    const m = machine();
    m.claude(1, [m.repo], [{ type: "ai-title", aiTitle: "Payroll", sessionId: claudeId(1) }]);
    const page = await m.list({ titles: false });
    expect(page.titlesHidden).toBe(true);
    expect(page.sessions[0]).not.toHaveProperty("title");
    expect(ids(await m.list({ titles: false, search: "payroll" }))).toEqual([]);
    expect(ids(await m.list({ search: "payroll" }))).toEqual([claudeId(1)]);
  });

  it("doesn't mention another pairing's session, not even in the count", async () => {
    const m = machine();
    m.claude(1, [m.repo]);
    m.claude(2, [m.outside]);
    expect(await m.list({ available: () => false })).toMatchObject({
      sessions: [],
      hiddenCount: 0,
    });
  });
});

describe("open now", () => {
  it("marks a registered Claude and a Codex rollout held open, with the claim's reason", async () => {
    const m = machine();
    m.claude(1, [m.repo]);
    const rollout = m.codex(2, [m.repo]);
    m.codex(3, [m.repo]);
    mkdirSync(join(m.claudeDir, "sessions"));
    writeFileSync(
      join(m.claudeDir, "sessions", "4242.json"),
      JSON.stringify({ pid: 4242, sessionId: claudeId(1) }),
    );
    const { sessions } = await m.list({
      isAlive: () => true,
      openersOfAll: async () => new Map([[rollout, [77]]]),
    });
    expect(sessions.map((s) => [s.open, s.live])).toEqual([
      [true, "Claude Code (pid 4242) has this session open"],
      [true, "Codex (pid 77) has this session open"],
      [false, undefined],
    ]);
  });

  it("says a session can't be resumed yet when it was just written, or can't be checked", async () => {
    const m = machine();
    const path = m.claude(1, [m.repo]);
    utimesSync(path, new Date(NOW - 20_000), new Date(NOW - 20_000));
    expect((await m.list()).sessions[0]).toMatchObject({
      open: false,
      live: "its transcript was written 20s ago",
    });
    const unchecked = await m.list({
      listProcesses: async () => {
        throw new Error("no ps");
      },
    });
    expect(unchecked.sessions[0].live).toMatch(/could not verify/);
  });
});

describe("search and paging", () => {
  it("pages newest first without repeating or skipping", async () => {
    const m = machine();
    for (let i = 1; i <= 5; i++) m.claude(i, [m.repo]);
    const first = await m.list({ limit: 2 });
    const second = await m.list({ limit: 2, cursor: first.nextCursor! });
    const third = await m.list({ limit: 2, cursor: second.nextCursor! });
    expect([first, second, third].flatMap(ids)).toEqual([1, 2, 3, 4, 5].map(claudeId));
    expect(third.nextCursor).toBeNull();
  });

  it("matches every word against title, folder, branch and agent", async () => {
    const m = machine();
    m.claude(
      1,
      [join(m.repo, "web")],
      [{ type: "ai-title", aiTitle: "Fix login", sessionId: claudeId(1) }],
    );
    m.codex(2, [m.repo]);
    expect(ids(await m.list({ search: "LOGIN web" }))).toEqual([claudeId(1)]);
    expect(ids(await m.list({ search: "codex fix/login" }))).toEqual([codexId(2)]);
    expect(ids(await m.list({ agent: "codex" }))).toEqual([codexId(2)]);
    expect(ids(await m.list({ search: "nothing" }))).toEqual([]);
  });

  it("hands back a cursor when the time to read runs out", async () => {
    const m = machine();
    m.claude(1, [m.repo]);
    const none = await m.list({ verifyBudgetMs: -1 });
    expect(none.sessions).toEqual([]);
    expect(ids(await m.list({ cursor: none.nextCursor! }))).toEqual([claudeId(1)]);
  });
});

describe("cost", () => {
  it("doesn't open an unchanged transcript's ends again", async () => {
    const m = machine();
    const outside = m.claude(1, [m.outside]);
    const opens = () =>
      vi.mocked(fsp.open).mock.calls.filter(([p]) => basename(String(p)) === basename(outside))
        .length;
    vi.mocked(fsp.open).mockClear();
    await m.list();
    expect(opens()).toBe(1);
    await m.list();
    expect(opens()).toBe(1);
    const at = new Date(NOW - 1000);
    utimesSync(outside, at, at);
    await m.list();
    expect(opens()).toBe(2);
  });

  it("runs one listing at a time and refuses a pile-up", async () => {
    const m = machine();
    m.claude(1, [m.repo]);
    let running = 0;
    let most = 0;
    const listProcesses = async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return [];
    };
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => m.list({ listProcesses })),
    );
    expect(most).toBe(1);
    expect(results.map((r) => r.status)).toEqual([
      ...Array(4).fill("fulfilled"),
      ...Array(2).fill("rejected"),
    ]);
    expect(ids(await m.list())).toEqual([claudeId(1)]);
  });
});
