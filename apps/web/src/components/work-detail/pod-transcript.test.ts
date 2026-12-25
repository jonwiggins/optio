import { expect, it } from "vitest";
import { podTranscript } from "./pod-transcript";

const timestamp = "2026-12-15T10:00:00Z";
const call = { timestamp, stream: "stdout", logType: "tool_use", content: "Running a tool" };
const result = { ...call, logType: "tool_result", content: "Tool returned a result" };

it("pairs adjacent anonymous notices without reading hidden metadata", () => {
  const entries = podTranscript(
    [
      { ...call, metadata: { frame: { command: "private command" } } },
      result,
      call,
      { ...call, logType: "text", content: "Done" },
      result,
    ],
    [{ timestamp, text: "Test", status: "sent" }],
    "Test",
  );
  expect(entries[0]).toMatchObject({ role: "user", source: "prompt" });
  expect(entries[1]?.toolUseId).toBeTruthy();
  expect(entries[2]?.toolUseId).toBe(entries[1]?.toolUseId);
  expect(entries[3]?.toolUseId).toBeNull();
  expect(entries[5]?.toolUseId).toBeNull();
  expect(JSON.stringify(entries)).not.toContain("private command");
});

it("keeps repeated tool IDs separate across turns and surfaces errors", () => {
  const metadata = { toolUseId: "1" };
  const later = "2026-12-15T10:01:00Z";
  const entries = podTranscript(
    [
      { ...call, metadata },
      { ...result, metadata },
      { ...call, timestamp: later, metadata },
      { ...result, timestamp: later, metadata, stream: "stderr" },
      { ...result, timestamp: later, logType: "error", content: "Agent stopped" },
    ],
    [{ timestamp: later, text: "Again", status: "sent" }],
  );
  expect(entries[0]?.toolUseId).not.toBe(entries[3]?.toolUseId);
  expect(entries[4]).toMatchObject({ toolUseId: entries[3]?.toolUseId, isError: true });
  expect(entries[5]).toMatchObject({ role: "system", isError: true, text: "Agent stopped" });
});

it("does not guess among parallel calls or steal a later explicit match", () => {
  const first = { ...call, metadata: { toolUseId: "a" } };
  const second = { ...call, metadata: { toolUseId: "b" } };
  const parallel = podTranscript([first, second, result, result], []);
  expect(parallel[2]?.toolUseId).toBeNull();
  expect(parallel[3]?.toolUseId).toBeNull();
  const explicit = podTranscript([first, result, { ...result, metadata: first.metadata }], []);
  expect(explicit[1]?.toolUseId).toBeNull();
  expect(explicit[2]?.toolUseId).toBe(explicit[0]?.toolUseId);
});

it("does not show what other agents wrote as the person's words", () => {
  const entries = podTranscript(
    [],
    [
      { timestamp, text: "Mine", status: "sent", origin: "person" },
      { timestamp, text: "2 reports", status: "sent", origin: "team" },
      { timestamp, text: "Older", status: "sent" },
    ],
  );
  expect(entries.map((e) => e.role)).toEqual(["user", "system", "user"]);
});
