import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  getDeploymentSettings: vi.fn(),
  updateDeploymentSettings: vi.fn(),
  listDeploymentAdmins: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({ api }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { DeploymentAdminsAllWorkspaces } from "./deployment-admins-all-workspaces";

const off = { value: false, source: "environment", environment: false };
const settings = (over: Record<string, unknown> = {}) => ({
  workspaceCreation: { value: "everyone", source: "environment", environment: "everyone" },
  deploymentAdminsAllWorkspaces: off,
  canEdit: true,
  mayCreateWorkspace: true,
  ...over,
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("DeploymentAdminsAllWorkspaces", () => {
  it("is not shown to someone who isn't a deployment admin", async () => {
    api.getDeploymentSettings.mockResolvedValue(settings({ canEdit: false }));
    const { container } = render(<DeploymentAdminsAllWorkspaces />);
    await waitFor(() => expect(api.getDeploymentSettings).toHaveBeenCalled());
    expect(container.textContent).toBe("");
    expect(api.listDeploymentAdmins).not.toHaveBeenCalled();
  });

  it("turns on in the app, and off again (back to the default)", async () => {
    api.getDeploymentSettings.mockResolvedValue(settings());
    api.listDeploymentAdmins.mockResolvedValue({
      admins: [
        { id: "u1", email: "ops@acme.io", displayName: "Ops Lead", fromEnvironment: true },
        { id: "u2", email: "sre@acme.io", displayName: "", fromEnvironment: false },
      ],
    });
    api.updateDeploymentSettings.mockResolvedValue(
      settings({ deploymentAdminsAllWorkspaces: { ...off, value: true, source: "app" } }),
    );
    render(<DeploymentAdminsAllWorkspaces />);

    const offButton = await screen.findByRole("button", { name: "Off" });
    expect(offButton.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByTestId("all-workspaces-config-note")).toBeNull();
    // The group whose access this decides, with where to manage it.
    const group = await screen.findByRole("list", { name: "Deployment admins" });
    expect(group.textContent).toContain("Ops Lead");
    expect(group.textContent).toContain("sre@acme.io");

    fireEvent.click(screen.getByRole("button", { name: "On" }));
    await waitFor(() =>
      expect(api.updateDeploymentSettings).toHaveBeenCalledWith({
        deploymentAdminsAllWorkspaces: true,
      }),
    );
    expect((await screen.findByRole("button", { name: "On" })).getAttribute("aria-pressed")).toBe(
      "true",
    );

    api.updateDeploymentSettings.mockResolvedValue(settings());
    fireEvent.click(screen.getByRole("button", { name: "Off" }));
    await waitFor(() =>
      expect(api.updateDeploymentSettings).toHaveBeenLastCalledWith({
        deploymentAdminsAllWorkspaces: null,
      }),
    );
  });

  it("shows a value the deployment's config sets greyed out, and can't change it", async () => {
    api.getDeploymentSettings.mockResolvedValue(
      settings({
        deploymentAdminsAllWorkspaces: {
          value: true,
          environment: true,
          source: "config",
          configEnv: "OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES",
        },
      }),
    );
    api.listDeploymentAdmins.mockResolvedValue({ admins: [] });
    render(<DeploymentAdminsAllWorkspaces />);

    const on = await screen.findByRole("button", { name: "On" });
    expect(on.getAttribute("aria-pressed")).toBe("true");
    const offButton = screen.getByRole("button", { name: "Off" }) as HTMLButtonElement;
    expect(offButton.disabled).toBe(true);
    expect(screen.getByTestId("all-workspaces-switch").getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByTestId("all-workspaces-config-note").textContent).toContain(
      "Set by OPTIO_DEPLOYMENT_ADMINS_ALL_WORKSPACES in the deployment config",
    );

    fireEvent.click(offButton);
    fireEvent.click(on);
    expect(api.updateDeploymentSettings).not.toHaveBeenCalled();
  });
});
