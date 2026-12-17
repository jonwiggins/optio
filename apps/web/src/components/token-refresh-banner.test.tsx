import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const admin = {
  isAdmin: true,
  isDeploymentAdmin: true,
  canManageDeploymentSecrets: true,
  authDisabled: false,
  user: { workspaceRole: "admin" },
};
const currentUser = vi.fn(() => admin);
vi.mock("@/hooks/use-current-user", () => ({ useCurrentUser: () => currentUser() }));
const createSecret = vi.fn();
const listLocalHosts = vi.fn();
const refreshClaudeTokenFromHost = vi.fn();
vi.mock("@/lib/api-client", () => ({
  api: {
    createSecret: (...args: unknown[]) => createSecret(...args),
    listLocalHosts: (...args: unknown[]) => listLocalHosts(...args),
    refreshClaudeTokenFromHost: (...args: unknown[]) => refreshClaudeTokenFromHost(...args),
  },
}));

import { TokenRefreshBanner } from "./token-refresh-banner";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  currentUser.mockReturnValue(admin);
});

describe("TokenRefreshBanner → refresh from a paired machine", () => {
  it("offers one click per online host that can supply the token, and keeps the paste flow", async () => {
    listLocalHosts.mockResolvedValue({
      hosts: [
        { id: "h1", name: "laptop", state: "online", claudeCredentials: true },
        { id: "h2", name: "desktop", state: "online", claudeCredentials: false },
        { id: "h3", name: "old", state: "offline", claudeCredentials: true },
      ],
    });
    refreshClaudeTokenFromHost.mockResolvedValue({ ok: true, hostId: "h1" });
    const onSaved = vi.fn();
    render(<TokenRefreshBanner deployment onSaved={onSaved} />);

    const button = await screen.findByRole("button", { name: /Refresh from laptop/ });
    expect(screen.queryByRole("button", { name: /Refresh from desktop/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Refresh from old/ })).toBeNull();
    expect(screen.getByPlaceholderText(/Paste token here/)).toBeInTheDocument();

    fireEvent.click(button);
    await waitFor(() => expect(refreshClaudeTokenFromHost).toHaveBeenCalledWith("h1"));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it("shows only the paste flow when no machine can help", async () => {
    listLocalHosts.mockResolvedValue({ hosts: [] });
    render(<TokenRefreshBanner deployment />);
    await waitFor(() => expect(listLocalHosts).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Refresh from/ })).toBeNull();
    expect(screen.getByPlaceholderText(/Paste token here/)).toBeInTheDocument();
  });
});

describe("Claude recovery scope", () => {
  it.each([
    { role: "member", deploymentAdmin: false },
    { role: "admin", deploymentAdmin: false },
    { role: "viewer", deploymentAdmin: true },
  ])(
    "hides deployment recovery for $role with deployment admin $deploymentAdmin",
    ({ role, deploymentAdmin }) => {
      currentUser.mockReturnValue({
        ...admin,
        user: { workspaceRole: role },
        isAdmin: role === "admin",
        isDeploymentAdmin: deploymentAdmin,
        canManageDeploymentSecrets: false,
      });
      render(<TokenRefreshBanner deployment />);
      expect(screen.getByText(/Ask a deployment admin/)).toBeInTheDocument();
      expect(screen.queryByPlaceholderText(/Paste token/)).toBeNull();
      expect(listLocalHosts).not.toHaveBeenCalled();
    },
  );

  it("lets a founding admin use the server's fallback until a deployment admin is designated", async () => {
    currentUser.mockReturnValue({
      ...admin,
      isDeploymentAdmin: false,
      canManageDeploymentSecrets: true,
    });
    listLocalHosts.mockResolvedValue({ hosts: [] });
    render(<TokenRefreshBanner deployment />);
    expect(screen.getByRole("button", { name: "Update deployment token" })).toBeInTheDocument();
    await waitFor(() => expect(listLocalHosts).toHaveBeenCalled());
  });

  it("lets a deployment admin with member access paste but never request a host credential", async () => {
    currentUser.mockReturnValue({ ...admin, user: { workspaceRole: "member" }, isAdmin: false });
    createSecret.mockResolvedValue({ validation: { valid: true } });
    render(<TokenRefreshBanner deployment />);
    expect(listLocalHosts).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText(/Paste token/), {
      target: { value: "synthetic" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Update deployment token" }));
    await waitFor(() =>
      expect(createSecret).toHaveBeenCalledWith({
        name: "CLAUDE_CODE_OAUTH_TOKEN",
        value: "synthetic",
        scope: "global",
      }),
    );
  });

  it("keeps a personal token update private and offers no machine transfer", async () => {
    createSecret.mockResolvedValue({ validation: { valid: true } });
    render(<TokenRefreshBanner />);
    expect(listLocalHosts).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText(/Paste token/), {
      target: { value: "synthetic" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Update my token" }));
    await waitFor(() =>
      expect(createSecret).toHaveBeenCalledWith({
        name: "CLAUDE_CODE_OAUTH_TOKEN",
        value: "synthetic",
        scope: "user",
      }),
    );
  });
});
