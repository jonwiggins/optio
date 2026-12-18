import { describe, expect, it, vi } from "vitest";

vi.mock("../db/client.js", () => ({ db: {} }));

import { READY_MARKER_SETUP } from "../utils/pod-env.js";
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

  it("selects the pod-scoped marker and keeps the flat marker for pods from previous versions", () => {
    const script = build();
    expect(script).toContain(READY_MARKER_SETUP[0]);
    expect(script).toContain(
      'for i in $(seq 1 30); do [ -f "$OPTIO_READY_MARKER_FILE" ] && break; sleep 1; done',
    );
    expect(script).toContain(
      '[ -f "$OPTIO_READY_MARKER_FILE" ] || { echo "Repo not ready"; exit 1; }',
    );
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
