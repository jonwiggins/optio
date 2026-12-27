import { describe, expect, it } from "vitest";
import { CLAIM_SESSION_ID_RE, agentNames, parseSessionKey } from "./claim-session.js";

const CLAUDE_ID = "8672b843-21cc-417c-b448-d94edc82df7d";
const CODEX_ID = "01a2678a-cf0b-7f40-a927-7eb53fd4b797";

describe("parseSessionKey", () => {
  it("takes a bare id, lower-casing it, without guessing the agent", () => {
    expect(parseSessionKey(`  ${CLAUDE_ID.toUpperCase()}\n`)).toEqual({ sessionId: CLAUDE_ID });
  });

  it("reads the agent off a pasted resume command", () => {
    expect(parseSessionKey(`claude --resume ${CLAUDE_ID}`)).toEqual({
      sessionId: CLAUDE_ID,
      agent: "claude-code",
    });
    expect(parseSessionKey(`claude -r ${CLAUDE_ID}`)?.agent).toBe("claude-code");
    expect(parseSessionKey(`codex resume ${CODEX_ID}`)).toEqual({
      sessionId: CODEX_ID,
      agent: "codex",
    });
    expect(parseSessionKey(`codex exec resume ${CODEX_ID} "go on"`)?.agent).toBe("codex");
  });

  it("reads the agent off a transcript path", () => {
    expect(
      parseSessionKey(`/Users/me/.claude/projects/-Users-me-repo/${CLAUDE_ID}.jsonl`)?.agent,
    ).toBe("claude-code");
    expect(
      parseSessionKey(
        `/Users/me/.codex/sessions/2026/12/11/rollout-2026-12-11T16-57-59-${CODEX_ID}.jsonl`,
      )?.agent,
    ).toBe("codex");
  });

  it("refuses text with no id, two different ids, or too much text", () => {
    expect(parseSessionKey("")).toBeNull();
    expect(parseSessionKey("claude --resume")).toBeNull();
    expect(parseSessionKey("../../etc/passwd")).toBeNull();
    expect(parseSessionKey(`${CLAUDE_ID} ${CODEX_ID}`)).toBeNull();
    expect(parseSessionKey(`${CLAUDE_ID} ${"x".repeat(2000)}`)).toBeNull();
    // The same id twice is one id.
    expect(parseSessionKey(`${CLAUDE_ID} ${CLAUDE_ID}`)?.sessionId).toBe(CLAUDE_ID);
  });

  it("never lets shell syntax through: only the UUID comes out", () => {
    const parsed = parseSessionKey(`claude --resume ${CLAUDE_ID}; rm -rf ~`);
    expect(parsed?.sessionId).toBe(CLAUDE_ID);
    expect(CLAIM_SESSION_ID_RE.test(parsed!.sessionId)).toBe(true);
    expect(CLAIM_SESSION_ID_RE.test(`${CLAUDE_ID};`)).toBe(false);
  });
});

describe("agentNames", () => {
  it("names each agent once", () => {
    expect(agentNames([{ agent: "codex" }, { agent: "codex" }])).toBe("Codex");
    expect(agentNames([{ agent: "codex" }, { agent: "claude-code" }])).toBe(
      "Claude Code and Codex",
    );
  });
});
