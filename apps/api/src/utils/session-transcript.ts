/**
 * A machine's Claude Code or Codex transcript in a session pod, where that
 * CLI resumes it from (docs/optio-local.md, "Move a session to a pod").
 *
 * The transcript is someone else's text. It reaches the pod on stdin only,
 * and where it is written follows from the session's own id and our own
 * constants, never from anything in it.
 */
import { shellQuote, type LocalClaimAgent } from "@optio/shared";

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Both CLIs find a session by the id in its file name, whatever the date Codex files it under. */
export function transcriptPath(agent: LocalClaimAgent, sessionId: string, cwd: string): string {
  if (!SESSION_ID.test(sessionId)) throw new Error("Invalid session id");
  return agent === "codex"
    ? `.codex/sessions/2026/01/01/rollout-2026-01-01T00-00-00-${sessionId}.jsonl`
    : `.claude/projects/${cwd.replace(/[^A-Za-z0-9]/g, "-")}/${sessionId}.jsonl`;
}

/**
 * Each copy is also a file of its own name, the same file by a hard link: a
 * copy that is given up can tell its own transcript from a newer one there.
 */
function copyPath(copyId: string): string {
  if (!SESSION_ID.test(copyId)) throw new Error("Invalid copy id");
  return `.optio-session-copies/${copyId}`;
}

export const TRANSCRIPT_READY = "OPTIO_TRANSCRIPT_READY";

/**
 * `node -e` in the pod: <path under home> <its copy's own path>
 * <size> <agent> <session id> <cwd>,
 * then the transcript and its SHA-256 (hex) on stdin.
 *
 * Checks the copy, then makes it fit the pod. Codex goes back to the
 * directory and the model provider a rollout last recorded, and refuses one
 * the pod doesn't have. Its reasoning items are sealed for the account that
 * made them, and another account's request with them is refused, so they are
 * left out. Claude Code starts where it is started, but would go back into a
 * worktree it had made.
 */
const SEED = String.raw`
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { createHash, randomUUID } = require("node:crypto");
const [file, copy, bytes, agent, id, cwd] = process.argv.slice(1);
const size = Number(bytes), target = path.join(os.homedir(), file), own = path.join(os.homedir(), copy), temp = own + "." + randomUUID();
const fail = (why) => { for (const f of [temp, own]) try { fs.unlinkSync(f); } catch {} console.log("OPTIO_TRANSCRIPT_FAILED " + why); process.exit(1); };
process.on("uncaughtException", () => fail("write"));
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => fail("stopped"));
function fit(line) {
  if (!line.trim()) return line;
  let row;
  try { row = JSON.parse(line); } catch { return line; }
  if (!row || typeof row !== "object") return line;
  if (agent !== "codex") {
    if (row.type === "worktree-state" || row.type === "queue-operation") return null;
    if (typeof row.cwd === "string") row.cwd = cwd;
    return JSON.stringify(row);
  }
  const p = row.payload;
  if (!p || typeof p !== "object") return line;
  if (row.type === "response_item" && p.type === "reasoning") return null;
  if (row.type === "session_meta") {
    if (p.id !== id) fail("id");
    p.cwd = cwd;
    p.model_provider = "openai";
    if (p.runtime_workspace_roots) p.runtime_workspace_roots = [cwd];
  } else if (row.type === "turn_context") {
    p.cwd = cwd;
    if (p.workspace_roots) p.workspace_roots = [cwd];
  } else if (p.type === "thread_settings_applied" && p.thread_settings) {
    p.thread_settings.cwd = cwd;
    p.thread_settings.model_provider_id = "openai";
    p.thread_settings.runtime_workspace_roots = [cwd];
  } else return line;
  return JSON.stringify(row);
}
const parts = [];
let got = 0;
process.stdin.on("end", () => fail("short"));
process.stdin.on("data", (part) => {
  parts.push(part);
  got += part.length;
  if (got < size + 64) return;
  process.stdin.pause();
  process.stdin.removeAllListeners();
  const all = Buffer.concat(parts), raw = all.subarray(0, size);
  if (got !== size + 64 || createHash("sha256").update(raw).digest("hex") !== all.toString("latin1", size))
    fail("checksum");
  const lines = raw.toString("utf8").split("\n").map(fit).filter((l) => l !== null);
  for (const f of [target, own]) fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(own, lines.join("\n"), { mode: 0o600, flag: "wx" });
  fs.linkSync(own, temp);
  fs.renameSync(temp, target);
  // The copies before this one: nothing reads them any more.
  for (const f of fs.readdirSync(path.dirname(own)))
    if (f !== path.basename(own)) fs.rmSync(path.join(path.dirname(own), f), { force: true });
  console.log("${TRANSCRIPT_READY}");
  process.exit(0);
});
`;

export function seedTranscriptCommand(input: {
  agent: LocalClaimAgent;
  sessionId: string;
  copyId: string;
  size: number;
  cwd: string;
}): string[] {
  const { agent, sessionId, copyId, size, cwd } = input;
  return [
    "node",
    "-e",
    SEED,
    "--",
    transcriptPath(agent, sessionId, cwd),
    copyPath(copyId),
    String(size),
    agent,
    sessionId,
    cwd,
  ];
}

/** Everything a copy may have left in the pod, finished or not, and nothing of another copy. */
export function removeTranscriptCommand(input: {
  agent: LocalClaimAgent;
  sessionId: string;
  copyId: string;
  cwd: string;
}): string[] {
  const target = `"$HOME/${transcriptPath(input.agent, input.sessionId, input.cwd)}"`;
  const own = `"$HOME/${copyPath(input.copyId)}"`;
  return [
    "bash",
    "-c",
    `if [ ${target} -ef ${own} ]; then rm -f -- ${target}; fi; rm -f -- ${own} ${own}.*`,
  ];
}

/** What a turn ends with when the conversation isn't in the pod any more. */
export const TRANSCRIPT_LOST =
  "The pod no longer has this conversation. Copy it from the machine again to go on.";

/**
 * Shell lines before a CLI that resumes `sessionId`: the conversation has to
 * be there, or the turn ends with an error the chat shows. Codex also reads
 * it through a home of the turn's own.
 */
export function requireTranscript(
  agent: LocalClaimAgent,
  sessionId: string,
  cwd: string,
): string[] {
  const path = `"$HOME/${transcriptPath(agent, sessionId, cwd)}"`;
  const message = TRANSCRIPT_LOST;
  const event =
    agent === "codex"
      ? { type: "error", message }
      : { type: "result", subtype: "error", is_error: true, result: message };
  return [
    `if [ ! -f ${path} ] || [ -L ${path} ]; then echo ${shellQuote(JSON.stringify(event))}; exit 1; fi`,
    ...(agent === "codex"
      ? [
          `if [ -n "\${CODEX_HOME:-}" ] && [ "$CODEX_HOME" != "$HOME/.codex" ]; then ln -sfn "$HOME/.codex/sessions" "$CODEX_HOME/sessions" || exit 1; fi`,
        ]
      : []),
  ];
}
