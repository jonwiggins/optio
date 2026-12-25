import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalServerMessage } from "@optio/shared";
import { afterEach, describe, expect, it } from "vitest";
import { publicRemote, SessionExporter, type ExporterOptions } from "../local/session-export.js";

const ID = "c1545b8e-d116-4761-8921-38509a508395";
const OLD = new Date("2026-12-01T00:00:00Z");
const roots: string[] = [];
const exporters: SessionExporter[] = [];
afterEach(() => {
  for (const e of exporters.splice(0)) e.closeAll();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Request = Extract<LocalServerMessage, { type: "session-export" }>;

/** A scratch machine with one closed Claude Code session in a shared repo. */
function machine(
  over: Partial<ExporterOptions> = {},
  cwd = "repos/app",
  more: Array<[role: string, text: string]> = [],
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "optio-export-")));
  roots.push(root);
  const shared = join(root, "repos", "app");
  const dir = join(root, cwd);
  for (const d of [shared, dir]) mkdirSync(d, { recursive: true });
  const project = join(root, "claude", "projects", "p");
  mkdirSync(join(project, ID, "subagents"), { recursive: true });
  const transcript = join(project, `${ID}.jsonl`);
  const turn = (role: string, content: unknown, i: number) => ({
    type: role,
    uuid: `u-${i}`,
    timestamp: "2026-12-01T00:00:00.000Z",
    cwd: dir,
    sessionId: ID,
    message: { role, content },
  });
  writeFileSync(
    transcript,
    [
      turn("user", "Fix the flaky login test", 1),
      turn("assistant", [{ type: "tool_use", id: "t1", name: "Agent", input: {} }], 2),
      turn("user", [{ type: "tool_result", tool_use_id: "t1", content: "child says hi" }], 3),
      turn("assistant", [{ type: "text", text: "x".repeat(700_000) }], 4),
      ...more.map(([role, text], i) => turn(role, [{ type: "text", text }], 5 + i)),
    ]
      .map((l) => JSON.stringify(l))
      .join("\n") + "\n",
  );
  writeFileSync(join(project, ID, "subagents", "agent-a1.jsonl"), "SUBAGENT ONLY\n");
  utimesSync(transcript, OLD, OLD);
  const policy = { dirs: [shared], available: true };
  const exporter = new SessionExporter({
    claudeDir: join(root, "claude"),
    codexHome: join(root, "codex"),
    now: OLD.getTime() + 3_600_000,
    listProcesses: async () => [],
    openersOf: async () => [],
    isAlive: () => false,
    allowedDirs: () => policy.dirs,
    available: () => policy.available,
    ...over,
  });
  exporters.push(exporter);
  const ask = (op: Request["op"], rest: Partial<Request> = {}) =>
    exporter.answer({ type: "session-export", requestId: "r", op, sessionId: ID, ...rest });
  return { root, dir, shared, transcript, policy, ask };
}

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();

describe("handing a session over", () => {
  it("sends the transcript byte for byte in bounded parts, with its checksum", async () => {
    const m = machine();
    const before = readFileSync(m.transcript);
    const { exportId, info } = await m.ask("open");
    expect(info).toMatchObject({ agent: "claude-code", sessionId: ID, dir: m.dir });
    const parts: Buffer[] = [];
    for (let offset = 0, done = false; !done; offset += parts.at(-1)!.length) {
      const part = await m.ask("read", { exportId, offset });
      expect(part.error).toBeUndefined();
      expect(JSON.stringify(part).length).toBeLessThan(1024 * 1024);
      parts.push(Buffer.from(part.dataB64!, "base64"));
      done = part.done!;
      if (done) expect(part.sha256).toBe(createHash("sha256").update(before).digest("hex"));
    }
    expect(parts.length).toBeGreaterThan(1);
    expect(Buffer.concat(parts).equals(before)).toBe(true);
    expect(before.includes("SUBAGENT ONLY")).toBe(false);
    // The original is as it was.
    expect(readFileSync(m.transcript).equals(before)).toBe(true);

    const history = await m.ask("history", { exportId, offset: 0 });
    expect(history.entries!.map((e) => [e.role, e.kind])).toEqual([
      ["user", "text"],
      ["assistant", "text"],
    ]);
    await m.ask("close", { exportId });
    expect(await m.ask("read", { exportId, offset: 0 })).toMatchObject({ code: "changed" });
  });

  it("keeps every page of the history under the frame limit, however long the texts", async () => {
    const texts = Array.from({ length: 60 }, (_, i): [string, string] => [
      i % 2 ? "assistant" : "user",
      `${i} ` + "\u6f22".repeat(9_000),
    ]);
    const m = machine({}, undefined, texts);
    const { exportId } = await m.ask("open");
    const said: string[] = [];
    for (let done = false; !done;) {
      const page = await m.ask("history", { exportId, offset: said.length });
      expect(page.entries!.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
      said.push(...page.entries!.map((e) => e.text));
      done = page.done!;
    }
    expect(said.slice(2).map((t) => t.split(" ")[0])).toEqual(texts.map((_, i) => String(i)));
  });

  it("describes the checkout without the login in its remote", async () => {
    const m = machine();
    git(m.dir, "init", "-q", "-b", "main");
    git(m.dir, "remote", "add", "origin", "https://someone:sekret@github.com/Acme/App.git");
    writeFileSync(join(m.dir, "a.txt"), "1");
    git(m.dir, "add", ".");
    git(m.dir, "commit", "-qm", "one");
    git(m.dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    let { info } = await m.ask("inspect");
    expect(info).toMatchObject({
      repoUrl: "https://github.com/acme/app",
      branch: "main",
      branchPushed: true,
      commit: git(m.dir, "rev-parse", "HEAD"),
      dirty: false,
      unpushedCommits: 0,
    });
    git(m.dir, "checkout", "-qb", "feat/x");
    git(m.dir, "commit", "-qm", "two", "--allow-empty");
    writeFileSync(join(m.dir, "new.txt"), "2");
    const answer = await m.ask("inspect");
    info = answer.info;
    expect(info).toMatchObject({
      branch: "feat/x",
      branchPushed: false,
      dirty: true,
      unpushedCommits: 1,
    });
    // Nothing of the conversation, and nothing of the login.
    expect(JSON.stringify(answer)).not.toMatch(/flaky|sekret/);
  });

  it("has no checkout to describe outside git", async () => {
    const { info } = await machine().ask("inspect");
    expect(info).toMatchObject({ dirty: null, unpushedCommits: null });
    expect(info!.repoUrl).toBeUndefined();
  });

  it("answers for an unshared or missing folder exactly as for no session", async () => {
    const none = await machine().ask("inspect", {
      sessionId: "11111111-1111-4111-8111-111111111111",
    });
    expect(none.code).toBe("not_found");
    const outside = machine({}, "private/payroll");
    expect(await outside.ask("inspect")).toEqual(none);
    expect(await outside.ask("open")).toEqual(none);
    rmSync(outside.dir, { recursive: true });
    expect(await outside.ask("inspect")).toEqual(none);
    const other = machine();
    other.policy.available = false;
    expect(await other.ask("inspect")).toEqual(none);
  });

  it("stops when the folder is withdrawn or the session changes hands midway", async () => {
    for (const withdraw of [
      (m: ReturnType<typeof machine>) => (m.policy.dirs = []),
      (m: ReturnType<typeof machine>) => (m.policy.available = false),
    ]) {
      const m = machine();
      const { exportId } = await m.ask("open");
      await m.ask("read", { exportId, offset: 0 });
      withdraw(m);
      const part = await m.ask("read", { exportId, offset: 512 * 1024 });
      expect(part).toEqual({ error: expect.any(String), code: "not_found" });
      // And it is over, even if it is shared again.
      m.policy.dirs = [m.shared];
      m.policy.available = true;
      expect((await m.ask("history", { exportId })).code).toBe("changed");
    }
  });

  it("stops when the transcript is written to midway", async () => {
    const m = machine();
    const { exportId } = await m.ask("open");
    appendFileSync(m.transcript, "\n");
    const part = await m.ask("read", { exportId, offset: 0 });
    expect(part.code).toBe("changed");
    expect(part.dataB64).toBeUndefined();
  });

  it("refuses one that is open elsewhere, and one that is too large", async () => {
    const live = machine({ now: OLD.getTime() + 5_000 });
    expect((await live.ask("inspect")).info!.live).toMatch(/written 5s ago/);
    expect(await live.ask("open")).toMatchObject({ code: "session_live" });
    expect(await machine({ maxBytes: 1000 }).ask("inspect")).toMatchObject({ code: "too_large" });
  });
});

describe("publicRemote", () => {
  it.each([
    ["git@github.com:Acme/App.git", "https://github.com/acme/app"],
    ["ssh://git@git.example.com:2222/a/b.git", "https://git.example.com/a/b"],
    ["ssh://me:pw@git.example.com/a/b", "https://git.example.com/a/b"],
    ["https://tok@github.com/a/b", "https://github.com/a/b"],
    ["https://github.com/a/b?token=x", "https://github.com/a/b"],
    [undefined, undefined],
  ])("%s", (url, expected) => expect(publicRemote(url)).toBe(expected));
});
