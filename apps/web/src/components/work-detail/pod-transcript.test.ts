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

it("shows the start of a message somebody else sent on its folded line", () => {
  const line = (origin: string, content: string) =>
    podTranscript([{ ...call, logType: "info", content, metadata: { frame: { origin } } }], [])[0]!;
  expect(line("agent", "Message from another agent:\n\nRun 42 passed.\nMore")).toMatchObject({
    role: "system",
    text: "Message from another agent: Run 42 passed. More\nRun 42 passed.\nMore",
  });
  const posts =
    "@atlas wrote (post 1a2b):\n> The disk was full.\n\n@vega wrote (post 3c4d):\n> Yes.";
  const board = line("board", "From the message board, lab / #team\n\n" + posts);
  expect(board.text.split("\n")[0]).toBe(
    "From the message board, lab / #team: The disk was full. Yes.",
  );
  expect(board.text).toContain(posts);
  expect(line("team", "Report from your agent team:\n\n" + "x".repeat(200)).text).toContain("x…\n");
  // Optio's own notices stay as they are.
  expect(podTranscript([{ ...call, logType: "info", content: "a\n\nb" }], [])[0]!.text).toBe(
    "a\n\nb",
  );
});
