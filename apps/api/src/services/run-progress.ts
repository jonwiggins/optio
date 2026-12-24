/**
 * Quiet work (issue #1014): telling a run that is silent because the
 * command its agent waits on is busy — a commit hook's typecheck, a test
 * suite — from one that is stuck. The harness prints nothing until the
 * command returns, so the output alone cannot say; a running pod and an
 * open stream say nothing either. What does is the run's processes using
 * CPU: the worker streaming a run reads its process tree's CPU time now and
 * then while the output is silent (`probeRun`, run-protocol.ts), and each
 * reading that shows real work since the one before is recorded on the run
 * row (`last_progress_at`). The reconciler weighs it against the stall
 * threshold and the quiet-work limit (`assessStall` in @optio/shared), so a
 * process that spins without ever printing is still bounded.
 *
 * A reading belongs to one attempt: its supervisor's pid and start time. A
 * run that ended or was lost has none, and the write is the caller's,
 * conditional on still holding the attempt.
 */
import type { ContainerRuntime, RunProbe } from "@optio/container-runtime";
import type { ContainerHandle } from "@optio/shared";
import { logger } from "../logger.js";
import type { AttachmentHold } from "./run-attachment.js";
import {
  quietWorkMinCpuFraction,
  quietWorkProbeIntervalMs,
  stallQuietWorkLimitMs,
} from "./stall-settings.js";

/**
 * Judges successive readings of one attempt: whether the run's processes
 * did real work between the last two.
 */
export class QuietWorkJudge {
  private previous: RunProbe | null = null;

  constructor(
    private readonly opts: {
      /** The attempt's supervisor, when known: any other's reading is not this run's. */
      pid: number | null;
      /** The share of one core that counts as work. */
      minCpuFraction: number;
    },
  ) {}

  /** Forgets the baseline: the next reading starts a measurement of its own. */
  reset(): void {
    this.previous = null;
  }

  observe(reading: RunProbe | null): boolean {
    if (!reading || (this.opts.pid !== null && reading.pid !== this.opts.pid)) {
      this.previous = null;
      return false;
    }
    const previous = this.previous;
    this.previous = reading;
    if (!previous) return false;
    if (previous.pid !== reading.pid || previous.startTime !== reading.startTime) return false;
    const elapsedMs = reading.uptimeMs - previous.uptimeMs;
    // The total goes down when a process leaves the tree with its children's
    // time (orphaned to pid 1): no evidence either way.
    const cpuMs = ((reading.cpuTicks - previous.cpuTicks) * 1000) / reading.ticksPerSecond;
    if (elapsedMs <= 0 || cpuMs <= 0) return false;
    return cpuMs >= elapsedMs * this.opts.minCpuFraction;
  }
}

export interface QuietWorkWatch {
  /** The run printed something: its output is its sign of life, and no reading spans it. */
  noteOutput(): void;
  /** The stream ended: no more readings, and none in flight is recorded. */
  stop(): void;
}

export interface QuietWorkWatchInput {
  /** One reading of the run's process tree; null when there is none. */
  probe(): Promise<RunProbe | null>;
  /** The run's processes were seen working at `at`: persist it for this attempt. */
  record(at: Date): Promise<unknown>;
  /** The attempt's supervisor pid, when known. */
  pid: number | null;
  intervalMs: number;
  minCpuFraction: number;
  log?: typeof logger;
}

/**
 * Reads a streaming run's processes every `intervalMs` while its output is
 * silent, and records each reading that shows work. A run that printed since
 * the last tick is not read at all; one reading at a time.
 */
export function watchQuietWork(input: QuietWorkWatchInput): QuietWorkWatch {
  const log = input.log ?? logger;
  const judge = new QuietWorkJudge({ pid: input.pid, minCpuFraction: input.minCpuFraction });
  let sawOutput = false;
  let reading = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped || reading) return;
    if (sawOutput) {
      sawOutput = false;
      judge.reset();
      return;
    }
    reading = true;
    try {
      let probe: RunProbe | null;
      try {
        probe = await input.probe();
      } catch (err) {
        judge.reset();
        log.debug({ err }, "Could not read the run's processes");
        return;
      }
      if (stopped) return;
      if (sawOutput) {
        judge.reset();
        return;
      }
      if (!judge.observe(probe)) return;
      await input.record(new Date());
    } catch (err) {
      log.warn({ err }, "Could not record the run's quiet work");
    } finally {
      reading = false;
    }
  };

  const timer = setInterval(() => void tick(), input.intervalMs);
  timer.unref?.();
  return {
    noteOutput() {
      sawOutput = true;
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/**
 * The watch for a run a worker streams, or null when quiet work does not
 * count here (`OPTIO_STALL_QUIET_WORK_LIMIT_MS` at or below the run's
 * threshold: only output keeps it alive).
 */
export function watchRunQuietWork(input: {
  runtime: ContainerRuntime;
  handle: ContainerHandle;
  runId: string;
  runDir: string;
  hold: AttachmentHold;
  /** The run's stall threshold (`stallThresholdMs`). */
  thresholdMs: number;
  record(at: Date): Promise<unknown>;
  log?: typeof logger;
}): QuietWorkWatch | null {
  if (stallQuietWorkLimitMs() <= input.thresholdMs) return null;
  return watchQuietWork({
    probe: () => input.runtime.probeRun(input.handle, { runId: input.runId, runDir: input.runDir }),
    record: input.record,
    pid: input.hold.agent?.pid ?? null,
    intervalMs: quietWorkProbeIntervalMs(input.thresholdMs),
    minCpuFraction: quietWorkMinCpuFraction(),
    log: input.log,
  });
}
