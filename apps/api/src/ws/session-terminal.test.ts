import { describe, expect, it } from "vitest";
import { REPO_READY_MARKER_SETUP } from "../utils/pod-env.js";
import { buildSessionTerminalSetupScript } from "./session-terminal.js";

describe("session terminal setup script readiness gate", () => {
  const build = () =>
    buildSessionTerminalSetupScript({
      agentShell: false,
      sessionId: "session-1",
      worktreePath: "/workspace/repo",
      branch: "main",
      shellName: "session-session-1",
      terminal: false,
    });

  it("gates on the marker protocol the pod's init script speaks", () => {
    const script = build();
    expect(script).toContain(REPO_READY_MARKER_SETUP[0]);
    expect(script).toContain(REPO_READY_MARKER_SETUP[1]);
    expect(script).toContain(
      "for i in $(seq 1 60); do optio_ready_marker_ready && break; sleep 1; done",
    );
    expect(script).toContain('optio_ready_marker_ready || { echo "Repo not ready"; exit 1; }');
    expect(script).not.toContain("[ -f /workspace/.ready ]");
    expect(script).not.toContain('[ -f "/workspace/.ready-$(hostname)" ]');
  });

  it("does not gate the agent shell on a repo readiness marker", () => {
    const script = buildSessionTerminalSetupScript({
      agentShell: true,
      sessionId: "session-1",
      worktreePath: "/workspace/repo",
      branch: "main",
      shellName: "session-session-1-terminal-1",
      terminal: true,
    });
    expect(script).not.toContain("OPTIO_READY_MARKER_FILE");
  });
});
