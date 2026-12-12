import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  claimLocalSession: vi.fn(),
  addLocalHostDir: vi.fn(),
  listLocalHosts: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({ api }));
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ClaimSessionDialog, claimBlockedReason, describeSessionKey } from "./claim-session";

const SESSION = "8672b843-21cc-417c-b448-d94edc82df7d";
const laptop = {
  id: "h1",
  name: "laptop",
  state: "online",
  claimSessions: true,
  manageDirs: true,
  dirs: [],
};
const old = { id: "h2", name: "old", state: "online", claimSessions: false, dirs: [] };

beforeAll(() => {
  // jsdom has no <dialog> modality.
  HTMLDialogElement.prototype.showModal ??= function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.removeAttribute("open");
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** An API refusal as api-client throws it. */
const refusal = (status: number, details: string, error: string, session?: unknown) =>
  Object.assign(new Error(error), { status, details, body: { error, details, session } });

function mount(hosts: any[] = [laptop, old]) {
  const onClose = vi.fn();
  const onHostChanged = vi.fn();
  render(<ClaimSessionDialog hosts={hosts} onClose={onClose} onHostChanged={onHostChanged} />);
  const field = screen.getByPlaceholderText(/claude --resume/);
  return { onClose, onHostChanged, field };
}

describe("claimBlockedReason", () => {
  it("needs an online machine whose daemon can look sessions up", () => {
    expect(claimBlockedReason(laptop)).toBeNull();
    expect(claimBlockedReason({ ...laptop, state: "offline" })).toBe("offline");
    expect(claimBlockedReason(old)).toMatch(/update its Optio CLI/);
  });
});

describe("describeSessionKey", () => {
  it("names the agent when the pasted text does, and says when there is no id", () => {
    expect(describeSessionKey("")).toBeNull();
    expect(describeSessionKey(`claude --resume ${SESSION}`)).toMatch(
      /^Claude Code session 8672b843/,
    );
    expect(describeSessionKey(`codex resume ${SESSION}`)).toMatch(/^Codex session/);
    expect(describeSessionKey(SESSION)).toMatch(/the machine finds whether/);
    expect(describeSessionKey("claude --resume")).toMatch(/No session id/);
  });
});

describe("ClaimSessionDialog", () => {
  it("claims on the first machine that can, and opens the session", async () => {
    api.claimLocalSession.mockResolvedValue({ terminal: { id: "t1" }, reused: false });
    const { field, onClose } = mount();
    fireEvent.change(field, { target: { value: `claude --resume ${SESSION}` } });
    fireEvent.click(screen.getByRole("button", { name: /^Claim$/ }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/work/t1"));
    expect(api.claimLocalSession).toHaveBeenCalledWith("h1", {
      key: `claude --resume ${SESSION}`,
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("can't claim without an id, or on a machine that can't answer", () => {
    const { field } = mount([old]);
    const claim = screen.getByRole("button", { name: /^Claim$/ });
    expect(claim).toHaveProperty("disabled", true);
    fireEvent.change(field, { target: { value: SESSION } });
    expect(claim).toHaveProperty("disabled", true);
  });

  it("offers to claim anyway when the session is open in another terminal", async () => {
    api.claimLocalSession
      .mockRejectedValueOnce(
        refusal(409, "session_live", "That session still looks open on laptop: pid 42"),
      )
      .mockResolvedValueOnce({ terminal: { id: "t2" }, reused: false });
    const { field } = mount();
    fireEvent.change(field, { target: { value: SESSION } });
    fireEvent.click(screen.getByRole("button", { name: /^Claim$/ }));
    await screen.findByText(/still looks open/);
    fireEvent.click(screen.getByRole("button", { name: /Claim anyway/ }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/work/t2"));
    expect(api.claimLocalSession).toHaveBeenLastCalledWith("h1", { key: SESSION, force: true });
  });

  it("adds the directory the session ran in, then claims", async () => {
    api.claimLocalSession
      .mockRejectedValueOnce(
        refusal(400, "outside_allowlist", "The session ran in /Users/me/app", {
          cwd: "/Users/me/app",
        }),
      )
      .mockResolvedValueOnce({ terminal: { id: "t3" }, reused: false });
    api.addLocalHostDir.mockResolvedValue({
      host: { ...laptop, dirs: [{ path: "/Users/me/app" }] },
    });
    const { field, onHostChanged } = mount();
    fireEvent.change(field, { target: { value: SESSION } });
    fireEvent.click(screen.getByRole("button", { name: /^Claim$/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Add \/Users\/me\/app and claim/ }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/work/t3"));
    expect(api.addLocalHostDir).toHaveBeenCalledWith("h1", "/Users/me/app");
    expect(onHostChanged).toHaveBeenCalled();
  });

  it("shows why when the machine has no such session", async () => {
    api.claimLocalSession.mockRejectedValue(
      refusal(404, "not_found", "No Claude Code or Codex session on this machine (laptop)"),
    );
    const { field } = mount();
    fireEvent.change(field, { target: { value: SESSION } });
    fireEvent.click(screen.getByRole("button", { name: /^Claim$/ }));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /No Claude Code or Codex session/,
    );
    expect(push).not.toHaveBeenCalled();
  });
});
