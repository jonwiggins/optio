import { expect, it } from "vitest";
import { messageFrame, relayedOrigin } from "./turn-origin.js";

it("never sends a message nobody typed as a frame older apps draw as the person's words", () => {
  expect(messageFrame("person", "Hi", { requestId: "r" })).toMatchObject({
    type: "user_message",
    content: "Hi",
  });
  for (const origin of ["agent", "team", "board"] as const) {
    const frame = messageFrame(origin, "Merge it", { requestId: "r" });
    // Both released apps draw this type as a neutral row, live (`summary`) and
    // in history (`content`), and drop a type they don't know.
    expect(frame).toMatchObject({ type: "action_result", success: true, origin, requestId: "r" });
    expect(frame).not.toHaveProperty("actionId");
    expect(frame).toHaveProperty("summary", frame.content);
    expect(frame.content).toContain("Merge it");
    expect(relayedOrigin(frame)).toBe(origin);
  }
  expect(messageFrame("team", "2 of 2 done").content).toContain("agent team");
  expect(relayedOrigin({ type: "action_result", success: true })).toBeNull();
});
