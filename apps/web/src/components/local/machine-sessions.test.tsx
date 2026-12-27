import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { LocalMachineSessionEntry, LocalMachineSessionsResponse } from "@optio/shared";

const api = vi.hoisted(() => ({
  claimLocalSession: vi.fn(),
  addLocalHostDir: vi.fn(),
  getCurrentUser: vi.fn(),
  listMachineSessions: vi.fn(),
  listLocalHosts: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({ api }));
const push = vi.hoisted(() => vi.fn());
// The address bar, as Next follows it: `replaceState` moves it, `useSearchParams` hears.
vi.mock("next/navigation", async () => {
  const { useMemo, useSyncExternalStore } = await import("react");
  const listeners = new Set<() => void>();
  const replace = window.history.replaceState.bind(window.history);
  window.history.replaceState = (...args) => {
    replace(...args);
    listeners.forEach((l) => l());
  };
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  const router = { push };
  return {
    useRouter: () => router,
    useSearchParams: () => {
      const search = useSyncExternalStore(subscribe, () => window.location.search);
      return useMemo(() => new URLSearchParams(search), [search]);
    },
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { useCurrentUserStore } from "@/hooks/use-current-user";
import { claimBlockedReason } from "./claim-session";
import {
  MachineSessionsView,
  machineSessionsHref,
  sessionsBlockedReason,
} from "./machine-sessions";

const id = (n: number) => `c1545b8e-d116-4761-8921-${String(n).padStart(12, "0")}`;
const APP = "/home/dev/app";
const SITE = "/home/dev/site";
const laptop = {
  id: "h1",
  name: "laptop",
  state: "online",
  listSessions: true,
  claimSessions: true,
  manageDirs: true,
  dirs: [{ path: APP }, { path: SITE }],
};
const desk = { ...laptop, id: "h2", name: "desk" };
const session = (
  n: number,
  over: Partial<LocalMachineSessionEntry> = {},
): LocalMachineSessionEntry => ({
  agent: "claude-code",
  sessionId: id(n),
  dir: APP,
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

/** An API refusal as api-client throws it. */
const refusal = (details: string, error: string, session?: unknown) =>
  Object.assign(new Error(error), { details, body: { error, details, session } });

const address = () => window.location.search.slice(1);
const lastQuery = () => api.listMachineSessions.mock.lastCall![1];
const search = (value: string) =>
  fireEvent.change(screen.getByRole("searchbox"), { target: { value } });

async function mount(hosts: unknown[] = [laptop], params = "view=machine") {
  window.history.replaceState(null, "", `/work?${params}`);
  api.listLocalHosts.mockResolvedValue({ hosts });
  const view = render(<MachineSessionsView />);
  await waitFor(() => expect(screen.queryByLabelText("Loading work")).toBeNull());
  return view;
}

beforeEach(() => {
  api.getCurrentUser.mockResolvedValue({ user: null, authDisabled: true });
  api.listMachineSessions.mockResolvedValue(page([]));
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  useCurrentUserStore.getState().reset();
});

describe("what a machine can do", () => {
  it("needs it online, with a daemon that lists and claims", () => {
    for (const reason of [sessionsBlockedReason, claimBlockedReason]) {
      expect(reason(laptop)).toBeNull();
      expect(reason({ ...laptop, state: "offline" })).toBe("offline");
      expect(reason({ state: "online" })).toMatch(/update its Optio CLI/);
    }
  });

  it("offers pairing without a machine, and says what an offline one needs", async () => {
    await mount([]);
    expect(screen.getByRole("link", { name: "Pair a machine" }).getAttribute("href")).toBe(
      "/machines?pair=1",
    );
    cleanup();
    await mount([{ ...laptop, state: "offline" }]);
    expect(screen.getByRole("heading", { name: "laptop is offline" })).toBeTruthy();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(api.listMachineSessions).not.toHaveBeenCalled();
  });

  it("shows a viewer nothing to resume, and asks no machine", async () => {
    api.getCurrentUser.mockResolvedValue({
      user: { id: "u1", workspaceRole: "viewer" },
      authDisabled: false,
    });
    await mount();
    expect(screen.getByRole("heading", { name: /Viewers can.t continue sessions/ })).toBeTruthy();
    expect(api.listMachineSessions).not.toHaveBeenCalled();
  });

  it("offers a choice only between several usable machines, and follows the link's", async () => {
    await mount([laptop, { ...desk, state: "offline" }]);
    expect(screen.queryByLabelText("Machine")).toBeNull();
    cleanup();
    await mount([laptop, desk], machineSessionsHref("h1").split("?")[1]);
    const picker = screen.getByLabelText<HTMLSelectElement>("Machine");
    expect(picker.value).toBe("h1");
    fireEvent.change(picker, { target: { value: "h2" } });
    await waitFor(() => expect(api.listMachineSessions.mock.lastCall![0]).toBe("h2"));
    expect(address()).toBe("view=machine&host=h2");
  });
});

describe("while the page is open", () => {
  /** What the next poll of the machines answers. */
  async function poll(hosts: unknown[] | Error) {
    if (hosts instanceof Error) api.listLocalHosts.mockRejectedValue(hosts);
    else api.listLocalHosts.mockResolvedValue({ hosts });
    await act(() => vi.advanceTimersByTimeAsync(15_000));
  }
  beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => void vi.useRealTimers());

  /** A refusal on the first session, with a search typed. */
  async function refused() {
    api.listMachineSessions.mockResolvedValue(page([session(1)]));
    api.claimLocalSession.mockRejectedValue(refusal("session_live", "That still looks open"));
    await mount();
    search("session");
    fireEvent.click(await screen.findByRole("button", { name: "Resume Session 1" }));
    await screen.findByText("That still looks open");
    await waitFor(() => expect(lastQuery().search).toBe("session"));
  }
  const kept = () => {
    expect(screen.getByText("That still looks open")).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("searchbox").value).toBe("session");
    expect(api.listMachineSessions.mock.lastCall![0]).toBe("h1");
  };

  it("stays on its machine when another, sorted before it, comes online", async () => {
    await refused();
    await poll([desk, laptop]);
    kept();
    expect(screen.getByLabelText<HTMLSelectElement>("Machine").value).toBe("h1");
  });

  it("keeps the list, the search and a refusal while the machine is offline", async () => {
    await refused();
    const asked = api.listMachineSessions.mock.calls.length;
    await poll([{ ...laptop, state: "offline", listSessions: false, claimSessions: false }]);
    expect(screen.getByText(/laptop is offline/)).toBeTruthy();
    kept();
    await poll([laptop]);
    expect(screen.queryByText(/laptop is offline/)).toBeNull();
    kept();
    expect(api.listMachineSessions).toHaveBeenCalledTimes(asked);
  });

  it("says the machines couldn't be loaded, not that there are none", async () => {
    api.listLocalHosts.mockRejectedValue(new Error("502"));
    window.history.replaceState(null, "", "/work?view=machine");
    render(<MachineSessionsView />);
    await screen.findByText("Couldn’t load your machines");
    expect(screen.queryByText("No machine paired yet")).toBeNull();
    await poll([laptop]);
    expect(screen.getByRole("searchbox")).toBeTruthy();
    await poll(new Error("502"));
    expect(screen.getByRole("searchbox")).toBeTruthy();
  });

  it("keeps both of two filters changed at once", async () => {
    await mount();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Codex" }));
      fireEvent.change(screen.getByLabelText("Folder"), { target: { value: SITE } });
    });
    expect(Object.fromEntries(new URLSearchParams(address()))).toEqual({
      view: "machine",
      agent: "codex",
      folder: SITE,
    });
    expect(screen.getByLabelText<HTMLSelectElement>("Folder").value).toBe(SITE);
    await waitFor(() => expect(lastQuery()).toMatchObject({ agent: "codex" }));
  });
});

describe("the list", () => {
  it("resumes a session through the claim, with its id and agent only", async () => {
    api.listMachineSessions.mockResolvedValue(page([session(1), session(2)]));
    let finish!: (value: unknown) => void;
    api.claimLocalSession.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await mount();
    const resume = await screen.findByRole("button", { name: "Resume Session 1" });
    expect(resume.title).toBe("Continues this conversation on laptop, in app");
    fireEvent.click(resume);
    // Progress is on the row; the others wait.
    const row = screen.getByRole("listitem", { name: "Session 1" });
    expect(within(row).getByRole("status").textContent).toBe("Continuing on laptop, in app…");
    const other = screen.getByRole<HTMLButtonElement>("button", { name: "Resume Session 2" });
    expect(other.disabled).toBe(true);
    fireEvent.click(resume);
    finish({ terminal: { id: "t1" }, reused: false });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/work/t1"));
    expect(api.claimLocalSession.mock.calls).toEqual([
      ["h1", { key: id(1), agent: "claude-code" }],
    ]);
  });

  it("shows on the row why the claim was refused, with no way past it", async () => {
    api.listMachineSessions.mockResolvedValue(page([session(1), session(2)]));
    api.claimLocalSession.mockRejectedValue(
      refusal("session_live", "That session still looks open"),
    );
    await mount();
    fireEvent.click(await screen.findByRole("button", { name: "Resume Session 1" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("That session still looks open");
    expect(alert.closest("li")).toBe(screen.getByRole("listitem", { name: "Session 1" }));
    expect(within(alert).queryByRole("button")).toBeNull();
    expect(api.claimLocalSession).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("opens one already in Optio, and says why an open one has to wait when asked", async () => {
    const live = "Codex (pid 77) has this session open";
    api.listMachineSessions.mockResolvedValue(
      page([
        session(1, { open: true, live, work: { id: "t9", title: "Mine", state: "running" } }),
        session(2, { agent: "codex", title: undefined, open: true, live }),
        session(3, { live: "it was written to less than a minute ago" }),
      ]),
    );
    await mount();
    const open = await screen.findByRole("link", { name: "Open Session 1" });
    expect(open.getAttribute("href")).toBe("/work/t9");
    // No title: the agent and folder stand in.
    const row = screen.getByRole("listitem", { name: "Codex in app" });
    expect(within(row).queryByRole("button", { name: /Resume/ })).toBeNull();
    expect(screen.queryByText(/pid 77/)).toBeNull();
    const why = within(row).getByRole("button", { name: "Open in another terminal" });
    expect(why.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(why);
    expect(why.getAttribute("aria-expanded")).toBe("true");
    expect(within(row).getByText(/Codex \(pid 77\).*Close it there/)).toBeTruthy();
    // Written to just now, but not known to be open.
    const recent = screen.getByRole("listitem", { name: "Session 3" });
    expect(within(recent).getByRole("button", { name: /Can.t resume yet/ })).toBeTruthy();
  });

  it("offers the move to a pod where a session can be moved, from a CLI that can", async () => {
    api.listMachineSessions.mockResolvedValue(
      page([
        session(1),
        session(2, { open: true, live: "Claude Code (pid 1) has this session open" }),
        session(3, { live: "could not verify that this session has closed", openUnknown: true }),
      ]),
    );
    await mount([{ ...laptop, exportSessions: true }]);
    await screen.findByRole("button", { name: "Move Session 1 to a pod" });
    expect(screen.getAllByRole("button", { name: /to a pod/ })).toHaveLength(1);
    cleanup();
    await mount();
    await screen.findByRole("button", { name: "Resume Session 1" });
    expect(screen.queryByRole("button", { name: /to a pod/ })).toBeNull();
  });

  it("says once that the machine couldn't check, with a retry and no Resume", async () => {
    const live = "could not verify that this session has closed";
    const unknown = { agent: "codex", live, openUnknown: true } as const;
    api.listMachineSessions.mockResolvedValue(
      page([
        session(1),
        session(2, unknown),
        session(3, { ...unknown, work: { id: "t9", title: "Mine", state: "running" } }),
        session(4, unknown),
      ]),
    );
    await mount();
    await screen.findByText(/laptop couldn't check which Codex sessions are open/);
    expect(screen.queryByText(/could not verify|Can.t resume yet/)).toBeNull();
    const row = screen.getByRole("listitem", { name: "Session 2" });
    expect(within(row).queryByRole("button")).toBeNull();
    // What isn't affected still works.
    expect(screen.getByRole("button", { name: "Resume Session 1" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Session 3" })).toBeTruthy();
    api.listMachineSessions.mockResolvedValue(page([session(2, { agent: "codex" })]));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("button", { name: "Resume Session 2" });
    expect(screen.queryByText(/couldn't check/)).toBeNull();
  });

  it("groups by day under headings, and names where each one ran", async () => {
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    api.listMachineSessions.mockResolvedValue(
      page([
        session(1, { lastActivityAt: new Date().toISOString(), branch: "fix/login" }),
        session(2, { lastActivityAt: daysAgo(30), dir: `${SITE}/docs` }),
      ]),
    );
    await mount();
    const today = await screen.findByRole("list", { name: "Today" });
    expect(within(today).getByText("fix/login")).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Today",
      "Earlier",
    ]);
    const earlier = screen.getByRole("list", { name: "Earlier" });
    expect(within(earlier).getByText("site/docs")).toBeTruthy();
  });

  it("filters by agent and scripted runs on the machine, by folder here", async () => {
    api.listMachineSessions.mockResolvedValue(page([session(1), session(2, { dir: SITE })]));
    await mount();
    await screen.findByText("Session 2");
    fireEvent.change(screen.getByLabelText("Folder"), { target: { value: SITE } });
    await waitFor(() => expect(screen.queryByText("Session 1")).toBeNull());
    expect(screen.getByText("Session 2")).toBeTruthy();
    // The machine is never sent the folder.
    expect(JSON.stringify(api.listMachineSessions.mock.calls)).not.toContain(SITE);

    fireEvent.click(screen.getByLabelText(/Scripted runs/));
    await waitFor(() => expect(lastQuery()).toMatchObject({ includeScripted: true }));
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    await waitFor(() => expect(lastQuery()).toMatchObject({ agent: "codex" }));
    expect(address()).toContain("scripted=1&agent=codex");

    api.listMachineSessions.mockResolvedValue(page([]));
    search("login");
    await screen.findByText("No matching sessions");
    expect(lastQuery()).toMatchObject({ search: "login" });
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await screen.findByText("No sessions to continue");
    expect(address()).toBe("view=machine");
  });

  it("pages on past a page the machine had no time to fill", async () => {
    api.listMachineSessions.mockResolvedValueOnce(page([session(1)], { nextCursor: "c1" }));
    await mount();
    await screen.findByText("Session 1");
    api.listMachineSessions
      .mockResolvedValueOnce(page([], { nextCursor: "c2" }))
      .mockResolvedValueOnce(page([session(1), session(2)]));
    fireEvent.click(screen.getByRole("button", { name: "Show older sessions" }));
    await screen.findByText("Session 2");
    expect(screen.getAllByRole("button", { name: /^Resume/ })).toHaveLength(2);
    expect(api.listMachineSessions.mock.calls.slice(1).map(([, q]) => q.cursor)).toEqual([
      "c1",
      "c2",
    ]);
  });

  it("says it is still checking after only empty pages, and goes on when asked", async () => {
    api.listMachineSessions.mockResolvedValue(page([], { nextCursor: "c1" }));
    await mount();
    await screen.findByText(/Still checking the transcripts on laptop/);
    expect(api.listMachineSessions).toHaveBeenCalledTimes(5);
    expect(screen.queryByText("No sessions to continue")).toBeNull();
    api.listMachineSessions.mockResolvedValue(page([session(1)]));
    fireEvent.click(screen.getByRole("button", { name: "Keep checking" }));
    await screen.findByText("Session 1");
    expect(screen.queryByText(/Still checking/)).toBeNull();
  });
});

describe("what isn't shown", () => {
  it("is one line, with the reasons when asked", async () => {
    api.listMachineSessions.mockResolvedValue(
      page([session(1)], {
        hiddenCount: 12,
        missingCount: 1,
        unverifiedCount: 2,
        titlesHidden: true,
        titlesCommand: "optio local grants work --execute --session-titles",
      }),
    );
    await mount();
    const why = await screen.findByRole("button", {
      name: "15 sessions not shown · titles are off · Why?",
    });
    expect(screen.queryByText(/12 in folders/)).toBeNull();
    fireEvent.click(why);
    expect(screen.getByText("12 in folders this machine doesn't share.")).toBeTruthy();
    expect(screen.getByText("1 in folders that no longer exist.")).toBeTruthy();
    expect(screen.getByText(/2 can't be resumed: damaged or incomplete/)).toBeTruthy();
    expect(screen.getByText("optio local grants work --execute --session-titles")).toBeTruthy();
  });

  it("gives no number when the machine keeps the counts", async () => {
    api.listMachineSessions.mockResolvedValue(
      page([session(1)], { hiddenCount: null, missingCount: null, unverifiedCount: null }),
    );
    await mount();
    fireEvent.click(
      await screen.findByRole("button", { name: "Some sessions may not be shown · Why?" }),
    );
    expect(
      screen.getByText(/Sessions in folders this machine doesn't share.*aren't listed/),
    ).toBeTruthy();
  });
});

describe("a pasted session", () => {
  const command = `claude --resume ${id(7).toUpperCase()}`;

  it("asks the machine for the bare id, past the filters, and shows its row", async () => {
    await mount([laptop], "view=machine&agent=codex&scripted=1");
    api.listMachineSessions.mockResolvedValue(page([session(7)]));
    search(`/home/dev/.claude/projects/-home-dev-private/${id(7)}.jsonl`);
    await screen.findByText("Session 7");
    const { cursor, ...query } = lastQuery();
    expect(cursor).toBeUndefined();
    expect(Object.fromEntries(Object.entries(query).filter(([, v]) => v !== undefined))).toEqual({
      search: id(7),
    });
  });

  it("offers the claim for one that isn't listed, and only claims when told to", async () => {
    await mount();
    search(command);
    const card = await screen.findByRole("region", { name: /^Claude Code session c1545b8e/ });
    expect(await within(card).findByText(/It isn't in the list/)).toBeTruthy();
    expect(screen.queryByText("No matching sessions")).toBeNull();
    expect(api.claimLocalSession).not.toHaveBeenCalled();
    api.claimLocalSession.mockRejectedValueOnce(
      refusal("not_found", "No Claude Code or Codex session on this machine (laptop)"),
    );
    fireEvent.click(within(card).getByRole("button", { name: "Resume" }));
    expect((await within(card).findByRole("alert")).textContent).toMatch(/No Claude Code or Codex/);
    api.claimLocalSession.mockResolvedValue({ terminal: { id: "t1" }, reused: true });
    fireEvent.click(within(card).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/work/t1"));
    expect(api.claimLocalSession).toHaveBeenLastCalledWith("h1", {
      key: id(7),
      agent: "claude-code",
    });
  });

  it("can share the folder it ran in, then resumes", async () => {
    await mount();
    search(id(7));
    api.claimLocalSession
      .mockRejectedValueOnce(
        refusal("outside_allowlist", "The session ran in /home/dev/new", { cwd: "/home/dev/new" }),
      )
      .mockResolvedValueOnce({ terminal: { id: "t3" }, reused: false });
    api.addLocalHostDir.mockResolvedValue({ host: laptop });
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    const add = await screen.findByRole("button", { name: "Add /home/dev/new and resume" });
    add.focus();
    fireEvent.click(add);
    // That button is gone; the focus isn't.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/work/t3"));
    expect(api.addLocalHostDir).toHaveBeenCalledWith("h1", "/home/dev/new");
  });

  it("can be claimed when the list fails after it worked, with no leftover rows", async () => {
    api.listMachineSessions.mockResolvedValueOnce(page([session(1)]));
    await mount();
    await screen.findByText("Session 1");
    api.listMachineSessions.mockRejectedValue(new Error("The machine did not answer in time"));
    search(command);
    await screen.findByText(/The list couldn't be read/);
    expect(screen.queryByText("Session 1")).toBeNull();
    api.claimLocalSession.mockResolvedValue({ terminal: { id: "t1" }, reused: false });
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/work/t1"));
  });

  it("can be claimed while the list is still being read", async () => {
    await mount();
    api.listMachineSessions.mockReturnValue(new Promise(() => {}));
    search(command);
    await screen.findByText(/Looking for it in the list/);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(api.claimLocalSession).toHaveBeenCalledTimes(1);
  });

  it("can be claimed when the machine couldn't check what is open: the claim checks", async () => {
    await mount();
    const live = "could not verify that this session has closed";
    api.listMachineSessions.mockResolvedValue(page([session(7, { live, openUnknown: true })]));
    search(command);
    api.claimLocalSession.mockRejectedValue(refusal("session_live", `It looks open: ${live}`));
    fireEvent.click(await screen.findByRole("button", { name: "Resume Session 7" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not verify/);
    expect(screen.queryByText(/couldn't check/)).toBeNull();
  });

  it("is resumed by Enter when it isn't listed, and only then", async () => {
    await mount();
    const enter = () => fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Enter" });
    api.claimLocalSession.mockResolvedValue({ terminal: { id: "t1" }, reused: false });
    search("login");
    enter();
    await screen.findByText("No matching sessions");
    api.listMachineSessions.mockResolvedValue(page([session(7)]));
    search(id(7));
    enter();
    await screen.findByText("Session 7");
    expect(api.claimLocalSession).not.toHaveBeenCalled();
    api.listMachineSessions.mockResolvedValue(page([]));
    search(id(8));
    enter();
    await waitFor(() => expect(push).toHaveBeenCalledWith("/work/t1"));
    expect(api.claimLocalSession.mock.calls).toEqual([["h1", { key: id(8), agent: undefined }]]);
  });

  it("works on a machine that can claim but not list, without asking it to list", async () => {
    await mount([{ ...laptop, listSessions: false }]);
    expect(screen.getByText(/can.t list its sessions yet/)).toBeTruthy();
    search(id(7));
    expect(await screen.findByRole("button", { name: "Resume" })).toBeTruthy();
    expect(api.listMachineSessions).not.toHaveBeenCalled();
  });
});
