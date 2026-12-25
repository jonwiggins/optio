import { createHash } from "node:crypto";
import type {
  LocalDaemonMessage,
  LocalServerMessage,
  LocalSessionExportInfo,
  LocalTranscriptEntry,
} from "@optio/shared";

type Request = Extract<LocalServerMessage, { type: "session-export" }>;
type Result = Extract<LocalDaemonMessage, { type: "session-export-result" }>;

/** A machine with one closed session, answering `session-export` as the daemon does. */
export function exportingMachine(input: {
  sessionId: string;
  dir: string;
  info?: Partial<LocalSessionExportInfo>;
  transcript?: string;
  entries?: Array<Partial<LocalTranscriptEntry>>;
  partBytes?: number;
}) {
  const transcript = Buffer.from(
    input.transcript ??
      JSON.stringify({ type: "user", cwd: input.dir, sessionId: input.sessionId }) + "\n",
  );
  const partBytes = input.partBytes ?? 40;
  const info = (): LocalSessionExportInfo => ({
    agent: "claude-code",
    sessionId: input.sessionId,
    dir: input.dir,
    lastActivityAt: "2026-12-01T00:00:00.000Z",
    size: transcript.length,
    dirty: false,
    unpushedCommits: 0,
    ...input.info,
  });
  const machine = {
    asked: [] as Request[],
    /** Return an answer to give instead. */
    override: undefined as ((msg: Request) => Partial<Result> | undefined) | undefined,
    answer(msg: Request): Result {
      machine.asked.push(msg);
      const reply = (rest: Partial<Result>): Result => ({
        type: "session-export-result",
        requestId: msg.requestId,
        ...rest,
      });
      const instead = machine.override?.(msg);
      if (instead) return reply(instead);
      if (msg.op === "inspect") return reply({ info: info() });
      if (msg.op === "open") return reply({ exportId: "export-1", info: info() });
      if (msg.op === "close") return reply({ done: true });
      const offset = msg.offset ?? 0;
      if (msg.op === "read") {
        const part = transcript.subarray(offset, offset + partBytes);
        const done = offset + part.length === transcript.length;
        return reply({
          dataB64: part.toString("base64"),
          done,
          ...(done ? { sha256: createHash("sha256").update(transcript).digest("hex") } : {}),
        });
      }
      const all = (input.entries ?? []).map((e, i) => ({
        seq: i + 1,
        role: "user",
        kind: "text",
        text: "",
        at: "2026-12-01T00:00:00.000Z",
        ...e,
      })) as LocalTranscriptEntry[];
      return reply({ entries: all.slice(offset, offset + 2), done: offset + 2 >= all.length });
    },
  };
  return machine;
}
