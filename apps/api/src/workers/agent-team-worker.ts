/**
 * The agent-team sweep (services/agent-teams.ts): notices members that have
 * finished, ends the ones that are done, expired or whose team is over, and
 * hands their reports on. One BullMQ job scheduler for all instances, under a
 * lease; every step claims its rows, so an overlap does nothing twice.
 */
import { Queue, Worker } from "bullmq";
import { parseIntEnv } from "@optio/shared";
import { logger } from "../logger.js";
import { sweepTeams } from "../services/agent-teams.js";
import { withLease } from "../services/lease-service.js";
import { getBullMQOptions } from "../services/redis-config.js";

const QUEUE = "agent-team-sweep";

export function startAgentTeamWorker(): { close(): Promise<void> } {
  const every = parseIntEnv("OPTIO_TEAM_SWEEP_INTERVAL", 5_000);
  const options = getBullMQOptions();
  const queue = new Queue(QUEUE, { ...options });
  queue
    .upsertJobScheduler(
      QUEUE,
      { every },
      { name: "sweep", opts: { removeOnComplete: { count: 20 }, removeOnFail: { count: 20 } } },
    )
    .catch((err) => logger.error({ err }, "agent team sweep: could not schedule"));
  const worker = new Worker(
    QUEUE,
    async () => {
      await withLease("sweep:agent-teams", () => sweepTeams(), { ttlMs: 60_000 });
    },
    { ...options, concurrency: 1 },
  );
  worker.on("failed", (_job, err) => logger.warn({ err }, "agent team sweep failed"));
  return {
    async close() {
      await worker.close();
      await queue.close();
    },
  };
}
