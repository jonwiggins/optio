import { describe, expect, it, vi } from "vitest";

vi.mock("../db/client.js", () => ({ db: {} }));

import { REPO_READY_MARKER_SETUP } from "../utils/pod-env.js";
import { buildLegacySessionChatTurnScript } from "./legacy-session-chat-service.js";

describe("legacy session chat turn script readiness gate", () => {
  const build = () =>
    buildLegacySessionChatTurnScript({
      worktreePath: "/workspace/repo",
      authEnv: { ANTHROPIC_API_KEY: "sk-test" },
      passthroughEnv: { OPTIO_API_URL: "https://api.example" },
      sessionId: "session-1",
      fullPrompt: "hello",
      model: "sonnet",
      resumeSessionId: null,
    });

  it("gates on the marker protocol the pod's init script speaks", () => {
    const script = build();
    expect(script).toContain(REPO_READY_MARKER_SETUP[0]);
    expect(script).toContain(REPO_READY_MARKER_SETUP[1]);
    expect(script).toContain(
      "for i in $(seq 1 30); do optio_ready_marker_ready && break; sleep 1; done",
    );
    expect(script).toContain('optio_ready_marker_ready || { echo "Repo not ready"; exit 1; }');
    expect(script).not.toContain("[ -f /workspace/.ready ]");
    expect(script).not.toContain('[ -f "/workspace/.ready-$(hostname)" ]');
  });

  it("chooses the marker before exporting auth and API env", () => {
    const script = build();
    expect(script.indexOf('if [ "${OPTIO_READY_MARKER:-flat}"')).toBeLessThan(
      script.indexOf("export ANTHROPIC_API_KEY="),
    );
  });
});
