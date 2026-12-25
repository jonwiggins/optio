import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalMachineSessionsResponse } from "@optio/shared";

const get = vi.hoisted(() => vi.fn());
vi.mock("../local/pairing.js", async (original) => ({
  ...(await original<typeof import("../local/pairing.js")>()),
  commandPairing: async () => ({
    pair: { name: "work", server: "https://optio.example.com", hostId: "host-1" },
    client: { get },
  }),
}));

import { createProgram } from "../program.js";

const page: LocalMachineSessionsResponse = {
  sessions: [
    {
      agent: "claude-code",
      sessionId: "8672b843-21cc-417c-b448-d94edc82df70",
      dir: "/srv/app",
      title: "Fix the \u001b[2Jlogin\u202e test",
      lastActivityAt: "2026-12-01T00:00:00.000Z",
      open: true,
      work: null,
    },
    {
      agent: "codex",
      sessionId: "019b0000-1111-7222-8333-444444444444",
      dir: "/srv/app",
      lastActivityAt: "2026-12-01T00:00:00.000Z",
      open: false,
      work: { id: "work-7", title: "Login", state: "exited" },
    },
    {
      agent: "codex",
      sessionId: "019b0000-1111-7222-8333-666666666666",
      dir: "/srv/\u009bapp",
      lastActivityAt: "2026-12-01T00:00:00.000Z",
      open: false,
      live: "its transcript was written 20s ago",
      work: null,
    },
  ],
  nextCursor: "5:019b0000-1111-7222-8333-555555555555",
  hiddenCount: 12,
  missingCount: 3,
  unverifiedCount: 2,
  titlesHidden: true,
  titlesCommand: "optio local grants work --execute --session-titles",
};

describe("optio local sessions", () => {
  let out = "";
  beforeEach(() => {
    out = "";
    get.mockReset().mockResolvedValue(page);
    vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
    vi.spyOn(console, "log").mockImplementation((s) => void (out += String(s) + "\n"));
  });
  afterEach(() => void vi.restoreAllMocks());

  it("asks for what was typed and prints the sessions, the counts and how to go on", async () => {
    await createProgram().parseAsync(
      "node optio local sessions login test --agent codex --scripted --limit 5 --cursor 9:x".split(
        " ",
      ),
    );
    const url = new URL(get.mock.calls[0][0], "https://optio.example.com");
    expect(url.pathname).toBe("/api/local/hosts/host-1/sessions");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      search: "login test",
      agent: "codex",
      includeScripted: "true",
      limit: "5",
      cursor: "9:x",
    });
    expect(out).toMatch(/8672b843-21cc-417c-b448-d94edc82df70.*Fix the  \[2Jlogin  test.*open now/);
    expect(out).toMatch(/019b0000-1111-7222-8333-444444444444.*in Optio: work-7/);
    expect(out).toMatch(/666666666666.*can't resume yet: its transcript was written 20s ago/);
    expect(out).not.toMatch(/\u001b\[2J|[\u0080-\u009f\u202e]/);
    expect(out).toContain("2 more can't be resumed: their transcripts are damaged or incomplete");
    expect(out).toContain("optio local grants work --execute --session-titles");
    expect(out).toContain("12 more in folders this machine doesn't share");
    expect(out).toContain("3 more in folders that no longer exist");
    expect(out).toContain("Titles stay on this machine");
    expect(out).toContain(`--cursor ${page.nextCursor}`);
    expect(out).toContain("optio local claim <session>");
  });

  it("says once that open sessions couldn't be checked, not on every row", async () => {
    const live = "could not verify that this session has closed";
    get.mockResolvedValue({
      ...page,
      sessions: page.sessions.map((s) => ({ ...s, open: false, live, openUnknown: true })),
    });
    await createProgram().parseAsync("node optio local sessions".split(" "));
    expect(out).toContain("Couldn't check which Claude Code and Codex sessions are open");
    expect(out).not.toMatch(/can't resume yet|could not verify/);
  });

  it("asks on past pages that are still empty, and says so when none came", async () => {
    const empty = { ...page, sessions: [], hiddenCount: null, missingCount: null };
    get
      .mockResolvedValueOnce({ ...empty, nextCursor: "9:a" })
      .mockResolvedValueOnce({ ...page, nextCursor: null });
    await createProgram().parseAsync(["node", "optio", "local", "sessions"]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][0]).toContain("cursor=9%3Aa");
    expect(out).toContain("8672b843-21cc-417c-b448-d94edc82df70");

    out = "";
    get.mockResolvedValue(empty);
    await createProgram().parseAsync(["node", "optio", "local", "sessions"]);
    expect(out).toContain("Still checking this machine's transcripts");
    expect(out).not.toContain("No sessions to show");
    expect(out).toContain(
      "Sessions in folders this machine doesn't share, or that can't be resumed",
    );
  });
});
