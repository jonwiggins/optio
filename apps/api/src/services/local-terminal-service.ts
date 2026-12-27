import { writeTerminalContent } from "./local-terminal-content.js";
import { storeSubagent } from "./local-subagent-service.js";
import { runBudgetHold, usageBudgetHold } from "./usage-budget-service.js";
import { admitRun, teamHold } from "./agent-teams.js";
/**
 * Optio Local terminals: DB state machine + spawn orchestration over the
 * daemon relay. See docs/optio-local.md.
 *
 * State machine: pending → launching → running → exited | error.
 * The daemon is authoritative for the process; this service is authoritative
 * for the DB row and publishes content-free nudges + browser status frames on
 * every transition.
 */
import { MODEL_PROVIDER_OPTION_KEY } from "@optio/shared";
import { providerLaunch, resolveProviderForWork } from "./model-provider-service.js";
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import {
  CLAIM_SESSION_ID_RE,
  LOCAL_DEFAULT_COLS,
  LOCAL_DEFAULT_ROWS,
  LOCAL_LAUNCH_TIMEOUT_MS,
  LOCAL_TRANSCRIPT_DETAIL_MAX,
  LOCAL_TRANSCRIPT_MAX_ENTRIES,
  LOCAL_TRANSCRIPT_SOURCES,
  LOCAL_TRANSCRIPT_TEXT_MAX,
  MAX_WORK_LINKS,
  classifyTranscriptUserText,
  codexQuestions,
  collectWorkLinks,
  dedupeWorkLinks,
  clipText,
  type WorkLink,
  type LocalTranscriptEntry,
  type LocalTranscriptKind,
  type LocalTranscriptRole,
  type LocalTranscriptSource,
  type LocalAttentionState,
  type LocalDaemonTerminalSync,
  type LocalSpawnSource,
  type LocalAgentPermissionMode,
  type LocalTerminalSpec,
  type LocalTerminalUsage,
} from "@optio/shared";
import { randomUUID } from "node:crypto";
import { withQuestionAttention } from "./local-question-attention.js";
import { db } from "../db/client.js";
import type { Tx } from "../db/transact.js";
import {
  localHosts,
  localTerminalSnapshots,
  localSubagents,
  localTerminalTranscripts,
  localTerminals,
  workflowTriggers,
} from "../db/schema.js";
import { logger } from "../logger.js";
import { publishLocalChanged } from "./event-bus.js";
import { isAuthDisabled } from "./oauth/index.js";
import * as relay from "./local-relay.js";
import { getHost, isDirAllowed, type LocalHostRow } from "./local-host-service.js";

export type LocalTerminalRow = typeof localTerminals.$inferSelect;

const AGENT_BINS: Record<string, string> = {
  "claude-code": "claude",
  codex: "codex",
  cursor: "cursor-agent",
  gemini: "gemini",
  opencode: "opencode",
};

function ownedBy(userId: string | null | undefined) {
  return userId ? eq(localTerminals.userId, userId) : isNull(localTerminals.userId);
}

export function canAccessTerminal(
  terminal: LocalTerminalRow,
  userId: string | null | undefined,
): boolean {
  if (terminal.userId) return terminal.userId === (userId ?? null);
  return isAuthDisabled();
}

/** Human-readable rendering of a spec for list views. Never re-executed. */
/** Branch prefix for "new branch" sessions opened from the New session form. */
const LOCAL_SESSION_BRANCH_PREFIX = "optio/session-";

/**
 * Wrap an agent prompt with "work on a branch, open a PR" instructions — the
 * local counterpart of the cluster pipeline's branch + PR wrapper, for a
 * session that runs in the owner's own checkout. A blank prompt becomes just
 * the instructions, so an interactive session opened on a new branch starts
 * by branching.
 */
export function withBranchInstructions(
  prompt: string,
  opts: { baseBranch: string; branch: string; dir: string },
): string {
  const base = opts.baseBranch.trim() || "main";
  const lines = [
    `You are working in the local checkout at ${opts.dir}.`,
    `Work on a branch, never directly on \`${base}\`: create \`${opts.branch}\` from an up-to-date \`${base}\`, commit your changes there, push it, and open a pull request against \`${base}\` (for example with \`gh pr create\`) with a clear title and description.`,
    `If the work needs more than one pull request, name each extra branch \`${opts.branch}-<short-slug>\`.`,
    "Print the pull request URL when you are done.",
  ];
  const body = prompt.trim();
  return body ? `${body}\n\n---\n${lines.join("\n")}` : lines.join("\n");
}

function describeSpec(spec: LocalTerminalSpec): string | null {
  switch (spec.kind) {
    case "shell":
      return null;
    case "command":
      return spec.command;
    case "agent": {
      const bin = AGENT_BINS[spec.agent] ?? spec.agent;
      if (spec.resumeSessionId) return `${bin} --resume ${spec.resumeSessionId.slice(0, 8)}…`;
      const flag = spec.mode === "headless" ? " -p" : "";
      if (!spec.prompt) return `${bin}${flag}`;
      const short = spec.prompt.length > 120 ? `${spec.prompt.slice(0, 117)}...` : spec.prompt;
      return `${bin}${flag} "${short.replaceAll("\n", " ")}"`;
    }
  }
}

async function notifyChanged(row: LocalTerminalRow): Promise<LocalTerminalRow> {
  row = (await withQuestionAttention([row]))[0]!;
  relay.notifyBrowsers(row.id, {
    type: "status",
    state: row.state,
    attentionState: row.attentionState,
    attentionReason: row.attentionReason,
  });
  await publishLocalChanged({
    terminalId: row.id,
    hostId: row.hostId,
    userId: row.userId,
  }).catch((err) => logger.warn({ err }, "local: failed to publish change event"));
  // A terminal that executes a Job run / Repo Task drives that run's state
  // (queued → running → completed/failed, PR detection, cost). Awaited so the
  // daemon's frame order (started, then exit) is the run's transition order.
  // Dynamic import: local-run-service imports this module.
  if (row.workflowRunId || row.taskId) {
    await import("./local-run-service.js")
      .then(({ syncLinkedRun }) => syncLinkedRun(row))
      .catch((err) => logger.warn({ err, terminalId: row.id }, "local: run sync failed"));
  }
  // iOS + Android: the Watch + needs-you alerts (no-op unless APNs or FCM is configured).
  import("./glance-service.js")
    .then(({ onLocalTerminalChanged }) => onLocalTerminalChanged(row))
    .catch((err) => logger.warn({ err, terminalId: row.id }, "local: glance hook failed"));
  // An agent that ended frees a slot: start the next one waiting for it.
  // Not awaited — the frame that ended this one must not wait on the spawn
  // of another, and a flush that spawns notifies again (recursion ends when
  // nothing is waiting or the host is full).
  if (isDeadState(row.state) && isAgentTerminal(row)) {
    flushCapacityTerminals(row.hostId).catch((err) =>
      logger.warn({ err, hostId: row.hostId }, "local: capacity flush failed"),
    );
  }
  return row;
}

/** True while a "Later" window is open on the terminal. */
export function isTerminalSnoozed(row: LocalTerminalRow, now = Date.now()): boolean {
  return !!row.snoozedUntil && row.snoozedUntil.getTime() > now;
}

/**
 * "Later": drop the terminal out of the needs-you queue (Watch, widgets,
 * push) for `minutes`. Attention state is untouched — the daemon still owns
 * it — so the item resurfaces when the window closes.
 */
export async function snoozeTerminal(
  row: LocalTerminalRow,
  minutes: number,
): Promise<LocalTerminalRow> {
  const snoozedUntil = new Date(Date.now() + Math.round(minutes * 60_000));
  const updated = await updateTerminal(row.id, { snoozedUntil });
  if (!updated) throw new Error("Terminal not found");
  import("./glance-service.js")
    .then(({ scheduleSnoozeExpiry }) => scheduleSnoozeExpiry(updated))
    .catch(() => {});
  return updated;
}

export async function unsnoozeTerminal(row: LocalTerminalRow): Promise<LocalTerminalRow> {
  const updated = await updateTerminal(row.id, { snoozedUntil: null });
  if (!updated) throw new Error("Terminal not found");
  import("./glance-service.js")
    .then(({ scheduleSnoozeExpiry }) => scheduleSnoozeExpiry(updated))
    .catch(() => {});
  return updated;
}

/** Pin the terminal to the top of every session list (idempotent: keeps the first pin time). */
export async function pinTerminal(row: LocalTerminalRow): Promise<LocalTerminalRow> {
  if (row.pinnedAt) return row;
  return setPinned(row, new Date());
}

export async function unpinTerminal(row: LocalTerminalRow): Promise<LocalTerminalRow> {
  if (!row.pinnedAt) return row;
  return setPinned(row, null);
}

async function setPinned(row: LocalTerminalRow, pinnedAt: Date | null): Promise<LocalTerminalRow> {
  const updated = await updateTerminal(row.id, { pinnedAt });
  if (!updated) throw new Error("Terminal not found");
  // Other tabs and the apps re-sort on the nudge.
  await publishLocalChanged({ terminalId: row.id, hostId: row.hostId, userId: row.userId }).catch(
    (err) => logger.warn({ err, terminalId: row.id }, "local: pin nudge failed"),
  );
  return updated;
}

async function updateTerminal(
  id: string,
  set: Partial<typeof localTerminals.$inferInsert>,
): Promise<LocalTerminalRow | null> {
  const [row] = await db
    .update(localTerminals)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(localTerminals.id, id))
    .returning();
  return row ? notifyChanged(row) : null;
}

/**
 * Compare-and-swap state transition. The UPDATE only lands when the row is
 * still in one of `from` (and, for daemon-originated calls, still owned by
 * `hostId`) — so two concurrent writers can't clobber each other's result.
 * Daemon frames are handled without a global lock (ws/local-daemon.ts), and
 * the sweeper/REST paths race with them, so every daemon-driven transition
 * goes through here. A zero-row result means the CAS lost — the caller treats
 * it as a no-op. Returns null on a lost race.
 */
async function transitionTerminal(
  id: string,
  from: LocalTerminalRow["state"][],
  set: Partial<typeof localTerminals.$inferInsert>,
  opts: { hostId?: string; notKilled?: boolean } = {},
): Promise<LocalTerminalRow | null> {
  const conds = [eq(localTerminals.id, id), inArray(localTerminals.state, from)];
  if (opts.hostId) conds.push(eq(localTerminals.hostId, opts.hostId));
  if (opts.notKilled) {
    conds.push(sql`${localTerminals.attentionReason} is distinct from ${KILLED_REASON}`);
  }
  const [row] = await db
    .update(localTerminals)
    .set({ ...set, updatedAt: new Date() })
    .where(and(...conds))
    .returning();
  return row ? notifyChanged(row) : null;
}

export interface CreateTerminalInput {
  host: LocalHostRow;
  userId: string | null;
  workspaceId: string | null;
  dir: string;
  spec: LocalTerminalSpec;
  title?: string;
  spawnedBy?: LocalSpawnSource;
  blueprintId?: string;
  triggerId?: string;
  ticket?: { source: string; externalId: string; url?: string };
  /** "hold" keeps the terminal pending until a human starts it. */
  hold?: boolean;
  /**
   * Pre-assigned row id: local-run-service stamps it on the run in
   * `onInsert`, so two concurrent dispatches can never spawn two terminals
   * for one run.
   */
  id?: string;
  /** Runs in the transaction that inserts the row; throwing makes no terminal. */
  onInsert?: (tx: Tx) => Promise<void>;
  /** Job run this terminal executes (spawnedBy = "job"). */
  workflowRunId?: string;
  /** Repo Task this terminal executes (spawnedBy = "task"). */
  taskId?: string;
  /** The session this terminal resumes (`resumeTerminal`). */
  resumedFromTerminalId?: string;
  /**
   * Run the agent through this model provider (Bedrock), from the work's
   * agent options. Checked here against the terminal's owner; the spec then
   * carries the provider's launch (region, the machine's AWS profile — never
   * a credential). A `spec.provider` from a client counts only by its id.
   */
  modelProviderId?: string;
}

/**
 * Create a terminal row and (unless held) ask the daemon to spawn it. When
 * the host is offline the terminal parks in `pending`/`host_offline` and is
 * flushed on the daemon's next hello.
 */
export async function createTerminal(input: CreateTerminalInput): Promise<LocalTerminalRow> {
  if (input.id) {
    const existing = await getTerminal(input.id);
    if (existing)
      return existing.state !== "pending" || existing.pendingReason === "hold"
        ? existing
        : ((await trySpawn(existing)) ?? existing);
  }
  if (!isDirAllowed(input.host, input.dir)) {
    throw new Error(`Directory not in the host's allowlist: ${input.dir}`);
  }
  let spec = input.spec;
  if (spec.kind === "agent" && !AGENT_BINS[spec.agent]) {
    throw new Error(`Unknown agent kind: ${spec.agent}`);
  }
  if (spec.kind === "agent") {
    const providerId = input.modelProviderId ?? spec.provider?.providerId;
    const { provider: _clientProvider, ...rest } = spec;
    spec = rest;
    if (providerId) {
      // Throws a ModelProviderError saying why it can't be used here.
      const row = await resolveProviderForWork({
        agentType: spec.agent,
        agentOptions: { [MODEL_PROVIDER_OPTION_KEY]: providerId },
        workspaceId: input.workspaceId,
        ownerUserId: input.userId,
        runsOn: "local",
      });
      if (row) spec = { ...spec, provider: providerLaunch(row) };
    }
  }
  // "New branch that becomes a PR": the id is fixed up front so the branch
  // name in the instructions matches the row.
  const id = input.id ?? randomUUID();
  if (spec.kind === "agent" && spec.baseBranch && !spec.resumeSessionId) {
    spec = {
      ...spec,
      prompt: withBranchInstructions(spec.prompt ?? "", {
        baseBranch: spec.baseBranch,
        branch: `${LOCAL_SESSION_BRANCH_PREFIX}${id.slice(0, 8)}`,
        dir: input.dir,
      }),
    };
  }

  const title =
    input.title?.trim() ||
    (spec.kind === "agent"
      ? `${spec.agent} · ${lastPathSegment(input.dir)}`
      : spec.kind === "command"
        ? `${spec.command.slice(0, 40)} · ${lastPathSegment(input.dir)}`
        : `shell · ${lastPathSegment(input.dir)}`);

  const values: typeof localTerminals.$inferInsert = {
    id,
    hostId: input.host.id,
    userId: input.userId,
    workspaceId: input.workspaceId,
    title,
    dir: input.dir,
    command: describeSpec(spec),
    spec: spec,
    state: "pending",
    pendingReason: input.hold ? "hold" : "host_offline",
    attentionState: "idle",
    spawnedBy: input.spawnedBy ?? "manual",
    blueprintId: input.blueprintId,
    triggerId: input.triggerId,
    workflowRunId: input.workflowRunId,
    taskId: input.taskId,
    resumedFromTerminalId: input.resumedFromTerminalId,
    ticketSource: input.ticket?.source,
    ticketExternalId: input.ticket?.externalId,
    ticketUrl: input.ticket?.url,
  };

  // Held before the run's row: unpairing the machine locks it first, then the
  // runs that name it, so the other order could deadlock with it.
  const holdHost = async (tx: Tx) => {
    const [host] = await tx
      .select({ id: localHosts.id })
      .from(localHosts)
      .where(eq(localHosts.id, input.host.id))
      .for("key share");
    if (!host)
      throw new Error(
        "The machine this runs on is no longer paired. Check where it runs and try again.",
      );
  };
  // A conversation picked up again isn't its automation firing.
  const admit = await admitRun({
    id,
    workId: input.resumedFromTerminalId ? null : input.blueprintId,
  });
  // Only the short read + insert share the lock, never a daemon request.
  // All API instances and both Claim and Resume take it before reserving
  // this conversation. The pending row is visible before we send a spawn.
  const sessionId =
    spec.kind === "agent" && (spec.claimSession || input.resumedFromTerminalId)
      ? spec.resumeSessionId?.toLowerCase()
      : undefined;
  const row = sessionId
    ? await db.transaction(async (tx) => {
        const key = `local-resume:${input.host.id}:${sessionId}`;
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
        const sameSession = and(
          eq(localTerminals.hostId, input.host.id),
          or(
            sql`lower(${localTerminals.spec}->>'resumeSessionId') = ${sessionId}`,
            sql`lower(${localTerminals.agentSessionId}) = ${sessionId}`,
          ),
        );
        const [open] = await tx
          .select()
          .from(localTerminals)
          .where(
            and(sameSession, inArray(localTerminals.state, ["pending", "launching", "running"])),
          )
          .limit(1);
        if (open) {
          if (open.userId !== input.userId) throw new Error("Session already open");
          return open;
        }
        // The latest choice belongs to the conversation, even if its directory
        // changed or the last spawn failed before reporting an agent session ID.
        // Read it under the reservation lock: another claim can finish while
        // the caller is waiting for the daemon's lookup.
        if (spec.kind === "agent" && spec.claimSession && !spec.permissionMode) {
          const [previous] = await tx
            .select({
              mode: sql<LocalAgentPermissionMode | null>`${localTerminals.spec}->>'permissionMode'`,
            })
            .from(localTerminals)
            .where(
              and(
                sameSession,
                ownedBy(input.userId),
                sql`${localTerminals.spec}->>'agent' = ${spec.agent}`,
              ),
            )
            .orderBy(desc(localTerminals.createdAt))
            .limit(1);
          if (previous?.mode) values.spec = { ...spec, permissionMode: previous.mode };
        }
        await holdHost(tx);
        await input.onInsert?.(tx);
        await admit?.(tx);
        const [inserted] = await tx.insert(localTerminals).values(values).returning();
        return inserted;
      })
    : await db.transaction(async (tx) => {
        await holdHost(tx);
        await input.onInsert?.(tx);
        await admit?.(tx);
        return (await tx.insert(localTerminals).values(values).returning())[0];
      });
  if (row.id !== id) return row;

  if (input.hold) {
    await notifyChanged(row);
    return row;
  }
  return (await trySpawn(row)) ?? row;
}

/** The automation that started it, unless a conversation was picked up again. */
const automationOf = (row: LocalTerminalRow) =>
  row.resumedFromTerminalId ? null : row.blueprintId;

/**
 * Send the spawn to the daemon; parks in pending/host_offline when unreachable.
 *
 * The row is claimed (pending → launching) under CAS *before* the spawn frame
 * goes out, so two concurrent callers — a fresh createTerminal and the parked
 * flush on a daemon hello — can never both send a spawn for the same row.
 * Returns the current row when someone else already claimed it.
 */
/**
 * Start the terminal on its host if it can start now. `now` starts an agent
 * terminal past the machine's limit (someone chose "Start now").
 */
async function trySpawn(
  row: LocalTerminalRow,
  opts: { now?: boolean } = {},
): Promise<LocalTerminalRow | null> {
  const budgetHold = row.taskId
    ? await runBudgetHold("task", row.taskId)
    : row.workflowRunId
      ? await runBudgetHold("job", row.workflowRunId)
      : ((await usageBudgetHold({
          workspaceId: row.workspaceId,
          ownerUserId: row.userId,
          workId: row.blueprintId ?? row.id,
        })) ?? (await teamHold([row.id, automationOf(row)])));
  if (budgetHold)
    return transitionTerminal(row.id, ["pending"], {
      state: "error",
      errorMessage: budgetHold,
      endedAt: new Date(),
    });
  if (!(await relay.isHostOnline(row.hostId))) {
    // Only one still waiting: it may have been cancelled since it was read.
    return (
      (await transitionTerminal(row.id, ["pending"], { pendingReason: "host_offline" })) ??
      getTerminal(row.id)
    );
  }
  const spawnSpec = row.spec as unknown as LocalTerminalSpec;
  if (
    spawnSpec.kind === "agent" &&
    spawnSpec.provider &&
    !(await relay.hostCanUseModelProviders(row.hostId))
  ) {
    // A daemon from before model providers would ignore the provider and run
    // the agent on its own sign-in instead: refuse rather than surprise.
    return transitionTerminal(row.id, ["pending"], {
      state: "error",
      errorMessage: `Optio Local on this machine can't use model providers yet — update it and restart \`optio local up\` to run through ${spawnSpec.provider.name}`,
      endedAt: new Date(),
    });
  }
  if (
    spawnSpec.kind === "agent" &&
    spawnSpec.claimSession &&
    !(await relay.hostCapabilities(row.hostId))?.claimSessions
  ) {
    return transitionTerminal(row.id, ["pending"], {
      state: "error",
      errorMessage:
        "The machine can no longer verify this claim. Update Optio Local and try again.",
      endedAt: new Date(),
    });
  }
  const claimed =
    waitsForSlot(row) && !opts.now
      ? await claimAgentSlot(row)
      : await transitionTerminal(row.id, ["pending"], { state: "launching", pendingReason: null });
  if (!claimed) return getTerminal(row.id);
  if (claimed.state === "pending") return claimed;
  // To the daemon wherever it is connected (acknowledged by its owner).
  const delivery = await relay.deliverToHost(row.hostId, {
    type: "spawn",
    terminalId: row.id,
    dir: row.dir,
    cols: LOCAL_DEFAULT_COLS,
    rows: LOCAL_DEFAULT_ROWS,
    spec: row.spec as unknown as LocalTerminalSpec,
  });
  // Unacknowledged is not "not sent": the daemon may be starting it. The
  // row stays `launching` and the spawn is never sent again; `started`
  // settles it, or the stuck-launching sweep fails it after its threshold.
  if (delivery !== "offline") {
    // Killed since it was claimed: that kill can have reached the daemon
    // before the spawn did, so it is sent again after it.
    const now = await getTerminal(row.id);
    if (now?.attentionReason === KILLED_REASON)
      await relay.sendToHost(row.hostId, { type: "kill", terminalId: row.id });
    return claimed;
  }
  // Certainly not delivered (the daemon dropped between the liveness check
  // and the send): un-claim, so the next hello starts it.
  return transitionTerminal(
    row.id,
    ["launching"],
    { state: "pending", pendingReason: "host_offline" },
    { notKilled: true },
  );
}

/**
 * Whether a terminal takes one of the host's agent slots
 * (`local_hosts.max_concurrent_agents`): an agent CLI, not a shell or a
 * plain command.
 */
function isAgentTerminal(row: Pick<LocalTerminalRow, "spec">): boolean {
  return (row.spec as unknown as LocalTerminalSpec).kind === "agent";
}

/**
 * Whether a terminal waits for a free slot when the host is full. Agents
 * that automations, Jobs, Tasks and tickets start do; a session a person
 * opens by hand always starts (they asked for it, on their own machine) —
 * it still counts toward the limit for everything that waits.
 */
function waitsForSlot(row: Pick<LocalTerminalRow, "spec" | "spawnedBy">): boolean {
  return isAgentTerminal(row) && row.spawnedBy !== "manual";
}

/**
 * Claim the terminal (pending → launching) only if the host has a free
 * agent slot; otherwise park it in pending/capacity. The host row is locked
 * for the check-and-claim, so two spawns racing for the last slot can't
 * both take it (the "per-repo" limit for machines). Returns null on a lost
 * CAS (someone else already moved the row).
 */
async function claimAgentSlot(row: LocalTerminalRow): Promise<LocalTerminalRow | null> {
  const now = new Date();
  const updated = await db.transaction(async (tx) => {
    const [host] = await tx
      .select({ max: localHosts.maxConcurrentAgents })
      .from(localHosts)
      .where(eq(localHosts.id, row.hostId))
      .for("update");
    if (!host) return null;
    const [{ live }] = await tx
      .select({ live: sql<number>`count(*)::int` })
      .from(localTerminals)
      .where(
        and(
          eq(localTerminals.hostId, row.hostId),
          inArray(localTerminals.state, ["launching", "running"]),
          sql`${localTerminals.spec}->>'kind' = 'agent'`,
        ),
      );
    const set =
      live >= host.max
        ? { state: "pending" as const, pendingReason: "capacity" as const, updatedAt: now }
        : { state: "launching" as const, pendingReason: null, updatedAt: now };
    const [next] = await tx
      .update(localTerminals)
      .set(set)
      .where(and(eq(localTerminals.id, row.id), eq(localTerminals.state, "pending")))
      .returning();
    return next ?? null;
  });
  if (updated) await notifyChanged(updated);
  return updated;
}

/** The order a host's waiting agents start in: moved-to-front first, then oldest. */
const QUEUE_ORDER = [asc(localTerminals.queuePriority), asc(localTerminals.createdAt)];

function capacityWaiters(hostId: string) {
  return and(
    eq(localTerminals.hostId, hostId),
    eq(localTerminals.state, "pending"),
    eq(localTerminals.pendingReason, "capacity"),
  );
}

/**
 * Start terminals waiting for a slot on the host, in queue order, until the
 * host is full again. Called when an agent terminal ends, when the limit is
 * raised, when a waiter moves to the front, and on the daemon's hello (with
 * the offline-parked ones).
 */
export async function flushCapacityTerminals(hostId: string): Promise<number> {
  const waiting = await db
    .select()
    .from(localTerminals)
    .where(capacityWaiters(hostId))
    .orderBy(...QUEUE_ORDER);
  let started = 0;
  for (const row of waiting) {
    const next = await trySpawn(row);
    // Still waiting: the host is full (or offline) — the rest would be too.
    if (next?.state === "pending") break;
    started++;
  }
  return started;
}

/**
 * Start a pending (held or parked) terminal. `now` starts a queued agent
 * terminal past the machine's limit: the limit admits automation agents, it
 * never stops one a person starts by hand.
 */
export async function startTerminal(
  row: LocalTerminalRow,
  opts: { now?: boolean } = {},
): Promise<LocalTerminalRow> {
  if (row.state !== "pending") throw new Error(`Terminal is ${row.state}, not pending`);
  const updated = await trySpawn(row, opts);
  if (!updated || updated.state === "pending") {
    throw new Error(
      updated?.pendingReason === "capacity"
        ? "The machine is running as many agents as it allows — the terminal starts when one finishes"
        : "Host is offline — the terminal will stay pending until it reconnects",
    );
  }
  return updated;
}

/**
 * Move a queued agent terminal to the front of its machine's queue: it is
 * the next one to start when a slot frees (and starts right away if one is
 * free). Its priority goes below every other waiter's on the host.
 */
export async function moveToFront(row: LocalTerminalRow): Promise<LocalTerminalRow> {
  if (row.state !== "pending" || row.pendingReason !== "capacity") {
    throw new Error("Only a terminal queued for an agent slot can move to the front");
  }
  const [{ min }] = await db
    .select({ min: sql<number | null>`min(${localTerminals.queuePriority})` })
    .from(localTerminals)
    .where(capacityWaiters(row.hostId));
  const priority = Math.min(row.queuePriority, min ?? row.queuePriority) - 1;
  await db
    .update(localTerminals)
    .set({ queuePriority: priority, updatedAt: new Date() })
    .where(eq(localTerminals.id, row.id));
  await publishLocalChanged({ terminalId: row.id, hostId: row.hostId, userId: row.userId }).catch(
    (err) => logger.warn({ err }, "local: failed to publish change event"),
  );
  // A slot may be free (its flush lost with an API instance): start it then.
  await flushCapacityTerminals(row.hostId);
  return (await getTerminal(row.id)) ?? row;
}

/**
 * The attention reason of a terminal someone killed. On its way out the
 * process may still print, fire a last hook, or exit non-zero; none of that
 * puts a session you ended back in front of you — it's finished.
 */
export const KILLED_REASON = "killed";

export async function killTerminal(row: LocalTerminalRow, signal?: string): Promise<void> {
  if (row.state === "pending") {
    const cancelled = await transitionTerminal(row.id, ["pending"], {
      state: "error",
      errorMessage: "Cancelled before start",
      endedAt: new Date(),
    });
    if (cancelled) return;
    // It started since the row was read: stop what runs.
    const now = await getTerminal(row.id);
    if (now && !isDeadState(now.state)) await killTerminal(now, signal);
    return;
  }
  if (row.state !== "running" && row.state !== "launching") {
    throw new Error(`Terminal is ${row.state}`);
  }
  // Marked before the daemon hears of it, so everything the kill causes
  // (its exit included) lands after the mark.
  await transitionTerminal(row.id, ["running", "launching"], {
    attentionState: "idle",
    attentionReason: KILLED_REASON,
  });
  const sent = await relay.sendToHost(row.hostId, {
    type: "kill",
    terminalId: row.id,
    signal,
  });
  if (!sent) {
    // The host is unreachable (the daemon can't be asked to kill the PTY).
    // Rather than stranding the row as a live-looking terminal that can be
    // neither viewed nor deleted, force it to a terminal state — the PTY dies
    // with the daemon anyway, and a later reconcileHello agrees.
    await updateTerminal(row.id, {
      state: "exited",
      errorMessage: "Killed while the host was offline",
      endedAt: new Date(),
      attentionState: "idle",
      attentionReason: KILLED_REASON,
    });
  }
}

// Child snapshots are cumulative and keyed by (terminal, agent), including
// grandchildren. Combine each once at read time so replay and polling never
// compound totals or change the usage ledger used for jobs and budgets.
// Once run retention deletes the child rows, their usage is on the parent's.
function sessionUsage(row: LocalTerminalRow["usage"], live: LocalTerminalUsage[]) {
  const { subagents, ...parent } = row ?? { turns: 0 };
  let total = parent.turns ? (parent as LocalTerminalUsage) : null;
  const children = subagents ?? live;
  for (const child of children) {
    if (!total) {
      total = { ...child };
      continue;
    }
    total.turns += child.turns;
    total.inputTokens += child.inputTokens;
    total.outputTokens += child.outputTokens;
    total.cacheReadTokens += child.cacheReadTokens;
    total.cacheWriteTokens += child.cacheWriteTokens;
    if (total.model !== child.model) total.model = null;
    if (Date.parse(child.updatedAt) > Date.parse(total.updatedAt))
      total.updatedAt = child.updatedAt;
    // An unpriced model makes the whole estimate unknown. The daemon
    // prices each transcript to six decimals.
    total.costUsd =
      total.costUsd == null || child.costUsd == null
        ? null
        : Math.round((total.costUsd + child.costUsd) * 1e6) / 1e6;
  }
  return total;
}

/**
 * Rows as the API returns them: each with the type of the trigger that
 * started it (`github`, `schedule`, …), so its badge can say where it came
 * from (one lookup for the whole list), one link per PR / ticket — rows
 * stored before links were deduped still carry a PR twice — and, for one
 * queued for an agent slot, its place in its machine's queue (1 = next).
 */
export async function presentTerminals<
  T extends {
    usage: LocalTerminalRow["usage"];
    costUsd: string | null;
    id: string;
    hostId: string;
    state: string;
    pendingReason: string | null;
    triggerId: string | null;
    links: WorkLink[] | null;
    ticketUrl: string | null;
    ticketSource: string | null;
    ticketExternalId: string | null;
  },
>(
  rows: T[],
): Promise<
  Array<T & { triggerType: string | null; queuePosition: number | null; subagentCount: number }>
> {
  const ids = [...new Set(rows.map((r) => r.triggerId).filter((id): id is string => !!id))];
  const types = new Map<string, string>();
  if (ids.length > 0) {
    const found = await db
      .select({ id: workflowTriggers.id, type: workflowTriggers.type })
      .from(workflowTriggers)
      .where(inArray(workflowTriggers.id, ids));
    for (const t of found) types.set(t.id, t.type);
  }
  const childRows = rows.length
    ? await db
        .select({
          id: localSubagents.terminalId,
          count: sql<number>`count(*)::int`,
          usage: sql<LocalTerminalUsage[] | null>`jsonb_agg(${localSubagents.summary}->'usage')
            filter (where ${localSubagents.summary}->>'usage' is not null)`,
        })
        .from(localSubagents)
        .where(
          inArray(
            localSubagents.terminalId,
            rows.map((r) => r.id),
          ),
        )
        .groupBy(localSubagents.terminalId)
    : [];
  const children = new Map(childRows.map((row) => [row.id, row]));
  const positions = await queuePositions(
    rows.filter((r) => r.state === "pending" && r.pendingReason === "capacity"),
  );
  return rows.map((r) => {
    const child = children.get(r.id);
    const usage = sessionUsage(r.usage, child?.usage ?? []);
    return {
      ...r,
      usage,
      costUsd: usage ? (usage.costUsd?.toString() ?? null) : r.costUsd,
      // The ticket it was started for is one of its links, once: a client that
      // adds the ticket itself finds its URL already there.
      links: r.links || r.ticketUrl ? collectWorkLinks(r) : r.links,
      triggerType: r.triggerId ? (types.get(r.triggerId) ?? null) : null,
      queuePosition: positions.get(r.id) ?? null,
      subagentCount: child?.count ?? 0,
    };
  });
}

/** Each queued terminal's place in its host's queue (1 = the next to start). */
async function queuePositions(
  queued: Array<{ id: string; hostId: string }>,
): Promise<Map<string, number>> {
  const positions = new Map<string, number>();
  const hostIds = [...new Set(queued.map((r) => r.hostId))];
  if (hostIds.length === 0) return positions;
  const waiting = await db
    .select({ id: localTerminals.id, hostId: localTerminals.hostId })
    .from(localTerminals)
    .where(
      and(
        inArray(localTerminals.hostId, hostIds),
        eq(localTerminals.state, "pending"),
        eq(localTerminals.pendingReason, "capacity"),
      ),
    )
    .orderBy(...QUEUE_ORDER);
  const counts = new Map<string, number>();
  for (const w of waiting) {
    const n = (counts.get(w.hostId) ?? 0) + 1;
    counts.set(w.hostId, n);
    positions.set(w.id, n);
  }
  return positions;
}

async function getTerminalRecord(id: string): Promise<LocalTerminalRow | null> {
  const [row] = await db.select().from(localTerminals).where(eq(localTerminals.id, id));
  return row ?? null;
}

export async function getTerminal(id: string): Promise<LocalTerminalRow | null> {
  const row = await getTerminalRecord(id);
  return row ? (await withQuestionAttention([row]))[0] : null;
}

/**
 * The first multi-deployment CLI imports an approved legacy host's
 * terminal/session associations. Unlike the work list, this includes old
 * finished runs. Return only identifiers, with a bounded keyset page.
 */
export async function sessionOwners(host: LocalHostRow, after?: string) {
  const size = 500;
  const rows = await db
    .select({
      terminalId: localTerminals.id,
      agentSessionId: sql<string>`${localTerminals.agentSessionId}`,
    })
    .from(localTerminals)
    .where(
      and(
        eq(localTerminals.hostId, host.id),
        ownedBy(host.userId),
        host.workspaceId
          ? eq(localTerminals.workspaceId, host.workspaceId)
          : isNull(localTerminals.workspaceId),
        sql`${localTerminals.agentSessionId} ~ ${CLAIM_SESSION_ID_RE.source}`,
        after ? gt(localTerminals.id, after) : undefined,
      ),
    )
    .orderBy(asc(localTerminals.id))
    .limit(size + 1);
  return {
    hostId: host.id,
    userId: host.userId,
    workspaceId: host.workspaceId,
    sessions: rows.slice(0, size),
    nextCursor: rows.length > size ? rows[size - 1].terminalId : null,
  };
}

export async function listTerminals(
  userId: string | null | undefined,
  filters: { hostId?: string; state?: LocalTerminalRow["state"] } = {},
  limit = 200,
): Promise<LocalTerminalRow[]> {
  const conds = [ownedBy(userId)];
  if (filters.hostId) conds.push(eq(localTerminals.hostId, filters.hostId));
  if (filters.state) conds.push(eq(localTerminals.state, filters.state));
  return withQuestionAttention(
    await db
      .select()
      .from(localTerminals)
      .where(and(...conds))
      // Live sessions first, so the cap only ever drops old finished ones.
      .orderBy(
        sql`case when ${localTerminals.state} in ('exited', 'error') then 1 else 0 end`,
        desc(localTerminals.createdAt),
      )
      .limit(limit),
  );
}

export async function deleteTerminal(row: LocalTerminalRow): Promise<void> {
  if (row.state === "running" || row.state === "launching") {
    throw new Error("Kill the terminal before deleting it");
  }
  await db.delete(localTerminals).where(eq(localTerminals.id, row.id));
  await publishLocalChanged({
    terminalId: row.id,
    hostId: row.hostId,
    userId: row.userId,
  }).catch(() => {});
}

// ── Daemon event handlers (called from ws/local-daemon.ts) ─────────────────
//
// Every handler takes the authenticated `hostId` of the daemon that sent the
// frame and scopes its write to it, so a daemon can only ever mutate its own
// host's terminals (terminal ids are not secret — they ride the shared events
// channel). All transitions are CAS-guarded so concurrent daemon frames, the
// sweeper, and REST control can't clobber each other.

/** A started frame and a reconnect reporting a live terminal both confirm a spawn. */
function startedFields(row: LocalTerminalRow): Partial<LocalTerminalRow> {
  const spec = row.spec as unknown as LocalTerminalSpec;
  return {
    state: "running",
    pendingReason: null,
    startedAt: row.startedAt ?? new Date(),
    // Never enable backfill of a claim that failed its spawn-time checks.
    ...(spec.kind === "agent" && spec.claimSession ? { agentSessionId: spec.resumeSessionId } : {}),
    attentionState: spec.kind === "shell" ? "idle" : "working",
    attentionReason: null,
    errorMessage: null,
  };
}

export async function handleStarted(hostId: string, terminalId: string): Promise<void> {
  const row = await getTerminal(terminalId);
  if (!row || row.hostId !== hostId) return;
  // `pending` too: the daemon's word that it runs settles a row whose spawn
  // was judged undelivered (it got there after all).
  await transitionTerminal(terminalId, ["launching", "pending"], startedFields(row), { hostId });
}

export async function handleSpawnError(
  hostId: string,
  terminalId: string,
  message: string,
): Promise<void> {
  await transitionTerminal(
    terminalId,
    ["pending", "launching", "running"],
    {
      state: "error",
      errorMessage: message.slice(0, 2000),
      endedAt: new Date(),
    },
    { hostId },
  );
}

export async function handleExit(
  hostId: string,
  terminalId: string,
  exitCode: number | null,
): Promise<void> {
  const row = await getTerminal(terminalId);
  if (!row || row.hostId !== hostId) return;
  const updated = await transitionTerminal(
    terminalId,
    ["running", "launching"],
    {
      state: "exited",
      exitCode,
      endedAt: new Date(),
      ...exitAttention(row, exitCode),
    },
    { hostId },
  );
  if (updated) {
    // Viewers streaming it: the exit, then the grid its final screen was
    // recorded at, so they pin it the way a viewer opening the exited
    // terminal would ("Recorded screen", no "Use this screen"). A viewer
    // whose attach is still pending gets all of that from the replay instead.
    relay.notifyBrowsers(terminalId, { type: "exit", exitCode }, { pending: false });
    const grid = await getSnapshotGrid(terminalId);
    if (grid) relay.notifyBrowsers(terminalId, { type: "size", ...grid }, { pending: false });
  }
}

const isDeadState = (state: string) => state === "exited" || state === "error";

/** How long a refused attach waits for its terminal's exit to land. */
const ATTACH_REFUSED_EXIT_GRACE_MS = 3_000;
const ATTACH_REFUSED_POLL_MS = 100;

/**
 * Send one viewer a finished terminal's recorded screen: the grid it was
 * drawn at, the screen bytes, then `exit` (preceded by a `status` when
 * `withStatus`) — the order a viewer lays it out and pins it in.
 */
export async function replayRecordedScreen(
  socket: relay.RelaySocket,
  row: LocalTerminalRow,
  opts: { withStatus: boolean },
): Promise<void> {
  if (opts.withStatus) {
    relay.sendToViewer(socket, {
      type: "status",
      state: row.state,
      attentionState: row.attentionState,
    });
  }
  const snapshot = await getSnapshot(row.id);
  if (snapshot) {
    relay.sendToViewer(socket, { type: "size", cols: snapshot.cols, rows: snapshot.rows });
    relay.sendToViewer(socket, snapshot.data);
  }
  relay.sendToViewer(socket, { type: "exit", exitCode: row.exitCode });
}

/**
 * The daemon refused a viewer's attach: it has no PTY for the terminal.
 * Usually the process already finished — a command like `echo hi` is done
 * before its pane opens — and the daemon's snapshot + exit reach us around
 * the same time (a daemon that forgets the terminal before sending them
 * answers the attach first). So once the row is dead, the viewer gets the
 * recorded screen, as it would opening the exited terminal fresh, instead of
 * "Unknown terminal" over a finished session. Only a terminal that stays
 * running past the grace gets the daemon's error.
 *
 * Must run off the daemon socket's frame queue: the exit it may wait for
 * arrives on that same socket.
 */
export async function handleAttachError(attachId: string, message: string): Promise<void> {
  const pending = relay.takePendingAttach(attachId);
  if (!pending) return;
  const deadline = Date.now() + ATTACH_REFUSED_EXIT_GRACE_MS;
  for (let waited = false; ; waited = true) {
    const row = await getTerminal(pending.terminalId);
    if (row && isDeadState(row.state)) {
      // Dead already: the exit landed while this attach was pending, so the
      // viewer heard the state change then. Died while we waited: tell it now.
      await replayRecordedScreen(pending.socket, row, { withStatus: waited });
      return;
    }
    if (!row || pending.socket.readyState !== 1 || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, ATTACH_REFUSED_POLL_MS));
  }
  relay.sendToViewer(pending.socket, { type: "error", message });
}

/**
 * Attention after exit. Automation results land in the "needs you" queue for
 * review (a headless run that finished cleanly is `done`, anything else is
 * `exit`); a shell you typed `exit` into does not demand attention.
 */
function exitAttention(
  row: Pick<LocalTerminalRow, "spawnedBy" | "spec" | "attentionReason" | "resumedFromTerminalId">,
  exitCode: number | null,
): { attentionState: LocalAttentionState; attentionReason: string | null } {
  // You ended it yourself: finished, not waiting for a review.
  if (row.attentionReason === KILLED_REASON) {
    return { attentionState: "idle", attentionReason: KILLED_REASON };
  }
  // A chat you opened by hand — or resumed by hand — exits quietly.
  if (row.spawnedBy === "manual" || row.spawnedBy === "resume" || row.resumedFromTerminalId) {
    return { attentionState: "idle", attentionReason: null };
  }
  const spec = row.spec as unknown as LocalTerminalSpec;
  const headless = spec.kind === "agent" && spec.mode === "headless";
  return {
    attentionState: "needs_you",
    attentionReason: headless && exitCode === 0 ? "done" : "exit",
  };
}

/** The daemon learned the agent CLI's own session id (from its hooks). */
export async function handleSession(
  hostId: string,
  terminalId: string,
  agentSessionId: unknown,
): Promise<void> {
  if (typeof agentSessionId !== "string" || !/^[\w.-]{1,128}$/.test(agentSessionId)) return;
  const row = await getTerminal(terminalId);
  if (!row || row.hostId !== hostId || row.agentSessionId === agentSessionId) return;
  const updated = await updateTerminal(terminalId, { agentSessionId });
  if (updated) await notifyChanged(updated);
}

/**
 * Resume an exited (or still running) agent session as a fresh interactive
 * terminal in the same dir — `claude --resume <id>`. The new row is the same
 * session continued: it keeps the original's title, spawn source, trigger,
 * blueprint and ticket (so its badge and icon are the original's) and points
 * back with `resumedFromTerminalId`; the original points forward with
 * `resumedByTerminalId`, and session lists show the latest of the chain in
 * its place. Exiting a resume later goes quiet like a manual shell rather
 * than re-entering the needs-you queue.
 *
 * A resume of the same session that hasn't ended — waiting for its machine
 * to come online, starting, or open — is returned instead (`reused`): a
 * second click must not start the same conversation twice.
 */
export async function resumeTerminal(
  row: LocalTerminalRow,
  claim?: { permissionMode?: LocalAgentPermissionMode; title?: string },
): Promise<{ terminal: LocalTerminalRow; reused: boolean }> {
  const spec = row.spec as unknown as LocalTerminalSpec;
  if (spec.kind !== "agent") throw new Error("Only agent sessions can be resumed");
  if (!row.agentSessionId) throw new Error("This session never reported a session id to resume");
  if (spec.agent !== "claude-code" && spec.agent !== "codex") {
    throw new Error(`Resume is not supported for ${spec.agent}`);
  }
  const host = await getHost(row.hostId);
  if (!host) throw new Error("Host not found");
  const id = randomUUID();
  // A claim without an explicit choice inherits the latest mode at reservation.
  const permissionMode = claim || spec.claimSession ? claim?.permissionMode : spec.permissionMode;
  const terminal = await createTerminal({
    id,
    host,
    userId: row.userId,
    workspaceId: row.workspaceId,
    dir: row.dir,
    // The resumed chat runs the way the session did: same model, effort and
    // permission mode.
    spec: {
      kind: "agent",
      agent: spec.agent,
      resumeSessionId: row.agentSessionId,
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.effort ? { effort: spec.effort } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(claim || spec.claimSession ? { claimSession: true } : {}),
    },
    // ...and through the same model provider, checked again.
    ...(spec.provider ? { modelProviderId: spec.provider.providerId } : {}),
    title: claim?.title?.trim() || (row.title.startsWith("↺ ") ? row.title.slice(2) : row.title),
    // The same session, continued: its source is the original's (rows from
    // before lineage was recorded carry "resume" and keep it).
    spawnedBy: row.spawnedBy,
    blueprintId: row.blueprintId ?? undefined,
    triggerId: row.triggerId ?? undefined,
    resumedFromTerminalId: row.id,
    ticket:
      row.ticketSource && row.ticketExternalId
        ? {
            source: row.ticketSource,
            externalId: row.ticketExternalId,
            url: row.ticketUrl ?? undefined,
          }
        : undefined,
  });
  if (terminal.id !== id) return { terminal, reused: true };
  // The original hands its place in the lists to the resume.
  await updateTerminal(row.id, { resumedByTerminalId: terminal.id });
  return { terminal, reused: false };
}

export async function handleAttention(
  hostId: string,
  terminalId: string,
  state: LocalAttentionState,
  reason: string,
): Promise<void> {
  const row = await getTerminalRecord(terminalId);
  if (!row || row.hostId !== hostId || row.state !== "running") return;
  if (row.attentionState === state && row.attentionReason === reason) return;
  // A killed session is on its way out: what it reports now isn't news.
  if (row.attentionReason === KILLED_REASON) return;
  // CAS on state="running" so an exit landing first wins the row, and on
  // not-killed so a kill landing first wins it too.
  await transitionTerminal(
    terminalId,
    ["running"],
    {
      attentionState: state,
      attentionReason: reason.slice(0, 100),
    },
    { hostId, notKilled: true },
  );
}

export async function handlePreview(
  hostId: string,
  terminalId: string,
  preview: string,
  lastActivityAt: string,
): Promise<void> {
  const at = new Date(lastActivityAt);
  await db
    .update(localTerminals)
    .set({
      preview: preview.slice(0, 4000),
      lastActivityAt: isNaN(at.getTime()) ? new Date() : at,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(localTerminals.id, terminalId),
        eq(localTerminals.hostId, hostId),
        isNull(localTerminals.contentPrunedAt),
      ),
    );
  // Previews are wall-view sugar — no nudge per preview (they're throttled
  // daemon-side but would still swamp the events channel across terminals).
}

/**
 * Largest final screen we keep per terminal. The daemon's ring is 512 KB
 * and it sends a bounded tail (see terminal-manager.ts), so this only guards
 * against a misbehaving daemon; a snapshot over the cap is dropped, and the
 * pane falls back to the text preview.
 */
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_DIMENSION = 1000;

export interface LocalTerminalSnapshot {
  data: Buffer;
  cols: number;
  rows: number;
}

/**
 * The daemon's final screen for a terminal, sent right before `exit`. Only
 * the owning host may write it, and only while the terminal is still live —
 * a stale daemon can't overwrite the screen of a resumed/re-run row.
 */
export async function handleSnapshot(
  hostId: string,
  terminalId: string,
  dataB64: string,
  cols: number,
  rows: number,
): Promise<boolean> {
  if (typeof dataB64 !== "string" || dataB64.length === 0) return false;
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) return false;
  const data = Buffer.from(dataB64, "base64");
  if (data.length === 0 || data.length > MAX_SNAPSHOT_BYTES) return false;
  const saved = await writeTerminalContent(hostId, terminalId, false, async (tx) => {
    const grid = {
      cols: Math.min(cols, MAX_SNAPSHOT_DIMENSION),
      rows: Math.min(rows, MAX_SNAPSHOT_DIMENSION),
    };
    await tx
      .insert(localTerminalSnapshots)
      .values({ terminalId, data, ...grid })
      .onConflictDoUpdate({
        target: localTerminalSnapshots.terminalId,
        set: { data, ...grid, createdAt: new Date() },
      });
    return true;
  });
  return saved ?? false;
}

/** The recorded final screen of an exited terminal, if the daemon sent one. */
/** Just the grid a terminal's final screen was recorded at. */
async function getSnapshotGrid(terminalId: string): Promise<{ cols: number; rows: number } | null> {
  const [row] = await db
    .select({ cols: localTerminalSnapshots.cols, rows: localTerminalSnapshots.rows })
    .from(localTerminalSnapshots)
    .where(eq(localTerminalSnapshots.terminalId, terminalId));
  return row ?? null;
}

export async function getSnapshot(terminalId: string): Promise<LocalTerminalSnapshot | null> {
  const [row] = await db
    .select({
      data: localTerminalSnapshots.data,
      cols: localTerminalSnapshots.cols,
      rows: localTerminalSnapshots.rows,
    })
    .from(localTerminalSnapshots)
    .where(eq(localTerminalSnapshots.terminalId, terminalId));
  return row ?? null;
}

const TRANSCRIPT_ROLES = new Set<LocalTranscriptRole>(["user", "assistant", "tool", "system"]);
const TRANSCRIPT_SOURCES = new Set<LocalTranscriptSource>(LOCAL_TRANSCRIPT_SOURCES);
const TRANSCRIPT_KINDS = new Set<LocalTranscriptKind>([
  "text",
  "thinking",
  "tool_use",
  "tool_result",
]);
/** Largest batch accepted in one `transcript` frame (the daemon sends 40). */
const MAX_TRANSCRIPT_BATCH = 500;

/** Validate a daemon-supplied transcript batch: known roles / kinds, bounded text, integer seqs. */
export function sanitizeTranscriptEntries(input: unknown): LocalTranscriptEntry[] {
  if (!Array.isArray(input)) return [];
  const out: LocalTranscriptEntry[] = [];
  const seen = new Set<number>();
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const e = raw as Record<string, unknown>;
    if (
      !Number.isInteger(e.seq) ||
      (e.seq as number) < 1 ||
      (e.seq as number) > LOCAL_TRANSCRIPT_MAX_ENTRIES ||
      seen.has(e.seq as number) ||
      !TRANSCRIPT_ROLES.has(e.role as LocalTranscriptRole) ||
      !TRANSCRIPT_KINDS.has(e.kind as LocalTranscriptKind) ||
      typeof e.text !== "string"
    ) {
      continue;
    }
    seen.add(e.seq as number);
    const at = typeof e.at === "string" ? new Date(e.at) : null;
    out.push({
      seq: e.seq as number,
      role: e.role as LocalTranscriptRole,
      kind: e.kind as LocalTranscriptKind,
      source: TRANSCRIPT_SOURCES.has(e.source as LocalTranscriptSource)
        ? (e.source as LocalTranscriptSource)
        : null,
      // One character Postgres refuses would fail the whole batch's insert.
      text: clipText(e.text, LOCAL_TRANSCRIPT_TEXT_MAX),
      detail: typeof e.detail === "string" ? clipText(e.detail, LOCAL_TRANSCRIPT_DETAIL_MAX) : null,
      toolName: typeof e.toolName === "string" ? clipText(e.toolName, 100) : null,
      toolUseId: typeof e.toolUseId === "string" ? clipText(e.toolUseId, 200) : null,
      isError: e.isError === true,
      at: at && !isNaN(at.getTime()) ? at.toISOString() : null,
    });
    if (out.length >= MAX_TRANSCRIPT_BATCH) break;
  }
  return out;
}

/**
 * The daemon read new conversation entries from the agent's transcript.
 * Only the owning host may write, and only while the row is live (or in
 * the same breath as its exit — the final flush precedes `exit` on the
 * socket, so the row is still running when it lands). Keyed by seq, so a
 * batch the daemon re-sends after a reconnect is a no-op.
 */
export async function handleTranscript(
  hostId: string,
  terminalId: string,
  entries: unknown,
): Promise<number> {
  const clean = sanitizeTranscriptEntries(entries);
  if (clean.length === 0) return 0;
  const result = await insertTranscriptEntries(hostId, terminalId, clean, false);
  if (!result) return 0;
  const { row, inserted } = result;
  if (
    inserted > 0 &&
    clean.some(
      (entry) =>
        codexQuestions(entry).length > 0 ||
        (entry.role === "user" && entry.text.trim().length > 0) ||
        (entry.role === "system" && entry.source === "rewind"),
    )
  ) {
    const current = await getTerminalRecord(terminalId);
    if (current) await notifyChanged(current);
  }
  // A Repo Task adopts the PRs its agent's PR-creating calls report.
  // Dynamic import: local-run-service imports this module.
  if (row.taskId && inserted > 0) {
    await import("./local-run-service.js")
      .then(({ onTaskTranscript }) => onTaskTranscript(row, clean))
      .catch((err) => logger.warn({ err, terminalId }, "local: task PR detection failed"));
  }
  return inserted;
}

async function insertTranscriptEntries(
  hostId: string,
  terminalId: string,
  entries: LocalTranscriptEntry[],
  backfill: boolean,
) {
  return writeTerminalContent(hostId, terminalId, backfill, async (tx, row) => {
    const inserted = await tx
      .insert(localTerminalTranscripts)
      .values(
        entries.map((e) => ({
          terminalId,
          seq: e.seq,
          role: e.role,
          kind: e.kind,
          source: e.source ?? null,
          text: e.text,
          detail: e.detail,
          toolName: e.toolName,
          toolUseId: e.toolUseId,
          isError: e.isError,
          at: e.at ? new Date(e.at) : null,
        })),
      )
      .onConflictDoNothing()
      .returning({ seq: localTerminalTranscripts.seq });
    return { row, inserted: inserted.length };
  });
}

// ── Transcript backfill ─────────────────────────────────────────────────────
// A finished agent session whose conversation was never streamed (it ran
// under a daemon that predates transcripts, or its hooks never named the
// file) can still be read: the agent CLI keeps its own transcript on the
// machine. The first read of such a session asks its host's daemon for it,
// and the entries come back as `transcript-backfill` frames addressed to a
// request id only that host was told.

/** A request unanswered this long is asked again by the next read. */
const BACKFILL_TIMEOUT_MS = 20_000;
/** A session the host had nothing for isn't asked about again for this long. */
const BACKFILL_RETRY_MS = 10 * 60_000;

interface Backfill {
  requestId: string;
  hostId: string;
  requestedAt: number;
  /** When the daemon's last frame (`done`) arrived; null while in flight. */
  finishedAt: number | null;
}

/** By terminal id. */
const backfills = new Map<string, Backfill>();

/**
 * Ask a finished session's host for its conversation (the caller found
 * none stored). True while a request is in flight — the caller should read
 * again shortly; false when there is nothing to wait for (not an agent
 * session with a session id, the host is offline or its daemon predates
 * backfill, or it recently had nothing). The bookkeeping is this
 * instance's: with several, each asks at most once per window, and the
 * answer comes back to the one that asked (the frames are idempotent).
 */
export async function requestTranscriptBackfill(
  row: LocalTerminalRow,
  now = Date.now(),
  subagentsOnly = false,
): Promise<boolean> {
  const spec = row.spec as unknown as LocalTerminalSpec;
  if (row.state !== "exited" && row.state !== "error") return false;
  if (row.contentPrunedAt || spec.kind !== "agent" || !row.agentSessionId) return false;
  if (spec.claimSession && subagentsOnly) return false;
  // The CLIs whose transcripts the daemon can read off disk.
  if (spec.agent !== "claude-code" && spec.agent !== "codex") return false;
  for (const [id, b] of backfills) {
    if (now - (b.finishedAt ?? b.requestedAt) > BACKFILL_RETRY_MS) backfills.delete(id);
  }
  // An inspector may be opened before the session transcript itself. A
  // child-only read must never suppress that independent parent backfill.
  const key = subagentsOnly ? `children:${row.id}` : row.id;
  // The caller may have read the terminal before another replica pruned
  // it. Recheck before considering even an outstanding request. A sweep
  // after this point cannot re-import data: each reply locks and rechecks.
  if (spec.claimSession && !(await relay.hostCapabilities(row.hostId))?.claimSessions) return false;
  const capable = subagentsOnly ? relay.hostCanBackfillSubagents : relay.hostCanBackfillTranscripts;
  if (!(await capable(row.hostId))) return false;
  const [eligible] = await db
    .select({ id: localTerminals.id })
    .from(localTerminals)
    .where(
      and(
        eq(localTerminals.id, row.id),
        eq(localTerminals.hostId, row.hostId),
        isNull(localTerminals.contentPrunedAt),
      ),
    )
    .for("share");
  if (!eligible) return false;
  const prev = backfills.get(key);
  if (prev?.finishedAt === null && now - prev.requestedAt < BACKFILL_TIMEOUT_MS) return true;
  if (prev?.finishedAt != null && now - prev.finishedAt < BACKFILL_RETRY_MS) return false;
  const requestId = randomUUID();
  // In flight before the frame goes out: the daemon may answer before the
  // owner's acknowledgement does, and a concurrent read must not ask again.
  const entry: Backfill = { requestId, hostId: row.hostId, requestedAt: now, finishedAt: null };
  backfills.set(key, entry);
  const sent = await relay.sendToHost(row.hostId, {
    type: "transcript-request",
    ...(spec.claimSession && { claimSession: true }),
    ...(subagentsOnly && { subagentsOnly }),
    requestId,
    terminalId: row.id,
    agent: spec.agent,
    agentSessionId: row.agentSessionId,
    ...(spec.prompt ? { prompt: spec.prompt } : {}),
  });
  if (!sent && backfills.get(key) === entry) backfills.delete(key);
  return sent;
}

/**
 * A `transcript-backfill` frame. Stored only when it answers the request in
 * flight for that terminal, from the host it was sent to; keyed by seq like
 * the live stream, so a repeated answer is a no-op.
 */
export async function handleTranscriptBackfill(
  hostId: string,
  msg: {
    subagent?: unknown;
    requestId?: unknown;
    terminalId?: unknown;
    entries?: unknown;
    done?: unknown;
    error?: unknown;
  },
): Promise<number> {
  if (typeof msg.terminalId !== "string" || typeof msg.requestId !== "string") return 0;
  const parentRequest = backfills.get(msg.terminalId);
  const pending =
    parentRequest?.requestId === msg.requestId
      ? parentRequest
      : backfills.get(`children:${msg.terminalId}`);
  if (
    !pending ||
    pending.requestId !== msg.requestId ||
    pending.hostId !== hostId ||
    pending.finishedAt !== null
  ) {
    return 0;
  }
  if (msg.subagent) await storeSubagent(hostId, msg.terminalId, msg.subagent, true);
  const clean = sanitizeTranscriptEntries(msg.entries);
  const inserted =
    clean.length > 0
      ? ((await insertTranscriptEntries(hostId, msg.terminalId, clean, true))?.inserted ?? 0)
      : 0;
  if (msg.done === true) {
    pending.finishedAt = Date.now();
    if (typeof msg.error === "string") {
      logger.info(
        { terminalId: msg.terminalId, hostId, reason: msg.error.slice(0, 200) },
        "local: host had no transcript to backfill",
      );
    }
    const row = await getTerminal(msg.terminalId);
    if (row) {
      await publishLocalChanged({ terminalId: row.id, hostId, userId: row.userId }).catch((err) =>
        logger.warn({ err }, "local: failed to publish transcript backfill"),
      );
    }
  }
  return inserted;
}

export function resetTranscriptBackfillsForTests(): void {
  backfills.clear();
}

/** The stored conversation of a terminal, in order, optionally only entries after `afterSeq`. */
export async function getTranscript(
  terminalId: string,
  afterSeq = 0,
  limit = 2000,
): Promise<LocalTranscriptEntry[]> {
  const rows = await db
    .select()
    .from(localTerminalTranscripts)
    .where(
      and(
        eq(localTerminalTranscripts.terminalId, terminalId),
        gt(localTerminalTranscripts.seq, afterSeq),
      ),
    )
    .orderBy(asc(localTerminalTranscripts.seq))
    .limit(limit);
  return rows.map(transcriptRowToEntry);
}

/**
 * The last `limit` entries before `beforeSeq`, in order — how a phone opens
 * a long conversation: the latest exchange first, earlier pages on request,
 * instead of every tool output since the session began. `hasEarlier` says
 * whether anything precedes the first entry returned.
 */
export async function getTranscriptBefore(
  terminalId: string,
  beforeSeq: number,
  limit: number,
): Promise<{ entries: LocalTranscriptEntry[]; hasEarlier: boolean }> {
  const rows = await db
    .select()
    .from(localTerminalTranscripts)
    .where(
      and(
        eq(localTerminalTranscripts.terminalId, terminalId),
        lt(localTerminalTranscripts.seq, beforeSeq),
      ),
    )
    .orderBy(desc(localTerminalTranscripts.seq))
    .limit(limit + 1);
  const hasEarlier = rows.length > limit;
  return { entries: rows.slice(0, limit).reverse().map(transcriptRowToEntry), hasEarlier };
}

export function transcriptRowToEntry(
  r: typeof localTerminalTranscripts.$inferSelect,
): LocalTranscriptEntry {
  return reclassifyStoredTurn({
    seq: r.seq,
    role: r.role as LocalTranscriptRole,
    kind: r.kind as LocalTranscriptKind,
    source: (r.source as LocalTranscriptSource | null) ?? null,
    text: r.text,
    detail: r.detail,
    toolName: r.toolName,
    toolUseId: r.toolUseId,
    isError: r.isError,
    at: r.at ? r.at.toISOString() : null,
  });
}

/**
 * A "user" turn stored before the daemon told turns apart: a background
 * task's notification, another session's message, a compaction summary or
 * an interruption read as "You". Recognized by its text, it reads as what it
 * was.
 */
function reclassifyStoredTurn(entry: LocalTranscriptEntry): LocalTranscriptEntry {
  if (entry.role !== "user" || entry.kind !== "text" || entry.source) return entry;
  const turn = classifyTranscriptUserText(entry.text);
  return turn ? { ...entry, role: "system", source: turn.source, text: turn.text } : entry;
}

/** How many transcript entries a terminal has (0 = no conversation recorded). */
export async function countTranscript(terminalId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(localTerminalTranscripts)
    .where(eq(localTerminalTranscripts.terminalId, terminalId));
  return row?.n ?? 0;
}

const LINK_KINDS = new Set(["pr", "issue", "ref"]);
const LINK_PROVIDERS = new Set(["github", "gitlab", "linear", "jira"]);

/** Validate a daemon-supplied link list: https URLs only, known kinds/providers, capped. */
function sanitizeWorkLinks(input: unknown): WorkLink[] {
  if (!Array.isArray(input)) return [];
  const out: WorkLink[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const l = raw as Record<string, unknown>;
    if (
      typeof l.url !== "string" ||
      !/^https:\/\/[^\s"'<>]{1,500}$/.test(l.url) ||
      typeof l.label !== "string" ||
      !LINK_KINDS.has(String(l.kind)) ||
      !LINK_PROVIDERS.has(String(l.provider)) ||
      seen.has(l.url)
    ) {
      continue;
    }
    seen.add(l.url);
    out.push({
      url: l.url,
      kind: l.kind as WorkLink["kind"],
      provider: l.provider as WorkLink["provider"],
      label: l.label.slice(0, 120),
    });
    if (out.length >= MAX_WORK_LINKS) break;
  }
  return out;
}

/** Daemon spotted a changed set of PR / ticket links in the output. */
export async function handleLinks(
  hostId: string,
  terminalId: string,
  links: unknown,
): Promise<void> {
  // Deduped here too: a daemon from before dedupeWorkLinks sends a PR once
  // as a bare "#607" and again as its URL.
  const clean = dedupeWorkLinks(sanitizeWorkLinks(links));
  const [row] = await db
    .update(localTerminals)
    .set({ links: clean, updatedAt: new Date() })
    .where(and(eq(localTerminals.id, terminalId), eq(localTerminals.hostId, hostId)))
    .returning();
  // Links change the card, so (unlike previews) this nudges the cockpit.
  if (row) await notifyChanged(row);
}

const USAGE_MAX = 1e12;

/** Validate a daemon-supplied usage summary: finite non-negative numbers, bounded strings. */
function sanitizeUsage(input: unknown): LocalTerminalUsage | null {
  if (!input || typeof input !== "object") return null;
  const u = input as Record<string, unknown>;
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, USAGE_MAX) : 0;
  const turns = num(u.turns);
  if (turns === 0) return null;
  const updatedAt = new Date(typeof u.updatedAt === "string" ? u.updatedAt : NaN);
  return {
    inputTokens: num(u.inputTokens),
    outputTokens: num(u.outputTokens),
    cacheReadTokens: num(u.cacheReadTokens),
    cacheWriteTokens: num(u.cacheWriteTokens),
    turns,
    model: typeof u.model === "string" ? u.model.slice(0, 100) : null,
    costUsd: typeof u.costUsd === "number" && Number.isFinite(u.costUsd) ? num(u.costUsd) : null,
    updatedAt: (isNaN(updatedAt.getTime()) ? new Date() : updatedAt).toISOString(),
  };
}

export async function handleUsage(
  hostId: string,
  terminalId: string,
  usage: unknown,
): Promise<void> {
  const clean = sanitizeUsage(usage);
  if (!clean) return;
  const [row] = await db
    .update(localTerminals)
    .set({
      // Keep the subagents' usage that run retention moved here.
      usage: sql`${JSON.stringify(clean)}::text::jsonb || CASE
        WHEN ${localTerminals.usage} ? 'subagents'
        THEN jsonb_build_object('subagents', ${localTerminals.usage}->'subagents')
        ELSE '{}'::jsonb END`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(localTerminals.id, terminalId),
        eq(localTerminals.hostId, hostId),
        sql`(${localTerminals.usage} IS NULL OR (
      (${localTerminals.usage}->>'updatedAt')::timestamptz < ${clean.updatedAt}::timestamptz
      AND COALESCE((${localTerminals.usage}->>'inputTokens')::numeric,0) <= ${clean.inputTokens}
      AND COALESCE((${localTerminals.usage}->>'outputTokens')::numeric,0) <= ${clean.outputTokens}
      AND COALESCE((${localTerminals.usage}->>'cacheReadTokens')::numeric,0) <= ${clean.cacheReadTokens}
      AND COALESCE((${localTerminals.usage}->>'cacheWriteTokens')::numeric,0) <= ${clean.cacheWriteTokens}
      AND (${clean.costUsd}::numeric IS NULL OR COALESCE((${localTerminals.usage}->>'costUsd')::numeric,0) <= ${clean.costUsd}::numeric)
    ))`,
      ),
    )
    .returning();
  // Once per agent turn at most — cheap enough to nudge the header live.
  if (row) await notifyChanged(row);
}

/** User-facing rename; the daemon never sets titles after spawn. */
export async function renameTerminal(
  terminal: LocalTerminalRow,
  title: string,
): Promise<LocalTerminalRow> {
  const clean = title.trim().slice(0, 200);
  if (!clean || clean === terminal.title) return terminal;
  return (await updateTerminal(terminal.id, { title: clean })) ?? terminal;
}

/**
 * Reconcile DB rows against the daemon's hello: rows we believed live that
 * the daemon doesn't have died with the previous daemon process; parked
 * spawns are flushed.
 */
/**
 * Reconcile DB liveness against the daemon's hello. Rows the daemon no longer
 * has are failed; rows it reports running are promoted. Must run BEFORE the
 * daemon is registered in the relay: once it is registered, a concurrent
 * createTerminal can send a spawn that this pass would then mistake for a
 * terminal orphaned by the restart and kill it (the daemon's hello predates
 * the spawn, so the terminal isn't in its list).
 *
 * `flushParked` (default true) also re-spawns terminals parked while the host
 * was offline; the daemon socket must be registered for that to succeed. The
 * daemon handler passes false and calls `flushParkedTerminals` itself after
 * registration.
 */
export async function reconcileHello(
  hostId: string,
  daemonTerminals: LocalDaemonTerminalSync[],
  opts: { flushParked?: boolean } = {},
): Promise<void> {
  const alive = new Set(daemonTerminals.filter((t) => t.running).map((t) => t.terminalId));

  const believedLive = await db
    .select()
    .from(localTerminals)
    .where(
      and(
        eq(localTerminals.hostId, hostId),
        inArray(localTerminals.state, ["launching", "running"]),
      ),
    );
  for (const row of believedLive) {
    if (alive.has(row.id)) {
      // The daemon's hello is the authority on liveness. A row still in
      // `launching` (its `started` frame was lost mid-connect) that the
      // daemon reports running must be promoted — otherwise the sweeper
      // would later error a genuinely live PTY.
      if (row.state === "launching") {
        await transitionTerminal(row.id, ["launching"], startedFields(row), { hostId });
      }
    } else {
      await transitionTerminal(
        row.id,
        ["launching", "running"],
        {
          state: "exited",
          errorMessage: "Daemon restarted while the terminal was running",
          endedAt: new Date(),
          ...exitAttention(row, null),
        },
        { hostId },
      );
    }
  }

  if (opts.flushParked ?? true) await flushParkedTerminals(hostId);
}

/**
 * Re-spawn terminals parked in pending/host_offline now that the host is
 * online, then whatever is waiting for an agent slot (oldest first, as far
 * as the limit allows).
 */
export async function flushParkedTerminals(hostId: string): Promise<void> {
  const parked = await db
    .select()
    .from(localTerminals)
    .where(
      and(
        eq(localTerminals.hostId, hostId),
        eq(localTerminals.state, "pending"),
        eq(localTerminals.pendingReason, "host_offline"),
      ),
    )
    .orderBy(asc(localTerminals.createdAt));
  for (const row of parked) {
    await trySpawn(row);
  }
  await flushCapacityTerminals(hostId);
}

export async function handleHostDisconnect(hostId: string): Promise<void> {
  // Terminal rows stay as-is: a network blip doesn't kill PTYs, and the next
  // hello reconciles reality. Browsers were closed by the relay (4503). The
  // offline mark is skipped when the daemon already reconnected elsewhere.
  const host = await getHost(hostId);
  if (host) {
    const { markHostOffline } = await import("./local-host-service.js");
    await markHostOffline(hostId);
  }
}

/** A parked terminal younger than this is left to the hello that is flushing it. */
const PARKED_FLUSH_MIN_AGE_MS = 10_000;

/**
 * Sweeper: start terminals parked as host-offline whose host is online — a
 * spawn on one instance can park a terminal just as the daemon's hello on
 * another flushes the host's parked ones. `trySpawn` claims each row under
 * CAS, so a hello flushing at the same time can't double-start one.
 */
export async function flushParkedForOnlineHosts(): Promise<number> {
  const cutoff = new Date(Date.now() - PARKED_FLUSH_MIN_AGE_MS);
  // Capacity waiters too: the flush that should have started one can be
  // lost with the instance that ran it.
  const parked = await db
    .select()
    .from(localTerminals)
    .where(
      and(
        eq(localTerminals.state, "pending"),
        inArray(localTerminals.pendingReason, ["host_offline", "capacity"]),
        lt(localTerminals.updatedAt, cutoff),
      ),
    )
    .orderBy(...QUEUE_ORDER);
  let started = 0;
  const online = new Map<string, boolean>();
  for (const row of parked) {
    let up = online.get(row.hostId);
    if (up === undefined) {
      up = await relay.isHostOnline(row.hostId);
      online.set(row.hostId, up);
    }
    if (!up) continue;
    const spawned = await trySpawn(row);
    if (spawned && spawned.state !== "pending") started++;
  }
  return started;
}

/** Sweeper: fail `launching` rows whose daemon never acked the spawn. */
export async function sweepStuckLaunching(): Promise<void> {
  const cutoff = new Date(Date.now() - LOCAL_LAUNCH_TIMEOUT_MS);
  const stuck = await db
    .select()
    .from(localTerminals)
    .where(and(eq(localTerminals.state, "launching"), lt(localTerminals.updatedAt, cutoff)));
  for (const row of stuck) {
    // An API outage can lose the spawn acknowledgement while the PTY lives.
    // Wait for the daemon's authoritative hello; do not offer a duplicate retry.
    if (!(await relay.isHostOnline(row.hostId))) continue;
    logger.warn({ terminalId: row.id, hostId: row.hostId }, "local: spawn timed out");
    // CAS: a `started` frame racing the sweep wins the row instead of being
    // clobbered back to error.
    await transitionTerminal(row.id, ["launching"], {
      state: "error",
      errorMessage: "Spawn timed out — host did not acknowledge",
      endedAt: new Date(),
    });
  }
}

function lastPathSegment(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/** Last time each terminal's interaction was written, to write at most once a minute. */
const interactionWrittenAt = new Map<string, number>();
const INTERACTION_WRITE_INTERVAL_MS = 60_000;

/**
 * A person typed into the terminal: stamp `last_interacted_at`, which lists
 * order by (then creation), so a session doesn't move around just because
 * its agent flips between working and needing you. Opening a session doesn't
 * count — the row would jump under the click. Throttled to one write a minute.
 */
export async function noteInteraction(terminalId: string): Promise<void> {
  const now = Date.now();
  const last = interactionWrittenAt.get(terminalId);
  if (last !== undefined && now - last < INTERACTION_WRITE_INTERVAL_MS) return;
  if (interactionWrittenAt.size > 5000) {
    for (const [id, at] of interactionWrittenAt) {
      if (now - at > INTERACTION_WRITE_INTERVAL_MS) interactionWrittenAt.delete(id);
    }
  }
  try {
    // Written only when the stored stamp is a minute old (whichever instance
    // wrote it); either way this instance's throttle starts from the stamp
    // as stored, not from now.
    const [written] = await db
      .update(localTerminals)
      .set({ lastInteractedAt: new Date(now) })
      .where(
        and(
          eq(localTerminals.id, terminalId),
          or(
            isNull(localTerminals.lastInteractedAt),
            lt(localTerminals.lastInteractedAt, new Date(now - INTERACTION_WRITE_INTERVAL_MS)),
          ),
        ),
      )
      .returning();
    if (written) {
      interactionWrittenAt.set(terminalId, written.lastInteractedAt?.getTime() ?? now);
      await publishLocalChanged({
        terminalId: written.id,
        hostId: written.hostId,
        userId: written.userId,
      });
      return;
    }
    const [stored] = await db
      .select({ lastInteractedAt: localTerminals.lastInteractedAt })
      .from(localTerminals)
      .where(eq(localTerminals.id, terminalId));
    if (stored?.lastInteractedAt) {
      interactionWrittenAt.set(terminalId, stored.lastInteractedAt.getTime());
    }
  } catch (err) {
    logger.warn({ err, terminalId }, "local: failed to record interaction");
  }
}
