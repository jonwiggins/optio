/** Pod entry point. Keep stdin and exit status owned by the harness. Only its
 * stdout is observed, alongside the session files it identifies. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { findCodexRollout, codexRolloutCwd } from "./codex-sessions.js";
import { findClaudeTranscript, transcriptCwd } from "./transcript-backfill.js";
import { SubagentTracker, subagentFrames } from "./subagent-tracker.js";
import type { SessionSubagent, SubagentBatch } from "@optio/shared";

const [bin, ...args] = process.argv.slice(2);
if (bin !== "claude" && bin !== "codex") throw new Error("Expected claude or codex");
const format = bin === "claude" ? "claude" : "codex";
const proc = spawn(bin, args, { stdio: ["inherit", "pipe", "inherit"] });
const exit = new Promise<number>((resolve) => {
  proc.once("error", () => resolve(127));
  proc.once("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 143)));
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(signal, () => proc.kill(signal));
let root: string | null = null;
let tracker: SubagentTracker | null = null;
const captured = new Set<string>();
const observed = new Map<string, SessionSubagent>();
function emit(batch: SubagentBatch) {
  process.stdout.write(JSON.stringify({ type: "optio.subagent", batch }) + "\n");
}
function poll() {
  if (!root) return;
  try {
    if (!tracker) {
      const path = format === "codex" ? findCodexRollout(root) : findClaudeTranscript(root);
      const cwd = path && (format === "codex" ? codexRolloutCwd(path) : transcriptCwd(path));
      if (!path || !cwd || realpathSync(cwd) !== realpathSync(process.cwd())) return;
      tracker = new SubagentTracker(path, format);
    }
    for (const batch of subagentFrames(tracker.poll())) {
      captured.add(batch.agent.id);
      emit(batch);
    }
  } catch {
    /* Observability must not abort the underlying agent. */
  }
}
// A remote app-server may keep its rollout on another machine. Preserve the
// lifecycle that actually arrived on stdout with unknown usage in that case.
function lifecycle(id: unknown, name: unknown, status: SessionSubagent["status"], at: string) {
  if (typeof id !== "string" || !/^[\w-]{1,120}$/.test(id) || captured.has(id)) return;
  const prior = observed.get(id);
  if (prior && prior.status === status) return;
  const agent: SessionSubagent = {
    id,
    parentId: null,
    runtime: format,
    name: typeof name === "string" ? name.slice(0, 300) : (prior?.name ?? id),
    status,
    startedAt: prior?.startedAt ?? at,
    lastActivityAt: at,
    entryCount: 0,
    toolCalls: 0,
    usage: null,
  };
  observed.set(id, agent);
  emit({ agent, entries: [] });
}
const timer = setInterval(poll, 1500);
timer.unref();
try {
  for await (const line of createInterface({ input: proc.stdout, crlfDelay: Infinity })) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      /* CLI diagnostic */
    }
    if (e?.type === "thread.started") root = e.thread_id;
    if (e?.type === "system" && e.subtype === "init") root = e.session_id;
    const at = new Date().toISOString();
    if (e?.subtype === "task_started" && e.task_type === "local_agent")
      lifecycle(e.task_id, e.description, "running", at);
    if (e?.subtype === "task_notification" && observed.has(e.task_id))
      lifecycle(
        e.task_id,
        null,
        e.status === "completed" ? "completed" : e.status === "failed" ? "failed" : "interrupted",
        at,
      );
    const item = e?.item;
    if (item?.type === "collab_tool_call") {
      if (item.tool === "spawn_agent" && Array.isArray(item.receiver_thread_ids))
        for (const id of item.receiver_thread_ids) lifecycle(id, item.prompt, "running", at);
      for (const [id, state] of Object.entries<{ status?: string }>(item.agents_states ?? {}))
        if (state?.status === "completed" || state?.status === "errored")
          lifecycle(id, null, state.status === "completed" ? "completed" : "failed", at);
    }
    if (e?.type === "turn.completed" || e?.type === "result") poll();
    if (!process.stdout.write(line + "\n")) await once(process.stdout, "drain");
  }
} finally {
  clearInterval(timer);
  poll();
  for (const a of observed.values())
    if (!captured.has(a.id) && a.status === "running")
      lifecycle(a.id, a.name, "unknown", new Date().toISOString());
}
process.exitCode = await exit;
