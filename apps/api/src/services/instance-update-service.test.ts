import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { getInstanceUpdatePlan, inspectImages } from "./instance-update-service.js";
import { resetVersionCache } from "./version-service.js";

beforeEach(() => {
  resetVersionCache();
  vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
  vi.stubEnv("OPTIO_UPDATE_CHECK", "true");
  vi.stubEnv("OPTIO_VERSION", "0.28.0");
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({
        draft: false,
        prerelease: false,
        published_at: "2026-12-11T00:00:00Z",
        tag_name: "v0.28.0",
      }),
    ),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("instance update plans", () => {
  it("detects a local override even with a release version baked into the API", async () => {
    const images = [
      { name: "api", image: "optio-api:local-123", imagePullPolicy: "Never" },
      { name: "web", image: "private.example/path:123" },
    ];
    const plan = await getInstanceUpdatePlan(async (version) => inspectImages(version, images));
    expect(plan.status).toBe("local");
    expect(plan.blockers).toContain("local_images");
    expect(JSON.stringify(plan)).not.toContain("private.example");
    expect(plan.canApply).toBe(false);
  });
  it("checks both images against the running version", () => {
    const pair = ["api", "web"].map((name) => ({
      name,
      image: `ghcr.io/jonwiggins/optio-${name}:0.28.0`,
    }));
    expect(inspectImages("0.28.0", pair)).toBe("matching_tags");
    pair[1].image = "ghcr.io/jonwiggins/optio-web:0.27.0";
    expect(inspectImages("0.28.0", pair)).toBe("image_mismatch");
    expect(inspectImages("0.28.0", [])).toBe("unknown");
  });
  it("keeps local build metadata distinct from a real release", async () => {
    vi.stubEnv("OPTIO_VERSION", "0.28.0+local.abc12345");
    const inspect = vi.fn();
    expect(await getInstanceUpdatePlan(inspect)).toMatchObject({
      current: "0.28.0+local.abc12345",
      status: "local",
      canApply: false,
    });
    expect(inspect).not.toHaveBeenCalled();
  });
  it.each([
    ["0.27.9", "available"],
    ["0.28.0", "current"],
    ["0.29.0", "ahead"],
  ])("never treats %s as approval", async (version, status) => {
    vi.stubEnv("OPTIO_VERSION", version);
    const plan = await getInstanceUpdatePlan(async () => "matching_tags");
    expect(plan.status).toBe(status);
    expect(plan.blockers).toEqual(
      expect.arrayContaining(["baseline_unknown", "backup_unverified", "updater_unavailable"]),
    );
    expect(plan.canApply).toBe(false);
  });
  it("skips even the local probe for a managed install", async () => {
    vi.stubEnv("OPTIO_UPDATE_CHECK", "false");
    const inspect = vi.fn();
    expect(await getInstanceUpdatePlan(inspect)).toMatchObject({
      status: "disabled",
      blockers: ["managed"],
      canApply: false,
    });
    expect(inspect).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
