import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPooledAgentCommand } from "../services/pooled-agent-command.js";
import {
  removeTranscriptCommand,
  requireTranscript,
  seedTranscriptCommand,
  transcriptPath,
} from "./session-transcript.js";

const ID = "019b0000-1111-7222-8333-444444444444";
const CWD = "/workspace/repo";
const COPY = "aaaaaaaa-1111-4222-8333-444444444444";
const homes: string[] = [];
afterEach(() => {
  for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true });
});

function seed(
  agent: "claude-code" | "codex",
  rows: unknown[],
  tamper?: (sent: Buffer) => Buffer,
  { home = mkdtempSync(join(tmpdir(), "optio-seed-")), copyId = COPY } = {},
) {
  homes.push(home);
  const raw = Buffer.from(
    rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n",
  );
  const [cmd, ...args] = seedTranscriptCommand({
    agent,
    sessionId: ID,
    copyId,
    size: raw.length,
    cwd: CWD,
  });
  const sent = Buffer.concat([raw, Buffer.from(createHash("sha256").update(raw).digest("hex"))]);
  const run = spawnSync(cmd, args, {
    input: tamper ? tamper(sent) : sent,
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  const path = join(home, transcriptPath(agent, ID, CWD));
  const read = () =>
    readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  return { run, home, path, read };
}

function remove(home: string, copyId: string) {
  const [cmd, ...args] = removeTranscriptCommand({
    agent: "claude-code",
    sessionId: ID,
    copyId,
    cwd: CWD,
  });
  execFileSync(cmd, args, { env: { PATH: process.env.PATH, HOME: home } });
}

describe("a machine's transcript in the pod", () => {
  it("makes a Claude Code transcript fit, readable by its owner only", () => {
    const { run, path, read } = seed("claude-code", [
      { type: "user", cwd: "/Users/someone/app", message: { content: "$(touch /tmp/x) `id`" } },
      { type: "worktree-state", worktreeSession: { worktreePath: "/Users/someone/wt" } },
      { type: "assistant", cwd: "/Users/someone/app/web", message: { content: "ok" } },
    ]);
    expect(run.stdout).toBe("OPTIO_TRANSCRIPT_READY\n");
    expect(path).toMatch(/\.claude\/projects\/-workspace-repo\/019b0000[^/]*\.jsonl$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
    expect(read()).toEqual([
      { type: "user", cwd: CWD, message: { content: "$(touch /tmp/x) `id`" } },
      { type: "assistant", cwd: CWD, message: { content: "ok" } },
    ]);
  });

  it("moves every place a Codex rollout keeps its directory and provider", () => {
    const { run, read } = seed("codex", [
      { type: "session_meta", payload: { id: ID, cwd: "/Users/a", model_provider: "corp" } },
      { type: "turn_context", payload: { cwd: "/Users/a", model: "m" } },
      { type: "response_item", payload: { type: "reasoning", encrypted_content: "sealed" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [] } },
      {
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { cwd: "/Users/a", model_provider_id: "corp", keep: 1 },
        },
      },
    ]);
    expect(run.status).toBe(0);
    expect(read()).toEqual([
      { type: "session_meta", payload: { id: ID, cwd: CWD, model_provider: "openai" } },
      { type: "turn_context", payload: { cwd: CWD, model: "m" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [] } },
      {
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: {
            cwd: CWD,
            model_provider_id: "openai",
            keep: 1,
            runtime_workspace_roots: [CWD],
          },
        },
      },
    ]);
  });

  it.each([
    ["damaged", (b: Buffer) => (b.fill("x", 3, 4), b)],
    ["cut short", (b: Buffer) => b.subarray(0, b.length - 10)],
    ["longer than announced", (b: Buffer) => Buffer.concat([b, Buffer.from("more")])],
  ])("leaves nothing behind when the copy is %s", (_, tamper) => {
    const { run, home } = seed("claude-code", [{ type: "user", cwd: "/a" }], tamper);
    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/^OPTIO_TRANSCRIPT_FAILED (checksum|short)\n$/);
    const files = existsSync(home) ? readdirSync(home, { recursive: true }) : [];
    expect(files.filter((f) => !statSync(join(home, String(f))).isDirectory())).toEqual([]);
  });

  it("refuses a rollout that says it is another session", () => {
    const { run, path } = seed("codex", [{ type: "session_meta", payload: { id: "../../x" } }]);
    expect(run.stdout).toBe("OPTIO_TRANSCRIPT_FAILED id\n");
    expect(existsSync(path)).toBe(false);
  });

  it("only takes a session id for a file name", () => {
    expect(() => transcriptPath("codex", "../../etc/passwd", CWD)).toThrow();
    expect(() => transcriptPath("claude-code", `${ID}"; id`, CWD)).toThrow();
  });

  it("removes the copy", () => {
    const { home, path } = seed("claude-code", [{ type: "user" }]);
    const copies = join(home, ".optio-session-copies");
    writeFileSync(join(copies, `${COPY}.partial`), "x");
    remove(home, COPY);
    expect(readdirSync(join(path, ".."))).toEqual([]);
    expect(readdirSync(copies)).toEqual([]);
  });

  it("removes only its own when a newer copy has taken its place", () => {
    const { home } = seed("claude-code", [{ type: "user", n: 1 }]);
    const newer = "bbbbbbbb-1111-4222-8333-444444444444";
    const { read, path } = seed("claude-code", [{ type: "user", n: 2 }], undefined, {
      home,
      copyId: newer,
    });
    // The text of the first is in the pod once at most, wherever it was.
    expect(readdirSync(join(home, ".optio-session-copies"))).toEqual([newer]);
    remove(home, COPY);
    expect(read()).toEqual([{ type: "user", n: 2 }]);
    remove(home, newer);
    expect(existsSync(path)).toBe(false);
  });
});

describe("resuming it", () => {
  const guard = (agent: "claude-code" | "codex", home: string, env = {}) =>
    spawnSync("bash", ["-c", [...requireTranscript(agent, ID, CWD), "echo started"].join("\n")], {
      env: { PATH: process.env.PATH, HOME: home, ...env },
      encoding: "utf8",
    });

  it.each(["claude-code", "codex"] as const)("never starts %s without it", (agent) => {
    const { home, path } = seed(agent, [{ type: "session_meta", payload: { id: ID } }]);
    expect(guard(agent, home).stdout).toBe("started\n");
    rmSync(path);
    const gone = guard(agent, home);
    expect(gone.status).toBe(1);
    expect(JSON.parse(gone.stdout)).toMatchObject({ type: agent === "codex" ? "error" : "result" });
    symlinkSync("/etc/hosts", path);
    expect(guard(agent, home).status).toBe(1);
  });

  it("gives a Codex home of the turn's own the same sessions", () => {
    const { home } = seed("codex", [{ type: "session_meta", payload: { id: ID } }]);
    const own = join(home, "run", "codex");
    mkdirSync(own, { recursive: true });
    expect(guard("codex", home, { CODEX_HOME: own }).status).toBe(0);
    expect(readlinkSync(join(own, "sessions"))).toBe(join(home, ".codex", "sessions"));
  });

  it("passes the session id to each CLI", () => {
    const opts = { maxTurns: 5, label: "x", resume: { sessionId: ID, cwd: CWD } };
    expect(buildPooledAgentCommand("claude-code", {}, opts).join("\n")).toContain(
      `--resume '${ID}'`,
    );
    const codex = buildPooledAgentCommand("codex", { OPTIO_CODEX_MODEL: "m" }, opts);
    expect(codex.at(-1)).toContain(` -m 'm' resume '${ID}' "$OPTIO_PROMPT" --json`);
    const paired = buildPooledAgentCommand("codex", { OPTIO_PAIRED_CODEX: "{}" }, opts);
    expect(paired.at(-1)).toMatch(new RegExp(` -- resume '${ID}' </dev/null$`));
    expect(paired.join("\n").indexOf("ln -sfn")).toBeGreaterThan(0);
  });
});
