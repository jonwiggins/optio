import { CLAIM_SESSION_ID_RE } from "@optio/shared";
import {
  acquireLock,
  editPairing,
  loadPairings,
  pairingsExist,
  selectPairing,
  SessionOwners,
  type Pairing,
} from "../config/pairings.js";
import {
  checkTarget,
  hasExplicitTarget,
  pairServer,
  verifiedClient,
  type PairOptions,
} from "./pairing.js";
import { servePairing } from "./daemon.js";

interface DaemonOptions {
  connection: PairOptions;
  remoteDirs?: boolean;
  sessionTitles?: boolean;
  dirs?: string[];
  name?: string;
  pairing?: string;
  /** Test and embedded lifecycle. CLI uses SIGINT/SIGTERM. */
  signal?: AbortSignal;
}

export interface Connection {
  pair: Pairing;
  stop: () => void;
  reconnect: () => void;
  current: () => Pairing | undefined;
  canInferRollout: () => boolean;
  owners: SessionOwners;
  provisioned: boolean;
  dirs?: string[];
  name?: string;
  remoteDirs: boolean;
  sessionTitles: boolean;
}

interface OwnerPage {
  hostId: string;
  userId: string | null;
  workspaceId: string | null;
  sessions: { terminalId: string; agentSessionId: string }[];
  nextCursor: string | null;
}

// The old single-server pairing is the only authority for pre-existing
// sessions. Never serve a second peer while that ownership is incomplete.
async function importSessions(pair: Pairing, owners: SessionOwners) {
  if (!pair.hostId || pair.paused)
    throw new Error("Resume the original pairing to finish session migration");
  const current = () =>
    loadPairings().some((p) => p.id === pair.id && p.revision === pair.revision);
  try {
    const client = await verifiedClient(pair, current);
    const path = "/api/local/hosts/" + encodeURIComponent(pair.hostId) + "/session-owners";
    const rows: OwnerPage["sessions"] = [];
    let after: string | null = null;
    do {
      if (!current()) throw new Error("Pairing changed");
      const page: OwnerPage = await client.get<OwnerPage>(path + (after ? "?after=" + after : ""));
      if (
        page.hostId !== pair.hostId ||
        page.userId !== pair.userId ||
        page.workspaceId !== pair.workspaceId ||
        !Array.isArray(page.sessions) ||
        !page.sessions.every(
          (s) =>
            CLAIM_SESSION_ID_RE.test(s.agentSessionId) && CLAIM_SESSION_ID_RE.test(s.terminalId),
        ) ||
        (page.nextCursor !== null &&
          (!CLAIM_SESSION_ID_RE.test(page.nextCursor) ||
            page.nextCursor !== page.sessions.at(-1)?.terminalId ||
            (after && page.nextCursor <= after)))
      ) {
        throw new Error("Invalid session page");
      }
      rows.push(...page.sessions);
      after = page.nextCursor;
    } while (after);
    editPairing(pair, (p) => {
      owners.restore(pair.id, rows);
      delete p.pendingImport;
    });
  } catch (err) {
    throw new Error(
      "Local session migration incomplete. Check the original server and rerun optio local up.",
      { cause: err },
    );
  }
}

// Supervises outbound connections only. Each has its own backoff, PTYs,
// hooks, pending requests and credentials. Never await a peer in this loop.
export async function runDaemon(opts: DaemonOptions): Promise<void> {
  const release = acquireLock("daemon");
  const connections = new Map<string, Connection>();
  let timer: NodeJS.Timeout | undefined;
  try {
    const managed = !!(
      process.env.OPTIO_LOCAL_HOST_ID &&
      process.env.OPTIO_SERVER &&
      process.env.OPTIO_TOKEN
    );
    const owners = new SessionOwners();
    let provisioned: Pairing | undefined;
    if (managed) {
      if (pairingsExist() || opts.pairing || hasExplicitTarget(opts.connection))
        throw new Error("Use a separate configuration for a provisioned workspace");
      provisioned = await pairServer(
        "workspace",
        opts.connection,
        { execute: true, remoteDirs: false, refreshClaude: false },
        "provisioned",
      );
    } else if (!pairingsExist()) {
      // Keep a legacy machine's existing host and folders only for the
      // first, explicitly approved pairing. Never resurrect it after unpair.
      await pairServer(
        opts.pairing ?? "default",
        opts.connection,
        {
          execute: true,
          remoteDirs: opts.remoteDirs !== false,
          refreshClaude: false,
          ...(opts.sessionTitles === false ? { sessionTitles: false } : {}),
        },
        "first",
      );
    }
    // Validate temporary directory/name overrides and all explicit global
    // selectors before attempting any migration or starting a connection.
    const scoped =
      provisioned ??
      (opts.pairing || opts.dirs?.length || opts.name || hasExplicitTarget(opts.connection)
        ? selectPairing(opts.pairing)
        : undefined);
    checkTarget(scoped, opts.connection);
    if (!provisioned) {
      for (const pair of loadPairings()) {
        if (pair.pendingImport) await importSessions(pair, owners);
      }
    }
    const read = () => (provisioned ? [provisioned] : loadPairings());
    const reconcile = () => {
      let pairs: Pairing[];
      try {
        pairs = read();
      } catch {
        pairs = [];
      }
      for (const [id, connection] of connections) {
        const updated = pairs.find((p) => p.id === id);
        if (!updated || updated.grants.execute !== connection.pair.grants.execute) {
          // Revoking execution or removing the pairing terminates only its PTYs.
          connection.stop();
          connections.delete(id);
        } else if (updated.revision !== connection.pair.revision) {
          connection.pair = updated;
          connection.reconnect();
        }
      }
      for (const pair of pairs) {
        if (pair.paused || connections.has(pair.id)) continue;
        const connection: Connection = {
          pair,
          owners,
          provisioned: !!provisioned,
          canInferRollout: () => {
            try {
              return read().filter((p) => p.grants.execute).length === 1;
            } catch {
              return false;
            }
          },
          dirs: scoped?.id === pair.id ? opts.dirs : undefined,
          name: scoped?.id === pair.id ? opts.name : undefined,
          remoteDirs: opts.remoteDirs !== false,
          sessionTitles: opts.sessionTitles !== false,
          current: () => {
            try {
              return read().find((p) => p.id === pair.id);
            } catch {
              return undefined;
            }
          },
          stop: () => {},
          reconnect: () => {},
        };
        connections.set(pair.id, connection);
        void servePairing(connection).catch(() => {
          process.stderr.write(
            "[" + pair.name + "] Could not start connection. Check local configuration.\n",
          );
          connection.stop();
          if (connections.get(pair.id) === connection) connections.delete(pair.id);
        });
      }
    };
    reconcile();
    timer = setInterval(reconcile, 400);
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        opts.signal?.removeEventListener("abort", stop);
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      opts.signal?.addEventListener("abort", stop);
      if (opts.signal?.aborted) stop();
    });
  } finally {
    clearInterval(timer);
    for (const connection of connections.values()) connection.stop();
    release();
  }
}
