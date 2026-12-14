import { CLAIM_SESSION_ID_RE, type LocalTerminal } from "@optio/shared";
import {
  acquireLock,
  loadPairings,
  pairingsExist,
  selectPairing,
  SessionOwners,
  type Pairing,
} from "../config/pairings.js";
import { localServer, pairServer, verifiedClient, type PairOptions } from "./pairing.js";
import { servePairing } from "./daemon.js";

interface DaemonOptions {
  connection: PairOptions;
  remoteDirs?: boolean;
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
      if (pairingsExist() || opts.connection.server || opts.connection.apiKey)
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
      const first = await pairServer(
        opts.pairing ?? "default",
        opts.connection,
        { execute: true, remoteDirs: opts.remoteDirs !== false, refreshClaude: false },
        "first",
      );
      if (first.hostId) {
        // Restore only the approved legacy host's known terminal/session
        // associations. Later pairings never get to supply this mapping.
        const client = await verifiedClient(first);
        const { terminals } = await client.get<{ terminals: LocalTerminal[] }>(
          "/api/local/terminals?hostId=" + encodeURIComponent(first.hostId),
        );
        for (const terminal of terminals) {
          if (
            terminal.userId === first.userId &&
            terminal.workspaceId === first.workspaceId &&
            terminal.hostId === first.hostId &&
            terminal.agentSessionId &&
            CLAIM_SESSION_ID_RE.test(terminal.agentSessionId)
          ) {
            owners.bind(first.id, terminal.agentSessionId, terminal.id);
          }
        }
      }
    }
    const scoped =
      provisioned ??
      (opts.pairing || opts.dirs?.length || opts.name || opts.connection.server
        ? selectPairing(opts.pairing)
        : undefined);
    if (opts.connection.server && scoped?.server !== localServer(opts.connection.server))
      throw new Error("This server isn't paired here. Use optio local pair.");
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
