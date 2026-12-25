/**
 * Embedded in the private run home by the pooled runner. Keep this a standalone
 * .mjs program so the pod needs only stock Node and tmux, not the API package.
 * The runner execs it (rather than starting a background job) so an interrupt
 * or timeout reaches it even when no WebSocket is attached.
 *
 * tmux owns the interactive PTY. Its screen, escape sequences and keystrokes
 * never go to the run log. The only log writer is the allowlist below, reading
 * a fresh per-turn transcript tree and the corresponding Claude hooks.
 */
export function ptySupervisorSource(): string {
  return String.raw`
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const [runtime, turn, script] = process.argv.slice(2);
const codex = runtime === "codex";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const home = codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
const maxTurns = Number(process.env.OPTIO_PTY_MAX_TURNS);
const socket = "optio-agent-" + turn;
const started = Date.now();
const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
let model;
let launched = false;
let finished = false;
let status;
let activity = started;

function emit(type, fields) {
  process.stdout.write(JSON.stringify({ type, ...fields }) + "\n");
}

function state(next) {
  if (next !== status) emit(next);
  status = next;
}

// Status/control events and usage telemetry are not agent progress.
function progress() {
  activity = Date.now();
  state("working");
}

function tmuxStatus(...args) {
  return spawnSync("tmux", ["-L", socket, ...args], {
    stdio: "ignore", timeout: 3000, killSignal: "SIGKILL",
  }).status;
}

function tmux(...args) {
  return tmuxStatus(...args) === 0;
}

function shutdown() {
  // A failed spawn or a timeout is not evidence of a stopped server.
  for (let attempt = 0; attempt < 3; attempt++) {
    const killed = tmux("-N", "kill-server");
    if (tmuxStatus("-N", "has-session") === 1) return killed;
  }
  return false;
}

function finish(ok) {
  if (finished) return;
  finished = true;
  if (launched && !shutdown()) ok = false;
  // Discard the private login as soon as its process ends. The existing
  // run-home sweeper also removes all these files after a crash.
  if (launched && codex) {
    try { fs.unlinkSync(path.join(home, "auth.json")); } catch {}
  }
  process.exitCode = ok ? 0 : 1;
  emit(ok ? "done" : "failed", { ...totals, model });
}

for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"]) {
  process.on(signal, () => finish(false));
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function rememberModel(value) {
  if (typeof value === "string" && /^[a-zA-Z0-9._:/-]{1,120}$/.test(value)) model = value;
}

let lastReply = "";
function reply(text) {
  if (typeof text !== "string" || !text.trim()) return;
  progress();
  lastReply = text;
  emit("text", { text: text.slice(0, 100000) });
}

let pendingQuestion;
let currentTurn;
let turnStarted = false;
let complete = false;
function codexEvent(row) {
  const p = row.payload;
  if (!p) return;
  if (row.type === "turn_context") rememberModel(p.model);
  if (row.type === "response_item") {
    if (["function_call","custom_tool_call","local_shell_call","web_search_call"].includes(p.type)) {
      if (status !== "needs_input") progress();
      emit("tool_use");
      if (["request_user_input","request_user_input_async"].includes(p.name)) {
        pendingQuestion = p.call_id;
        state("needs_input");
      }
    }
    if (["function_call_output","custom_tool_call_output"].includes(p.type)) {
      if (!pendingQuestion || pendingQuestion === p.call_id) {
        pendingQuestion = undefined;
        progress();
      }
      emit("tool_result");
    }
  }
  if (row.type !== "event_msg") return;
  switch (p.type) {
    case "task_started":
      progress();
      turnStarted = true;
      currentTurn = p.turn_id;
      break;
    case "task_complete":
      if (!turnStarted) return;
      if (currentTurn && p.turn_id && p.turn_id !== currentTurn) return;
      if (p.last_agent_message !== lastReply) reply(p.last_agent_message);
      complete = true;
      break;
    case "turn_aborted":
    case "error":
      throw Error();
    case "agent_message":
      reply(p.message);
      break;
    case "item_completed":
      if (p.item?.type === "AgentMessage" && Array.isArray(p.item.content)) {
        reply(p.item.content.filter(b => typeof b.text === "string" &&
          (b.type === "text" || b.type === "Text")).map(b => b.text).join("\n"));
        if (p.item.questions?.length) state("needs_input");
      }
      break;
    case "exec_approval_request":
    case "apply_patch_approval_request":
    case "request_user_input":
      pendingQuestion ??= p.call_id;
      state("needs_input");
      break;
    case "token_count": {
      const usage = p.info?.total_token_usage;
      if (!usage) break;
      const cacheReadTokens = count(usage.cached_input_tokens);
      const cacheWriteTokens = count(usage.cache_write_input_tokens);
      const inputTokens = count(usage.input_tokens) - cacheReadTokens - cacheWriteTokens;
      const outputTokens = count(usage.output_tokens);
      // Token events are cumulative and can repeat on rate-limit refresh.
      if (inputTokens >= totals.inputTokens && outputTokens >= totals.outputTokens)
        Object.assign(totals, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
      break;
    }
  }
}

const assistantIds = new Set();
const billed = new Set();
// The text of the message that would end the turn: empty again once a tool
// call or its result follows, so an earlier reply can't pass for the last one.
let closing = { key: undefined, blocks: [] };
function claudeEvent(row) {
  if (row.isSidechain || !row.message || (row.sessionId && row.sessionId !== rootId)) return;
  if (row.type === "user" || row.type === "assistant") progress();
  if (row.type === "user") closing = { key: undefined, blocks: [] };
  const message = row.message;
  if (row.type === "assistant") {
    if (row.isApiErrorMessage || row.error) throw Error();
    rememberModel(message.model);
    const u = message.usage;
    const key = message.id || row.requestId || row.uuid;
    if (!key) throw Error();
    assistantIds.add(key);
    if (closing.key !== key) closing = { key, blocks: [] };
    if (assistantIds.size > maxTurns) throw Error();
    if (u && !billed.has(key)) {
      billed.add(key);
      totals.inputTokens += count(u.input_tokens);
      totals.outputTokens += count(u.output_tokens);
      totals.cacheReadTokens += count(u.cache_read_input_tokens);
      totals.cacheWriteTokens += count(u.cache_creation_input_tokens);
    }
  }
  if (!Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (row.type === "assistant" && block.type === "text") {
      reply(block.text);
      closing.blocks.push(block.text);
    }
    if (row.type === "assistant" && block.type === "tool_use") {
      closing.blocks = [];
      emit("tool_use");
      if (block.name === "AskUserQuestion") state("needs_input");
    }
    if (row.type === "user" && block.type === "tool_result") emit("tool_result");
  }
}

function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

// Root only. Claude subagents live a level deeper. Codex forked rollouts
// can contain a copy of the parent's entire history, including completion.
function* candidates(dir, depth) {
  if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (depth) {
      if (entry.isDirectory()) yield* candidates(file, depth - 1);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const id = entry.name.slice(-42, -6);
      if (uuid.test(id) && (codex ? entry.name.startsWith("rollout-") : entry.name === turn + ".jsonl"))
        yield { file, id };
    }
  }
}

const open = file => fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
const ignored = new Set();
let transcript;
let rootId;
let fd;
let checkedRoot = false;
const chunk = Buffer.alloc(64 * 1024);
let pending = "";
let skip = false;
let lastRead = started;
const decoder = new TextDecoder();

function readTranscript() {
  if (fd === undefined) {
    const base = path.join(home, codex ? "sessions" : "projects");
    for (const { file, id } of candidates(base, codex ? 3 : 1)) {
      if (ignored.has(file)) continue;
      fd = open(file);
      transcript = file;
      rootId = id;
      break;
    }
    if (fd === undefined) return;
  }
  // Bound work per tick so a noisy agent can't starve cancellation. Never
  // interpret the tail of an oversized record as an independent JSON event.
  for (let i = 0; i < 64; i++) {
    const n = fs.readSync(fd, chunk, 0, chunk.length);
    if (!n) return pending || skip ? "partial" : "end";
    lastRead = Date.now();
    const lines = (pending + decoder.decode(chunk.subarray(0, n), { stream: true })).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (skip) { skip = false; continue; }
      const row = parse(line);
      if (codex && !checkedRoot) {
        const meta = row?.payload;
        if (row?.type !== "session_meta" || (meta?.id ?? meta?.session_id) !== rootId ||
            meta.source?.subagent || meta.parent_thread_id) {
          ignored.add(transcript);
          fs.closeSync(fd);
          fd = undefined;
          pending = "";
          decoder.decode();
          return;
        }
        checkedRoot = true;
        rememberModel(meta.model);
      }
      if (!row) continue;
      if (codex) codexEvent(row);
      else claudeEvent(row);
      if (complete) return;
    }
    if (pending.length > 8 * 1024 * 1024) { pending = ""; skip = true; }
  }
}

// The hook atomically renames the Stop JSON into place. Do not follow a
// transcript path supplied by a hook or accept a different session's Stop.
function stopped(file) {
  if (!assistantIds.size || !fs.existsSync(file)) return false;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) return false;
  const marker = open(file);
  try {
    const body = parse(fs.readFileSync(marker, "utf8"));
    if (body?.hook_event_name !== "Stop" || body.session_id !== rootId || body.transcript_path !== transcript)
      return false;
    return { at: Date.now(), reply: body.last_assistant_message };
  } finally { fs.closeSync(marker); }
}

// Claude can run the Stop hook before it writes its last message to the
// transcript. Wait briefly for the reply the hook names, or it would be lost.
// Only compare the hook's text, never emit it. Returns whether the turn
// succeeded, or undefined to keep reading. The wait counts from the last bytes
// read, so a long transcript can drain, and a CLI that died in the middle of a
// record fails instead of holding the turn.
let ending;
const squash = text => String(text ?? "").replace(/\s+/g, "");
function settle() {
  const at = readTranscript();
  if (!at) return;
  const { blocks } = closing;
  const wanted = squash(ending.reply);
  if (at === "end" && (!wanted || squash(blocks.at(-1)) === wanted || squash(blocks.join("")) === wanted))
    return true;
  if (Date.now() - Math.max(ending.at, lastRead) > 5000) return at === "end";
}

async function run() {
  if (!codex && (!Number.isSafeInteger(maxTurns) || maxTurns < 1)) return finish(false);
  if ((!codex && runtime !== "claude-code") || !uuid.test(turn) ||
      !home?.startsWith("/") || !/^\/[a-zA-Z0-9_./-]+$/.test(script)) return finish(false);
  process.umask(0o077);
  delete process.env.TMUX;
  delete process.env.TMUX_TMPDIR;
  process.env.SHELL = "/bin/bash";
  const stop = process.env.OPTIO_PTY_STOP = path.join(home, "optio-stop");
  const blocked = process.env.OPTIO_PTY_BLOCKED = path.join(home, "optio-blocked");
  if (tmux("-N", "has-session")) return finish(false);
  launched = true;
  if (!tmux("-f", "/dev/null", "new-session", "-d", "-s", "agent", "-x", "100", "-y", "32", script,
    ";", "set", "-g", "status", "off", ";", "set", "-g", "prefix", "None",
    ";", "set", "-g", "prefix2", "None", ";", "set", "-g", "mouse", "off",
    ";", "set", "-g", "update-environment", "", ";", "unbind", "-a")) return finish(false);
  state("working");
  while (!finished) {
    await sleep(300);
    if (finished) return;
    if (Date.now() - started >= 20 * 60_000) return finish(false);
    readTranscript();
    // Stop can already be present while a large tool result is still being
    // read. Require EOF on a read after Stop, including the last reply/usage.
    if (!codex) ending ||= stopped(stop);
    if (complete) return finish(true);
    if (ending) {
      const ok = settle();
      if (ok === undefined) continue;
      return finish(ok);
    }
    if (!tmux("-N", "has-session", "-t", "=agent")) return finish(false);
    if (fs.existsSync(blocked)) {
      fs.unlinkSync(blocked);
      state("needs_input");
    } else if (status === "working") {
      // The native trust/login screen often precedes any transcript.
      if (fd === undefined && Date.now() - started > 10_000) state("needs_input");
      else if (Date.now() - activity > 90_000) state("stalled");
    }
  }
}

try { await run(); } catch { finish(false); }
`.trim();
}
