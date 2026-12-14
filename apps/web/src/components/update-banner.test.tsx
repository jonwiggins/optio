import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { InstanceUpdatePlan } from "@optio/shared";

const getPlan = vi.fn();
const identity = vi.fn();
vi.mock("@/lib/api-client", () => ({ api: { getInstanceUpdatePlan: () => getPlan() } }));
vi.mock("@/hooks/use-current-user", () => ({ useCurrentUser: () => identity() }));
import { UpdateBanner } from "./update-banner";
import { InstanceUpdateCard } from "./instance-update-card";

const sample: InstanceUpdatePlan = {
  current: "1.0.0",
  latest: "1.2.0",
  status: "available",
  checkedAt: "2026-12-11T12:00:00Z",
  lastSuccessfulCheckAt: "2026-12-11T12:00:00Z",
  updateAvailable: true,
  updateCheck: true,
  canApply: false,
  blockers: ["backup_unverified", "baseline_unknown", "release_unverified", "updater_unavailable"],
};

beforeEach(() => {
  identity.mockReturnValue({ isAdmin: true, isDeploymentAdmin: true });
  getPlan.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("UpdateBanner", () => {
  it("shows release notes and requirements without an installation control", async () => {
    getPlan.mockResolvedValue(sample);
    render(<UpdateBanner />);
    expect(await screen.findByText("Optio v1.2.0 is available")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Release notes" }).getAttribute("href")).toBe(
      "https://github.com/jonwiggins/optio/releases/tag/v1.2.0",
    );
    fireEvent.click(screen.getByText("Upgrade requirements"));
    expect(screen.getByText(/Verify a fresh backup/)).toBeVisible();
    expect(screen.getByText(/Preview only/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Dismiss/ }));
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("does not show a banner when checks are off, even with stale candidate data", async () => {
    getPlan.mockResolvedValue({ ...sample, updateCheck: false });
    const { container } = render(<UpdateBanner />);
    await waitFor(() => expect(getPlan).toHaveBeenCalled());
    expect(container.innerHTML).toBe("");
  });

  it("does not ask for a preview for a workspace-only admin", () => {
    identity.mockReturnValue({ isAdmin: true, isDeploymentAdmin: false });
    render(<UpdateBanner />);
    expect(getPlan).not.toHaveBeenCalled();
  });

  it("warns about local overrides even with a matching version", async () => {
    identity.mockReturnValue({ authDisabled: true });
    getPlan.mockResolvedValue({
      ...sample,
      status: "local",
      latest: "1.0.0",
      updateAvailable: false,
      blockers: ["local_images", "auth_disabled"],
    });
    render(<UpdateBanner />);
    expect(await screen.findByText(/Local or unverified/)).toBeTruthy();
    expect(screen.getByText(/Sign-in is disabled/)).toBeTruthy();
    expect(screen.getByText(/preserving the database major version/)).toBeTruthy();
  });

  it("shows an unknown result and last successful check when disconnected", () => {
    render(
      <InstanceUpdateCard
        plan={{ ...sample, status: "unknown", latest: null, updateAvailable: false }}
      />,
    );
    expect(screen.getByText("Latest Optio release unknown")).toBeVisible();
    expect(screen.getByText(/Last successful check/)).toBeVisible();
    expect(screen.queryByRole("link")).toBeNull();
  });
  it("omits external links on offline installations", () => {
    vi.stubGlobal("__OPTIO_CONFIG", { offlineUi: true });
    render(<InstanceUpdateCard plan={sample} />);
    expect(screen.queryByRole("link")).toBeNull();
  });
});
