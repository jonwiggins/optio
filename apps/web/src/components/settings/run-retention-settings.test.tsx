import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  getDeploymentSettings: vi.fn(),
  updateDeploymentSettings: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({ api }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { RunRetentionSettings } from "./run-retention-settings";

const ENV = "OPTIO_RUN_LOG_RETENTION_DAYS";
const retention = (value: number | null, source: "config" | "app" | "environment") => ({
  value,
  source,
  environment: source === "config" ? value : null,
  configEnv: source === "config" ? ENV : undefined,
  min: 1,
  max: 36500,
});
const settings = (r: ReturnType<typeof retention>, canEdit = true) => ({
  canEdit,
  runRetention: r,
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("RunRetentionSettings", () => {
  it("is not shown to someone who isn't a deployment admin", async () => {
    api.getDeploymentSettings.mockResolvedValue(settings(retention(null, "environment"), false));
    const { container } = render(<RunRetentionSettings />);
    await waitFor(() => expect(api.getDeploymentSettings).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("says logs are kept forever by default, for every workspace", async () => {
    api.getDeploymentSettings.mockResolvedValue(settings(retention(null, "environment")));
    render(<RunRetentionSettings />);
    expect(await screen.findByText("Kept forever")).toBeTruthy();
    const text = screen.getByTestId("run-retention").textContent;
    expect(text).toContain("until the run is deleted");
    expect(text).toContain("every workspace");
  });

  it("saves a number of days after asking, and Keep forever as null", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    api.getDeploymentSettings.mockResolvedValue(settings(retention(null, "environment")));
    api.updateDeploymentSettings.mockResolvedValue(settings(retention(90, "app")));
    render(<RunRetentionSettings />);
    fireEvent.click(await screen.findByText("Delete after N days"));
    fireEvent.change(screen.getByLabelText("Delete after"), { target: { value: "90" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(api.updateDeploymentSettings).toHaveBeenCalledWith({ runRetentionDays: 90 }),
    );
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Deleted after 90 days")).toBeTruthy();

    api.updateDeploymentSettings.mockResolvedValue(settings(retention(null, "environment")));
    fireEvent.click(screen.getByText("Keep forever"));
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(api.updateDeploymentSettings).toHaveBeenLastCalledWith({ runRetentionDays: null }),
    );
    // Keeping everything deletes nothing: no confirmation.
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("won't save days outside 1-36500 or not whole, nor when the confirmation is declined", async () => {
    vi.stubGlobal(
      "confirm",
      vi.fn(() => false),
    );
    api.getDeploymentSettings.mockResolvedValue(settings(retention(null, "environment")));
    render(<RunRetentionSettings />);
    fireEvent.click(await screen.findByText("Delete after N days"));
    const input = screen.getByLabelText("Delete after");
    const save = screen.getByText("Save").closest("button")!;
    for (const bad of ["0", "36501", "1.5", ""]) {
      fireEvent.change(input, { target: { value: bad } });
      expect(save.disabled).toBe(true);
    }
    fireEvent.change(input, { target: { value: "30" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(api.updateDeploymentSettings).not.toHaveBeenCalled();
  });

  it("shows a value the deployment's config sets greyed out, naming the env var, with no Save", async () => {
    api.getDeploymentSettings.mockResolvedValue(settings(retention(30, "config")));
    render(<RunRetentionSettings />);
    expect(await screen.findByText("Deleted after 30 days")).toBeTruthy();
    expect(screen.getByTestId("run-retention-managed").textContent).toContain(
      `Set by ${ENV} in the deployment config`,
    );
    expect((screen.getByLabelText("Delete after") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByText("Save")).toBeNull();
    // The other choice can't be picked.
    const forever = screen.getByText("Keep forever").closest("button")!;
    expect(forever.disabled).toBe(true);
  });
});
