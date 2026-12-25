import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { LocalMachineSessionEntry, LocalMachineSessionsResponse } from "@optio/shared";

const api = vi.hoisted(() => ({
  claimLocalSession: vi.fn(),
  listMachineSessions: vi.fn(),
  listLocalHosts: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({ api }));
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import {
  MachineSessionsButton,
  MachineSessionsList,
  sessionsBlockedReason,
} from "./machine-sessions";

const id = (n: number) => `c1545b8e-d116-4761-8921-${String(n).padStart(12, "0")}`;
const laptop = { id: "h1", name: "laptop", state: "online", listSessions: true, dirs: [] };
const session = (
  n: number,
  over: Partial<LocalMachineSessionEntry> = {},
): LocalMachineSessionEntry => ({
  agent: "claude-code",
  sessionId: id(n),
  dir: "/home/dev/app",
  title: `Session ${n}`,
  lastActivityAt: new Date(Date.now() - 3_600_000).toISOString(),
  open: false,
  work: null,
  ...over,
});
const page = (
  sessions: LocalMachineSessionEntry[],
  over: Partial<LocalMachineSessionsResponse> = {},
): LocalMachineSessionsResponse => ({
  sessions,
  nextCursor: null,
  hiddenCount: 0,
  missingCount: 0,
  unverifiedCount: 0,
  titlesHidden: false,
  ...over,
});

beforeAll(() => {
  // jsdom has no <dialog> modality.
  HTMLDialogElement.prototype.showModal ??= function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.removeAttribute("open");
  };
});
beforeEach(() => {
  api.listLocalHosts.mockResolvedValue({ hosts: [laptop] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("sessionsBlockedReason", () => {
  it("needs an online machine whose daemon can list", () => {
    expect(sessionsBlockedReason(laptop)).toBeNull();
    expect(sessionsBlockedReason({ ...laptop, state: "offline" })).toBe("offline");
    expect(sessionsBlockedReason({ state: "online" })).toMatch(/update its Optio CLI/);
  });
});

describe("MachineSessionsList", () => {
  it("resumes a session through the claim, with its id and agent only", async () => {
    api.listMachineSessions.mockResolvedValue(page([session(1)]));
    api.claimLocalSession.mockResolvedValue({ terminal: { id: "t1" }, reused: false });
    render(<MachineSessionsList host={laptop} />);
    fireEvent.click(await screen.findByRole("button", { name: "Resume Session 1" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/work/t1"));
    expect(api.claimLocalSession).toHaveBeenCalledWith("h1", {
      key: id(1),
      agent: "claude-code",
    });
  });

  it("shows on the row why the claim was refused", async () => {
    api.listMachineSessions.mockResolvedValue(page([session(1), session(2)]));
    api.claimLocalSession.mockRejectedValue(new Error("That session still looks open"));
    render(<MachineSessionsList host={laptop} />);
    fireEvent.click(await screen.findByRole("button", { name: "Resume Session 1" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("That session still looks open");
    expect(alert.closest("li")).toBe(screen.getByRole("listitem", { name: "Session 1" }));
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Resume Session 1" }).disabled,
    ).toBe(false);
  });

  it("opens one already in Optio, and says why an open one can't be resumed", async () => {
    const live = "Codex (pid 77) has this session open";
    api.listMachineSessions.mockResolvedValue(
      page([
        session(1, { open: true, live, work: { id: "t9", title: "Mine", state: "running" } }),
        session(2, { agent: "codex", title: undefined, open: true, live }),
      ]),
    );
    render(<MachineSessionsList host={laptop} />);
    const open = await screen.findByRole("link", { name: "Open Session 1" });
    expect(open.getAttribute("href")).toBe("/work/t9");
    // No title: the agent and folder stand in.
    const row = screen.getByRole("listitem", { name: "Codex in app" });
    expect(within(row).getByText("Open now")).toBeTruthy();
    expect(within(row).getByText(/Can't resume yet: Codex \(pid 77\)/)).toBeTruthy();
    expect(within(row).getByRole<HTMLButtonElement>("button", { name: /Resume/ }).disabled).toBe(
      true,
    );
    expect(screen.getAllByText(/Can't resume yet/)).toHaveLength(1);
  });

  it("searches, pages on, and counts what stays on the machine", async () => {
    api.listMachineSessions.mockResolvedValueOnce(
      page([session(1)], {
        nextCursor: "c1",
        hiddenCount: 12,
        missingCount: 1,
        titlesHidden: true,
        titlesCommand: "optio local grants work --execute --session-titles",
      }),
    );
    render(<MachineSessionsList host={laptop} />);
    await screen.findByText("12 more sessions in folders this machine doesn't share so far.");
    expect(screen.getByText("1 more session in folders that no longer exist so far.")).toBeTruthy();
    expect(screen.getByText(/keeps session titles to itself/)).toBeTruthy();
    expect(screen.getByText("optio local grants work --execute --session-titles")).toBeTruthy();

    // A page the machine had no time to fill is asked past.
    api.listMachineSessions
      .mockResolvedValueOnce(page([], { nextCursor: "c2" }))
      .mockResolvedValueOnce(page([session(1), session(2)]));
    fireEvent.click(screen.getByRole("button", { name: "Show older sessions" }));
    await screen.findByText("Session 2");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(api.listMachineSessions.mock.calls.slice(1).map(([, q]) => q.cursor)).toEqual([
      "c1",
      "c2",
    ]);

    api.listMachineSessions.mockResolvedValue(page([]));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "login" } });
    await screen.findByText("No session matches.");
    expect(api.listMachineSessions.mock.lastCall![1]).toMatchObject({ search: "login" });
    fireEvent.click(screen.getByLabelText("Scripted runs"));
    await waitFor(() =>
      expect(api.listMachineSessions.mock.lastCall![1]).toMatchObject({ includeScripted: true }),
    );
  });
});

describe("a machine that isn't done", () => {
  it("says it is still checking after only empty pages, and goes on when asked", async () => {
    api.listMachineSessions.mockResolvedValue(page([], { nextCursor: "c1" }));
    render(<MachineSessionsList host={laptop} />);
    await screen.findByText(/Still checking the transcripts on laptop/);
    expect(api.listMachineSessions).toHaveBeenCalledTimes(5);
    expect(screen.queryByRole("button", { name: "Show older sessions" })).toBeNull();
    api.listMachineSessions.mockResolvedValue(page([session(1)]));
    fireEvent.click(screen.getByRole("button", { name: "Keep checking" }));
    await screen.findByText("Session 1");
    expect(screen.queryByText(/Still checking/)).toBeNull();
  });

  it("says what isn't listed: damaged ones, and in plain words when the counts are kept", async () => {
    api.listMachineSessions.mockResolvedValueOnce(page([session(1)], { unverifiedCount: 2 }));
    const { unmount } = render(<MachineSessionsList host={laptop} />);
    await screen.findByText(/2 more sessions can't be resumed: damaged or incomplete/);
    unmount();
    api.listMachineSessions.mockResolvedValueOnce(
      page([session(1)], { hiddenCount: null, missingCount: null, unverifiedCount: null }),
    );
    render(<MachineSessionsList host={laptop} />);
    await screen.findByText(/Sessions in folders this machine doesn't share.*aren't listed/);
  });
});

describe("MachineSessionsButton", () => {
  it("keeps pasting an id as the way around the list", async () => {
    api.listMachineSessions.mockResolvedValue(page([]));
    render(<MachineSessionsButton />);
    fireEvent.click(screen.getByRole("button", { name: "On this machine" }));
    fireEvent.click(await screen.findByRole("button", { name: "Paste a session id" }));
    expect(await screen.findByPlaceholderText(/claude --resume/)).toBeTruthy();
  });

  it("doesn't ask a machine whose CLI is too old", async () => {
    api.listLocalHosts.mockResolvedValue({ hosts: [{ ...laptop, listSessions: false }] });
    render(<MachineSessionsButton />);
    fireEvent.click(screen.getByRole("button", { name: "On this machine" }));
    expect(await screen.findByText(/laptop: update its Optio CLI/)).toBeTruthy();
    expect(api.listMachineSessions).not.toHaveBeenCalled();
  });
});
