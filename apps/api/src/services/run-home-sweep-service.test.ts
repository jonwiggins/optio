import { describe, expect, it } from "vitest";
import { parseRunHomeList, removable, removeRunHomesScript } from "./run-home-sweep-service.js";

describe("run-home sweep", () => {
  it("parses the pod's listing, skipping names that are not run ids", () => {
    expect(
      parseRunHomeList(
        [
          "0f2e1c1a-1111-4222-8333-444444444444 1234",
          "../etc 0",
          "turn-7 0",
          "",
          "weird name 9",
          "abc",
        ].join("\n"),
      ),
    ).toEqual([
      { runId: "0f2e1c1a-1111-4222-8333-444444444444", outputBytes: 1234 },
      { runId: "turn-7", outputBytes: 0 },
    ]);
  });

  it("removes a non-protocol run's home at once, a protocol run's once drained or an hour later", () => {
    const now = Date.now();
    const recent = new Date(now - 60_000);
    const old = new Date(now - 2 * 60 * 60_000);
    const base = { id: "r", finishedAt: recent };
    expect(removable({ ...base, protocol: false, consumedBytes: 0 }, 500, now)).toBe(true);
    expect(removable({ ...base, protocol: true, consumedBytes: 500 }, 500, now)).toBe(true);
    expect(removable({ ...base, protocol: true, consumedBytes: 499 }, 500, now)).toBe(false);
    expect(
      removable({ ...base, protocol: true, consumedBytes: 0, finishedAt: old }, 500, now),
    ).toBe(true);
    expect(
      removable({ ...base, protocol: true, consumedBytes: 0, finishedAt: null }, 500, now),
    ).toBe(false);
  });

  it("keeps a run's home while its supervisor is alive, and prints only the ids it removed", () => {
    const script = removeRunHomesScript(["run-a", "run-b"]).split("\n");
    expect(script).toContain("optio_run_pid() {");
    expect(script.slice(-2)).toEqual([
      "optio_run_pid '/home/agent/optio/runs/run-a' >/dev/null || { rm -rf '/home/agent/optio/runs/run-a' && echo 'run-a'; }",
      "optio_run_pid '/home/agent/optio/runs/run-b' >/dev/null || { rm -rf '/home/agent/optio/runs/run-b' && echo 'run-b'; }",
    ]);
  });
});
