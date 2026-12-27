import { and, eq, getTableColumns, isNull, lt, sql } from "drizzle-orm";
import {
  normalizeRepoUrl,
  LOCAL_HOST_OFFLINE_AFTER_MS,
  type AgentLimitWindow,
  type LocalAgentModel,
  type LocalHostAgentLimits,
  type LocalHostAgentModels,
  type LocalHostDir,
} from "@optio/shared";
import { db } from "../db/client.js";
import { localHosts, localTerminals, tasks, workDefinitions } from "../db/schema.js";
import { logger } from "../logger.js";
import { revokeApiKey } from "./api-key-service.js";
import { publishLocalChanged } from "./event-bus.js";
import * as relay from "./local-relay.js";
import { isAuthDisabled } from "./oauth/index.js";

export type LocalHostRow = typeof localHosts.$inferSelect;

/** Content-free nudge so the cockpit / issues page refresh host online state. */
async function notifyHostChanged(host: {
  id: string;
  userId: string | null;
  state: "online" | "offline";
  name: string;
}): Promise<void> {
  await publishLocalChanged({ terminalId: null, hostId: host.id, userId: host.userId }).catch(
    (err) => logger.warn({ err, hostId: host.id }, "local: failed to publish host change"),
  );
  // iOS + Android: Watch phase + one-shot "laptop unreachable" alert (no-op unless APNs or FCM is configured).
  import("./glance-service.js")
    .then(({ onLocalHostChanged }) => onLocalHostChanged(host))
    .catch((err) => logger.warn({ err, hostId: host.id }, "local: glance host hook failed"));
}

const HOST_CHANGE_COLUMNS = {
  id: localHosts.id,
  userId: localHosts.userId,
  state: localHosts.state,
  name: localHosts.name,
};

/** Ownership scope: rows with null userId belong to the auth-disabled dev user. */
function ownedBy(userId: string | null | undefined) {
  return userId ? eq(localHosts.userId, userId) : isNull(localHosts.userId);
}

/**
 * True when `userId` may act on `host`. Null-owner rows only exist in
 * auth-disabled dev installs; they're reachable exactly when auth is disabled
 * (one implicit user) — never by an arbitrary authenticated user in a
 * production install that was previously run without auth.
 */
export function canAccessHost(host: LocalHostRow, userId: string | null | undefined): boolean {
  if (host.userId) return host.userId === (userId ?? null);
  return isAuthDisabled();
}

export interface RegisterHostInput {
  userId: string | null;
  workspaceId: string | null;
  name?: string;
  hostname: string;
  platform: string;
  arch?: string;
  daemonVersion?: string;
  dirs: LocalHostDir[];
  /** The id this server gave the daemon last time (it keeps one per server). */
  hostId?: string;
}

/**
 * Daemon pairing. The machine is the row whose id its daemon was given last
 * time, so a laptop keeps its terminals, automations, and resumable
 * sessions when its hostname changes (macOS renames itself as it moves
 * between networks); failing that, the caller's row with this hostname;
 * failing that, a new row.
 */
export async function registerHost(input: RegisterHostInput): Promise<LocalHostRow> {
  const dirs = sanitizeDirs(input.dirs);
  const [byName] = await db
    .select()
    .from(localHosts)
    .where(and(ownedBy(input.userId), eq(localHosts.hostname, input.hostname)));

  let existing: LocalHostRow | undefined = byName;
  let hostname = input.hostname;
  if (input.hostId && input.hostId !== byName?.id) {
    const [claimed] = await db
      .select()
      .from(localHosts)
      .where(and(ownedBy(input.userId), eq(localHosts.id, input.hostId)));
    if (claimed) {
      if (byName && (await relay.isHostOnline(byName.id))) {
        // Another of the caller's computers is connected under this name
        // right now: keep the two apart, and this one keeps its old name.
        hostname = claimed.hostname;
      } else if (byName) {
        // The row this machine got under this name before daemons sent their
        // id (it has since been renamed and back): fold it in.
        await mergeHosts(byName.id, claimed.id);
      }
      existing = claimed;
    }
  }

  if (existing) {
    const renamed = existing.hostname !== hostname;
    const [updated] = await db
      .update(localHosts)
      .set({
        hostname,
        // A name that was only ever the hostname follows it; one someone
        // chose stays.
        name:
          input.name ?? (renamed && existing.name === existing.hostname ? hostname : existing.name),
        platform: input.platform,
        arch: input.arch ?? existing.arch,
        daemonVersion: input.daemonVersion ?? existing.daemonVersion,
        dirs: keepWorkspaceCheckout(existing, dirs),
        workspaceId: input.workspaceId ?? existing.workspaceId,
        updatedAt: new Date(),
      })
      .where(eq(localHosts.id, existing.id))
      .returning();
    return updated;
  }

  const [created] = await db
    .insert(localHosts)
    .values({
      userId: input.userId,
      workspaceId: input.workspaceId,
      name: input.name ?? input.hostname,
      hostname: input.hostname,
      platform: input.platform,
      arch: input.arch,
      daemonVersion: input.daemonVersion,
      dirs,
    })
    .returning();
  return created;
}

/** A daemon connection holds the host's lease (local-relay.ts `hostLeaseKey`). */
const liveLease = sql<boolean>`EXISTS (
  SELECT 1 FROM "leases"
  WHERE "leases"."key" = 'local-host:' || "local_hosts"."id"::text AND "leases"."expires_at" > now())`;
/** No daemon connection holds it. */
const noLiveLease = sql`NOT ${liveLease}`;

const HOST_WITH_LEASE = { ...getTableColumns(localHosts), live: liveLease };

/**
 * Online is one answer everywhere: with several API instances it is the
 * host's lease, read with the row, so every instance says the same. The
 * `state` column stays the last-known state the online / offline alerts
 * and the sweep go by. (Without a cluster, the column is all there is.)
 */
function withLiveState({ live, ...host }: LocalHostRow & { live: boolean }): LocalHostRow {
  return relay.isLocalClusterEnabled() ? { ...host, state: live ? "online" : "offline" } : host;
}

export async function getHost(id: string): Promise<LocalHostRow | null> {
  const [row] = await db.select(HOST_WITH_LEASE).from(localHosts).where(eq(localHosts.id, id));
  return row ? withLiveState(row) : null;
}

export async function listHosts(userId: string | null | undefined): Promise<LocalHostRow[]> {
  const rows = await db.select(HOST_WITH_LEASE).from(localHosts).where(ownedBy(userId));
  return rows.map(withLiveState);
}

export async function deleteHost(id: string): Promise<boolean> {
  const deleted = await db.delete(localHosts).where(eq(localHosts.id, id)).returning();
  // A remote workspace's machine: the pairing token Optio minted for it goes
  // with it (docs/remote-workspaces.md), so its daemon can't pair again.
  const [row] = deleted;
  if (row && row.origin !== "machine" && row.pairingTokenId && row.userId) {
    await revokeApiKey(row.pairingTokenId, row.userId).catch((err) =>
      logger.warn({ err, hostId: id }, "local: failed to revoke a workspace's pairing token"),
    );
  }
  return deleted.length > 0;
}

export interface HostMergeResult {
  terminals: number;
  automations: number;
  /** Tasks, scheduled Tasks, and Jobs whose run location named the machine. */
  runLocations: number;
}

/**
 * Fold `sourceId` into `targetId`: one computer that was registered twice
 * (its hostname changed under a daemon that didn't send its id yet).
 * Everything that names the source moves to the target — terminals,
 * automations, and Task / scheduled Task / Job run locations — and the
 * source row goes. Terminals parked for the source are the target's to
 * start: its daemon's next hello flushes them, or the caller does.
 */
export async function mergeHosts(sourceId: string, targetId: string): Promise<HostMergeResult> {
  if (sourceId === targetId) throw new Error("Can't merge a machine into itself");
  const result = await db.transaction(async (tx) => {
    // The machine before its runs, the order a dispatch takes them in.
    await tx
      .select({ id: localHosts.id })
      .from(localHosts)
      .where(eq(localHosts.id, sourceId))
      .for("update");
    const terminals = await tx
      .update(localTerminals)
      .set({ hostId: targetId })
      .where(eq(localTerminals.hostId, sourceId))
      .returning({ id: localTerminals.id });
    const movedDefinitions = await tx
      .update(workDefinitions)
      .set({ localHostId: targetId, updatedAt: new Date() })
      .where(eq(workDefinitions.localHostId, sourceId))
      .returning({ kind: workDefinitions.kind });
    const automations = movedDefinitions.filter((d) => d.kind === "local-blueprint").length;
    const movedTasks = await tx
      .update(tasks)
      .set({ localHostId: targetId })
      .where(eq(tasks.localHostId, sourceId))
      .returning({ id: tasks.id });
    const [source] = await tx
      .delete(localHosts)
      .where(eq(localHosts.id, sourceId))
      .returning({ userId: localHosts.userId });
    return {
      userId: source?.userId ?? null,
      moved: {
        terminals: terminals.length,
        automations,
        runLocations: movedTasks.length + movedDefinitions.length - automations,
      },
    };
  });
  logger.info({ sourceId, targetId, ...result.moved }, "local: merged hosts");
  for (const hostId of [sourceId, targetId]) {
    await publishLocalChanged({ terminalId: null, hostId, userId: result.userId }).catch((err) =>
      logger.warn({ err, hostId }, "local: failed to publish host merge"),
    );
  }
  return result.moved;
}

export async function markHostOnline(
  id: string,
  updates: { dirs?: LocalHostDir[]; daemonVersion?: string; awsProfiles?: string[] },
): Promise<void> {
  if (updates.dirs) {
    const [host] = await db
      .select({ origin: localHosts.origin, dirs: localHosts.dirs })
      .from(localHosts)
      .where(eq(localHosts.id, id));
    if (host) {
      updates = { ...updates, dirs: keepWorkspaceCheckout(host, sanitizeDirs(updates.dirs)) };
    }
  }
  const [row] = await db
    .update(localHosts)
    .set({
      state: "online",
      lastSeenAt: new Date(),
      updatedAt: new Date(),
      ...(updates.dirs ? { dirs: sanitizeDirs(updates.dirs) } : {}),
      ...(updates.daemonVersion ? { daemonVersion: updates.daemonVersion } : {}),
      // Names only, as the machine reported them (bounded, plain names).
      ...(updates.awsProfiles
        ? {
            awsProfiles: [
              ...new Set(
                updates.awsProfiles.filter(
                  (p) => typeof p === "string" && /^[A-Za-z0-9._+=@-]{1,64}$/.test(p),
                ),
              ),
            ].slice(0, 200),
          }
        : {}),
    })
    .where(eq(localHosts.id, id))
    .returning(HOST_CHANGE_COLUMNS);
  if (row) await notifyHostChanged(row);
}

/**
 * The allowlist the daemon reported after changing it on Optio's request
 * (see local-dirs-service.ts). Returns the updated row, or null when the
 * host is gone.
 */
export async function setHostDirs(id: string, dirs: LocalHostDir[]): Promise<LocalHostRow | null> {
  const [row] = await db
    .update(localHosts)
    .set({ dirs: sanitizeDirs(dirs), updatedAt: new Date() })
    .where(eq(localHosts.id, id))
    .returning();
  if (!row) return null;
  await publishLocalChanged({ terminalId: null, hostId: row.id, userId: row.userId }).catch((err) =>
    logger.warn({ err, hostId: row.id }, "local: failed to publish host dirs change"),
  );
  // As every read returns it: online from the lease.
  return getHost(row.id);
}

/**
 * The host's daemon disconnected. Not marked when the host's lease is live —
 * the daemon already reconnected, to this instance or another, and its new
 * connection holds it (the closing one released its own first).
 */
/** Settings a person changes on the Machines page. */
export interface UpdateHostInput {
  name?: string;
  maxConcurrentAgents?: number;
}

export async function updateHost(id: string, input: UpdateHostInput): Promise<LocalHostRow | null> {
  const set: Partial<typeof localHosts.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name;
  if (input.maxConcurrentAgents !== undefined) set.maxConcurrentAgents = input.maxConcurrentAgents;
  const [row] = await db.update(localHosts).set(set).where(eq(localHosts.id, id)).returning();
  return row ? await getHost(row.id) : null;
}

export async function markHostOffline(id: string): Promise<void> {
  const [row] = await db
    .update(localHosts)
    .set({ state: "offline", updatedAt: new Date() })
    .where(and(eq(localHosts.id, id), noLiveLease))
    .returning(HOST_CHANGE_COLUMNS);
  if (row) await notifyHostChanged(row);
}

/** Heartbeat from the daemon ping loop. */
export async function touchHost(id: string): Promise<void> {
  await db
    .update(localHosts)
    .set({ lastSeenAt: new Date(), state: "online", updatedAt: new Date() })
    .where(eq(localHosts.id, id));
}

function cleanWindow(raw: unknown): AgentLimitWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const w = raw as Record<string, unknown>;
  if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) return null;
  const resets =
    typeof w.resetsAt === "string" && !isNaN(Date.parse(w.resetsAt))
      ? new Date(w.resetsAt).toISOString()
      : null;
  return {
    usedPercent: Math.max(0, Math.min(100, w.usedPercent)),
    windowMinutes:
      typeof w.windowMinutes === "number" && Number.isFinite(w.windowMinutes)
        ? Math.max(0, Math.round(w.windowMinutes))
        : null,
    resetsAt: resets,
  };
}

/** Validate a daemon-supplied limits report; unknown agents are dropped. */
function sanitizeAgentLimits(input: unknown): LocalHostAgentLimits {
  const out: LocalHostAgentLimits = {};
  if (!input || typeof input !== "object") return out;
  const codex = (input as Record<string, unknown>).codex;
  if (codex && typeof codex === "object") {
    const c = codex as Record<string, unknown>;
    const primary = cleanWindow(c.primary);
    const secondary = cleanWindow(c.secondary);
    const observed =
      typeof c.observedAt === "string" && !isNaN(Date.parse(c.observedAt))
        ? new Date(c.observedAt).toISOString()
        : null;
    if ((primary || secondary) && observed) {
      out.codex = {
        primary,
        secondary,
        planType: typeof c.planType === "string" ? c.planType.slice(0, 40) : null,
        observedAt: observed,
      };
    }
  }
  return out;
}

export async function handleAgentLimits(hostId: string, limits: unknown): Promise<void> {
  const clean = sanitizeAgentLimits(limits);
  const [row] = await db
    .update(localHosts)
    .set({ agentLimits: clean, updatedAt: new Date() })
    .where(eq(localHosts.id, hostId))
    .returning();
  if (row) {
    await publishLocalChanged({ terminalId: null, hostId: row.id, userId: row.userId }).catch(
      (err) => logger.warn({ err }, "local: failed to publish host limits change"),
    );
  }
}

const EFFORT_NAME = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_AGENT_MODELS = 50;

/** Validate a daemon-supplied model catalog report; unknown agents are dropped. */
function sanitizeAgentModels(input: unknown): LocalHostAgentModels {
  const out: LocalHostAgentModels = {};
  const codex = (input as { codex?: unknown } | null)?.codex as
    { models?: unknown; fetchedAt?: unknown } | undefined;
  if (!codex || typeof codex !== "object" || !Array.isArray(codex.models)) return out;
  const models: LocalAgentModel[] = [];
  const seen = new Set<string>();
  for (const raw of codex.models.slice(0, MAX_AGENT_MODELS)) {
    const m = raw as Record<string, unknown>;
    const id = typeof m?.id === "string" ? m.id.trim() : "";
    if (!id || id.length > 100 || !/^[\w.:/-]+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = typeof m.label === "string" ? m.label.trim().slice(0, 100) : "";
    const description = typeof m.description === "string" ? m.description.trim().slice(0, 300) : "";
    const efforts = Array.isArray(m.efforts)
      ? [
          ...new Set(
            m.efforts.filter((e): e is string => typeof e === "string" && EFFORT_NAME.test(e)),
          ),
        ]
      : [];
    const def = m.defaultEffort;
    models.push({
      id,
      label: label || id,
      ...(description ? { description } : {}),
      efforts: efforts.slice(0, 12),
      defaultEffort: typeof def === "string" && EFFORT_NAME.test(def) ? def : null,
    });
  }
  const fetchedAt =
    typeof codex.fetchedAt === "string" && !isNaN(Date.parse(codex.fetchedAt))
      ? new Date(codex.fetchedAt).toISOString()
      : new Date().toISOString();
  if (models.length > 0) out.codex = { models, fetchedAt };
  return out;
}

export async function handleAgentModels(hostId: string, models: unknown): Promise<void> {
  const clean = sanitizeAgentModels(models);
  if (!clean.codex) return;
  await db
    .update(localHosts)
    .set({ agentModels: clean, updatedAt: new Date() })
    .where(eq(localHosts.id, hostId));
}

/**
 * The Codex model catalog to offer a user: the one `hostId`'s daemon last
 * reported (a run on that machine uses its Codex), else the most recently
 * read among the user's machines. Null when no machine has reported one.
 */
export async function codexModelsFor(
  userId: string | null | undefined,
  hostId?: string | null,
): Promise<{ host: LocalHostRow; codex: NonNullable<LocalHostAgentModels["codex"]> } | null> {
  const hosts = await listHosts(userId);
  const pick = (h: LocalHostRow) => h.agentModels?.codex;
  if (hostId) {
    const host = hosts.find((h) => h.id === hostId);
    const codex = host ? pick(host) : undefined;
    if (host && codex) return { host, codex };
  }
  let best: { host: LocalHostRow; codex: NonNullable<LocalHostAgentModels["codex"]> } | null = null;
  for (const host of hosts) {
    const codex = pick(host);
    if (codex && (!best || codex.fetchedAt > best.codex.fetchedAt)) best = { host, codex };
  }
  return best;
}

/** Mark hosts offline whose daemon stopped pinging. Returns affected ids. */
export async function sweepStaleHosts(): Promise<string[]> {
  const cutoff = new Date(Date.now() - LOCAL_HOST_OFFLINE_AFTER_MS);
  const stale = await db
    .update(localHosts)
    .set({ state: "offline", updatedAt: new Date() })
    .where(and(eq(localHosts.state, "online"), lt(localHosts.lastSeenAt, cutoff)))
    .returning(HOST_CHANGE_COLUMNS);
  if (stale.length > 0) {
    logger.info({ hostIds: stale.map((h) => h.id) }, "local: marked stale hosts offline");
    for (const row of stale) await notifyHostChanged(row);
  }
  return stale.map((h) => h.id);
}

/**
 * Mark hosts offline whose lease lapsed: the instance holding their daemon
 * went away without saying so (a killed API pod). Only meaningful with
 * leases (several instances); the sweep worker runs it.
 */
export async function sweepUnownedHosts(): Promise<string[]> {
  const gone = await db
    .update(localHosts)
    .set({ state: "offline", updatedAt: new Date() })
    .where(and(eq(localHosts.state, "online"), noLiveLease))
    .returning(HOST_CHANGE_COLUMNS);
  if (gone.length > 0) {
    logger.info({ hostIds: gone.map((h) => h.id) }, "local: marked unowned hosts offline");
    for (const row of gone) await notifyHostChanged(row);
  }
  return gone.map((h) => h.id);
}

/** The user's most recently seen online host, for blueprints without a pinned host. */
export async function pickOnlineHost(
  userId: string | null | undefined,
): Promise<LocalHostRow | null> {
  const rows = await db
    .select()
    .from(localHosts)
    .where(
      and(
        ownedBy(userId),
        relay.isLocalClusterEnabled() ? liveLease : eq(localHosts.state, "online"),
      ),
    );
  rows.sort((a, b) => (b.lastSeenAt?.getTime() ?? 0) - (a.lastSeenAt?.getTime() ?? 0));
  return rows[0] ?? null;
}

/**
 * A requested working dir is allowed when it equals an allowlisted dir or is
 * nested under one. Pure string check on absolute paths — the server never
 * sees the host's filesystem. `..` segments are rejected outright.
 */
export function isDirAllowed(host: LocalHostRow, dir: string): boolean {
  const requested = stripTrailingSlash(dir);
  if (!requested.startsWith("/") || requested.split("/").includes("..")) return false;
  return (host.dirs ?? []).some((d) => {
    const allowed = stripTrailingSlash(d.path);
    return requested === allowed || requested.startsWith(`${allowed}/`);
  });
}

/** Find the allowlisted dir whose detected git remote matches `repoUrl`. */
export function findHostDirForRepo(host: LocalHostRow, repoUrl: string): string | null {
  const target = normalizeRepoUrl(repoUrl);
  for (const d of host.dirs ?? []) {
    if (d.repoUrl && normalizeRepoUrl(d.repoUrl) === target) return d.path;
  }
  return null;
}

/**
 * A remote workspace's row was registered with its checkout as its one
 * directory (remote-workspace-service.ts `preparePairing`): it stays allowlisted
 * whatever the workspace's daemon reports, so the parked run can start there.
 */
function keepWorkspaceCheckout(
  host: Pick<LocalHostRow, "origin" | "dirs">,
  dirs: LocalHostDir[],
): LocalHostDir[] {
  if (host.origin === "machine") return dirs;
  const kept = (host.dirs ?? []).filter((d) => !dirs.some((n) => n.path === d.path));
  return [...kept, ...dirs].slice(0, 200);
}

function stripTrailingSlash(p: string): string {
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

function sanitizeDirs(dirs: LocalHostDir[]): LocalHostDir[] {
  return (dirs ?? [])
    .filter((d) => typeof d.path === "string" && d.path.startsWith("/"))
    .slice(0, 200)
    .map((d) => ({
      path: stripTrailingSlash(d.path),
      ...(d.repoUrl ? { repoUrl: d.repoUrl } : {}),
    }));
}
