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
      title: "Fix the login test",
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
  ],
  nextCursor: "5:019b0000-1111-7222-8333-555555555555",
  hiddenCount: 12,
  missingCount: 3,
  titlesHidden: true,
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
    expect(out).toMatch(/8672b843-21cc-417c-b448-d94edc82df70.*Fix the login test.*open now/);
    expect(out).toMatch(/019b0000-1111-7222-8333-444444444444.*in Optio: work-7/);
    expect(out).toContain("12 more in folders this machine doesn't share");
    expect(out).toContain("3 more in folders that no longer exist");
    expect(out).toContain("Titles stay on this machine");
    expect(out).toContain(`--cursor ${page.nextCursor}`);
    expect(out).toContain("optio local claim <session>");
  });
});
