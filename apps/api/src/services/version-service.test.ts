import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getLatestVersion,
  getVersionObservation,
  getVersionInfo,
  isUpdateCheckEnabled,
  resetVersionCache,
} from "./version-service.js";

const fetchMock = vi.fn();
const published = {
  draft: false,
  prerelease: false,
  tag_name: "v1.2.0",
  published_at: "2026-12-11T20:00:00Z",
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

beforeEach(() => {
  resetVersionCache();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("OPTIO_VERSION", "1.0.0");
  vi.stubEnv("OPTIO_UPDATE_CHECK", "true");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("isUpdateCheckEnabled", () => {
  it("is on unless the environment says false", () => {
    expect(isUpdateCheckEnabled({})).toBe(true);
    expect(isUpdateCheckEnabled({ OPTIO_UPDATE_CHECK: "" })).toBe(true);
    expect(isUpdateCheckEnabled({ OPTIO_UPDATE_CHECK: "true" })).toBe(true);
    for (const off of ["false", "FALSE", " 0 ", "no", "off"]) {
      expect(isUpdateCheckEnabled({ OPTIO_UPDATE_CHECK: off })).toBe(false);
    }
  });
});

describe("getVersionInfo", () => {
  it("reports a published stable release instead of a provisional registry tag", async () => {
    fetchMock.mockResolvedValueOnce(json(published));

    const info = await getVersionInfo();

    expect(info).toEqual({
      current: "1.0.0",
      latest: "1.2.0",
      updateAvailable: true,
      updateCheck: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      "https://api.github.com/repos/jonwiggins/optio/releases/latest",
    );
    // Each request gives up instead of hanging on a network that drops packets.
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("makes no outbound request when the check is off", async () => {
    vi.stubEnv("OPTIO_UPDATE_CHECK", "false");

    expect(await getVersionInfo()).toEqual({
      current: "1.0.0",
      latest: null,
      updateAvailable: false,
      updateCheck: false,
    });
    expect(await getLatestVersion()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports no update when the registry can't be reached", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));

    expect(await getVersionInfo()).toEqual({
      current: "1.0.0",
      latest: null,
      updateAvailable: false,
      updateCheck: true,
    });
  });
});

describe("release discovery", () => {
  it.each([
    { draft: true },
    { prerelease: true },
    { tag_name: "v1.0.0-rc.4" },
    { tag_name: "v01.2.3" },
    { published_at: null },
    { tag_name: "v3.0.0/../../elsewhere" },
  ])("rejects unpublished or malformed metadata %j", async (fields) => {
    fetchMock.mockResolvedValueOnce(json({ ...published, ...fields }));
    expect(await getLatestVersion()).toBeNull();
  });
  it("coalesces concurrent requests and keeps the last successful time but never a stale target", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(json(published)).mockRejectedValueOnce(new Error("offline"));
    const [a, b] = await Promise.all([getVersionObservation(), getVersionObservation()]);
    expect(a).toEqual(b);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(16 * 60_000);
    const offline = await getVersionObservation();
    expect(offline.version.latest).toBeNull();
    expect(offline.lastSuccessfulCheckAt).toEqual(a.checkedAt);
    expect(offline.checkedAt).not.toBe(a.checkedAt);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.stubEnv("OPTIO_UPDATE_CHECK", "false");
    expect((await getVersionObservation()).lastSuccessfulCheckAt).toBeNull();
  });
});
