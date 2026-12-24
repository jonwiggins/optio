import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { LocalTranscriptEntry, SessionSubagent, SubagentBatch } from "@optio/shared";
import { LOCAL_TRANSCRIPT_MAX_ENTRIES } from "@optio/shared";
import { codexTurnSignal, entriesFromCodexLine } from "./codex-transcript.js";
import { findCodexRollout, firstLine } from "./codex-sessions.js";
import { JsonlTail } from "./jsonl-tail.js";
import { entriesFromLine, type TranscriptFormat } from "./transcript-tracker.js";
import { parseTranscriptLine, UsageTracker } from "./usage-tracker.js";

interface Child {
  agent: SessionSubagent;
  path: string | null;
  tail?: JsonlTail;
  seen: Set<string>;
  /** Reading the part of a fork's transcript that was copied from its parent. */
  inherited: boolean;
  lastSnapshot: string;
  requests: boolean;
  parentTool?: string;
}

function parse(line: string | null) {
  try {
    return line && JSON.parse(line);
  } catch {
    return null;
  }
}

function date(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
}

const threadId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** One reader per parent transcript. Only provider-linked children can contribute rows. */
export class SubagentTracker {
  private children = new Map<string, Child>();
  private usage = new UsageTracker();
  private rootTail: JsonlTail;
  private rootId: string | null;
  /** Responses the parent's Claude transcript already bills. */
  private rootBilled = new Set<string>();
  private toolOwners = new Map<string, string>();
  constructor(
    private root: string,
    private format: TranscriptFormat,
    private codexHome?: string,
  ) {
    this.rootTail = new JsonlTail(root);
    this.rootId =
      format === "claude" ? basename(root, ".jsonl") : parse(firstLine(root))?.payload?.id;
  }

  private child(id: string, parentId: string | null, at: string | null): Child {
    let child = this.children.get(id);
    if (!child) {
      child = {
        agent: {
          id,
          parentId,
          runtime: this.format,
          name: id,
          status: "unknown",
          startedAt: at,
          lastActivityAt: at,
          entryCount: 0,
          toolCalls: 0,
          usage: null,
        },
        path: null,
        inherited: false,
        requests: false,
        seen: new Set(),
        lastSnapshot: "",
      };
      this.children.set(id, child);
    }
    return child;
  }

  private codexChildren(event: any, parent: string) {
    if (event.type !== "event_msg") return;
    const payload = event.payload;
    if (payload?.thread_id && payload.thread_id !== parent) return;
    const item = payload?.item;
    let ids: unknown[] = [];
    if (item?.type === "SubAgentActivity") ids = [item.agent_thread_id];
    else if (item?.type === "CollabAgentToolCall" && item.tool === "spawn_agent")
      ids = Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [];
    else if (payload?.type === "collab_agent_spawn_end") ids = [payload.new_thread_id];
    for (const id of ids) {
      if (typeof id !== "string" || !threadId.test(id) || id === this.rootId) continue;
      const at = date(event.timestamp);
      const child = this.child(id, parent === this.rootId ? null : parent, at);
      if (typeof item?.agent_path === "string") child.agent.name = item.agent_path;
      if (item?.kind === "started") child.agent.status = "running";
      if (item?.kind === "completed") child.agent.status = "completed";
      if (at) child.agent.lastActivityAt = at;
    }
  }

  private claudeFiles(rootId: string) {
    for (const child of this.children.values()) child.path = null;
    const dir = join(dirname(this.root), rootId, "subagents");
    try {
      // Only regular files inside this session's own directory. A transcript's
      // output_file or a symlink must never select a file on the host.
      if (realpathSync(dir) !== join(realpathSync(dirname(this.root)), rootId, "subagents")) return;
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        const match = /^agent-([\w-]{1,120})\.jsonl$/.exec(file.name);
        if (!match || !file.isFile()) continue;
        const child = this.child(match[1], null, null);
        child.path = join(dir, file.name);
        const metaPath = child.path.slice(0, -6) + ".meta.json";
        try {
          const stat = lstatSync(metaPath);
          if (!stat.isFile() || stat.size > 64 * 1024) continue;
          const meta = parse(readFileSync(metaPath, "utf8"));
          if (typeof meta?.description === "string")
            child.agent.name = meta.description.slice(0, 300);
          else if (typeof meta?.agentType === "string") child.agent.name = meta.agentType;
          if (typeof meta?.toolUseId === "string") child.parentTool = meta.toolUseId;
          if (
            meta?.finished === true &&
            child.agent.status !== "failed" &&
            child.agent.status !== "interrupted"
          )
            child.agent.status = "completed";
          else if (meta?.finished === false) child.agent.status = "running";
        } catch {
          /* Metadata is optional on older Claude versions. */
        }
      }
    } catch {
      /* The session may not have launched a child yet. */
    }
  }

  private claudeResult(event: any) {
    const result = event.toolUseResult;
    if (!result || typeof result.agentId !== "string") return;
    const child = this.children.get(result.agentId);
    if (!child) return;
    if (["completed", "failed", "interrupted"].includes(result.status))
      child.agent.status = result.status;
  }

  poll(): SubagentBatch[] {
    // Codex creates the rollout before its first complete metadata line.
    this.rootId ??= parse(firstLine(this.root))?.payload?.id;
    const rootId = this.rootId;
    if (!rootId) return [];
    if (this.format === "claude") this.claudeFiles(rootId);
    this.rootTail.readNew((line) => {
      const event = parse(line);
      if (!event) return;
      if (this.format === "codex") this.codexChildren(event, rootId);
      else {
        this.claudeResult(event);
        const billed = parseTranscriptLine(line);
        if (billed) this.rootBilled.add(billed.key);
      }
    });
    const appended = new Map<string, LocalTranscriptEntry[]>();
    for (const child of this.children.values()) {
      const { agent } = child;
      if (!child.path && this.format === "codex") {
        const path = findCodexRollout(agent.id, this.codexHome, true);
        const meta = path && parse(firstLine(path))?.payload;
        const spawn = meta?.source?.subagent?.thread_spawn;
        if (
          path &&
          meta?.id === agent.id &&
          (spawn?.parent_thread_id ?? meta.parent_thread_id) === (agent.parentId ?? this.rootId)
        ) {
          child.path = path;
          if (typeof spawn?.agent_path === "string") agent.name = spawn.agent_path;
        }
      }
      const entries: LocalTranscriptEntry[] = [];
      if (child.path) {
        child.tail ??= new JsonlTail(child.path, true);
        child.tail.readNew((line) => this.line(child, line, entries));
      }
      if (entries.length) appended.set(agent.id, entries);
    }
    const batches: SubagentBatch[] = [];
    for (const child of this.children.values()) {
      const agent = child.agent;
      if (child.parentTool) agent.parentId = this.toolOwners.get(child.parentTool) ?? null;
      const entries = appended.get(agent.id) ?? [];
      const snapshot = JSON.stringify(agent);
      if (snapshot !== child.lastSnapshot || entries.length) {
        child.lastSnapshot = snapshot;
        batches.push({ agent: { ...agent }, entries });
      }
    }
    return batches;
  }

  private line(child: Child, line: string, entries: LocalTranscriptEntry[]) {
    const e = parse(line);
    if (!e) return;
    const { agent } = child;
    let billed = true;
    if (this.format === "claude") {
      // A fork's transcript begins with a marker and a copy, under the fork's
      // own agentId, of the parent message that spawned it. Its prompt follows.
      if (e.type === "fork-context-ref" && e.agentId === agent.id) child.inherited = true;
      if (e.sessionId !== this.rootId || e.agentId !== agent.id) return;
      this.claudeResult(e);
      if (e.type === "user") child.inherited = false;
      const response = parseTranscriptLine(line);
      billed = !child.inherited && !(response && this.rootBilled.has(response.key));
    } else {
      // A fork can begin with an entire copy of its parent's rollout, including
      // the parent's session_meta, turns, tools and usage. UUIDv7 turn ids order
      // the child's first new turn after the creation of the child thread.
      // Some versions copy the turns without the parent's session_meta.
      if (e.type === "session_meta")
        child.inherited = e.payload?.id !== agent.id || !!e.payload.forked_from_id;
      if (
        child.inherited &&
        e.type === "event_msg" &&
        e.payload?.type === "task_started" &&
        threadId.test(e.payload.turn_id) &&
        e.payload.turn_id.slice(0, 13) >= agent.id.slice(0, 13)
      )
        child.inherited = false;
      if (child.inherited && e.payload?.type === "token_count")
        this.usage.inheritCodexTotal(agent.id, child.path!, e.payload.info);
      if (child.inherited || (e.payload?.thread_id && e.payload.thread_id !== agent.id)) return;
      this.codexChildren(e, agent.id);
      const signal = codexTurnSignal(line);
      if (signal)
        agent.status =
          signal === "complete" ? "completed" : signal === "aborted" ? "interrupted" : "running";
    }
    const at = date(e.timestamp);
    const parsed =
      this.format === "claude" ? entriesFromLine(line, true) : entriesFromCodexLine(line);
    for (const [i, { uuid, ...entry }] of (parsed ?? []).entries()) {
      const key = `${uuid ?? line}:${i}`;
      if (child.seen.has(key) || agent.entryCount >= LOCAL_TRANSCRIPT_MAX_ENTRIES) continue;
      child.seen.add(key);
      if (entry.role === "user" && !agent.entryCount && !entry.source) entry.source = "prompt";
      entries.push({ ...entry, seq: ++agent.entryCount });
      if (entry.kind === "tool_use") {
        agent.toolCalls++;
        if (entry.toolUseId && billed) this.toolOwners.set(entry.toolUseId, agent.id);
      }
    }
    if (at && (parsed?.length || e.type === "event_msg")) {
      agent.startedAt ??= at;
      if (!agent.lastActivityAt || at > agent.lastActivityAt) agent.lastActivityAt = at;
      if (agent.status === "unknown") agent.status = "running";
    }
    if (e.type === "token_usage_record" && e.payload?.thread_id === agent.id) {
      child.requests = true;
      this.usage.recordRequest(agent.id, child.path!, e.payload);
    } else if (billed && (!child.requests || e.type === "turn_context"))
      this.usage.record(agent.id, child.path!, this.format, line);
    if (parsed?.length || e.type === "token_usage_record" || e.payload?.type === "token_count") {
      const usage = this.usage.current(agent.id);
      if (usage && usage.turns !== agent.usage?.turns)
        agent.usage = { ...usage, updatedAt: at ?? usage.updatedAt };
    }
  }
}

/** Keep the largest UTF-8 tool results comfortably below the uplink frame limit. */
export function* subagentFrames(updates: SubagentBatch[]) {
  for (const { agent, entries } of updates) {
    if (!entries.length) yield { agent, entries };
    for (let i = 0; i < entries.length; i += 6) yield { agent, entries: entries.slice(i, i + 6) };
  }
}
