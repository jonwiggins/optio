import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockRetrieveSecret = vi.fn();
const mockRedisGet = vi.fn();
const mockRedisSet = vi.fn();
const mockRedisDel = vi.fn();

vi.mock("./secret-service.js", () => ({
  retrieveSecretWithFallback: (...args: unknown[]) => mockRetrieveSecret(...args),
}));

vi.mock("./event-bus.js", () => ({
  getRedisClient: () => ({
    get: (...args: unknown[]) => mockRedisGet(...args),
    set: (...args: unknown[]) => mockRedisSet(...args),
    del: (...args: unknown[]) => mockRedisDel(...args),
    scanStream: () => {
      return {
        on(event: string, cb: (arg?: unknown) => void) {
          if (event === "end") queueMicrotask(() => cb());
          return this;
        },
      };
    },
  }),
}));

const mockLogWarn = vi.fn();
vi.mock("../logger.js", () => ({
  logger: { warn: (...args: unknown[]) => mockLogWarn(...args), info: vi.fn(), error: vi.fn() },
}));

const mockCodexModelsFor = vi.fn();
vi.mock("./local-host-service.js", () => ({
  codexModelsFor: (...args: unknown[]) => mockCodexModelsFor(...args),
}));

import {
  getProviderOptions,
  modelBelongsToAgent,
  resolveLiveModelId,
} from "./agent-options-service.js";
import { setOutboundDefaults } from "../utils/outbound-url.js";

const originalFetch = globalThis.fetch;

// The Anthropic probe goes through the outbound guard. Resolve every name to a
// public address (no real DNS), apply the default policy regardless of the
// environment, and hand the request to whatever `globalThis.fetch` a test stubs.
setOutboundDefaults({
  resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
  policy: { allowPrivate: false, allowedHosts: [], allowAll: false },
  fetchImpl: (url, init) => globalThis.fetch(url, init),
});

describe("getProviderOptions", () => {
  beforeEach(() => {
    mockRetrieveSecret.mockReset();
    mockRedisGet.mockReset();
    mockRedisSet.mockReset();
    mockRedisDel.mockReset();
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns the baseline when the provider doesn't support live refresh", async () => {
    const result = await getProviderOptions("copilot");
    expect(result.source).toBe("baseline");
    expect(result.cached).toBe(false);
    expect(result.catalog.provider).toBe("copilot");
    expect(mockRetrieveSecret).not.toHaveBeenCalled();
  });

  it("returns the baseline when no credential is configured", async () => {
    mockRetrieveSecret.mockRejectedValue(new Error("Secret not found"));
    const result = await getProviderOptions("anthropic");
    expect(result.source).toBe("baseline");
    expect(mockRetrieveSecret).toHaveBeenCalledWith("ANTHROPIC_API_KEY", "global", undefined);
    expect(mockRetrieveSecret).toHaveBeenCalledWith("CLAUDE_CODE_OAUTH_TOKEN", "global", undefined);
  });

  it("falls back to the Claude OAuth token when no API key is configured", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) =>
      name === "CLAUDE_CODE_OAUTH_TOKEN"
        ? Promise.resolve("sk-ant-oat01-xxx")
        : Promise.reject(new Error("Secret not found")),
    );
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [{ id: "claude-new-model-id" }] }),
    });
    globalThis.fetch = fetchSpy;

    const result = await getProviderOptions("anthropic");
    expect(result.source).toBe("live");
    expect(result.catalog.models.some((m) => m.id === "claude-new-model-id")).toBe(true);
    const headers = fetchSpy.mock.calls[0][1].headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-ant-oat01-xxx");
    expect(headers["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect(headers["x-api-key"]).toBeUndefined();
  });

  it("follows pagination on the anthropic models endpoint", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            data: [{ id: "claude-page-1" }],
            has_more: true,
            last_id: "claude-page-1",
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ data: [{ id: "claude-page-2" }], has_more: false }),
      });
    globalThis.fetch = fetchSpy;

    const result = await getProviderOptions("anthropic");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const secondUrl = new URL(String(fetchSpy.mock.calls[1][0]));
    expect(secondUrl.searchParams.get("after_id")).toBe("claude-page-1");
    expect(result.catalog.models.some((m) => m.id === "claude-page-1")).toBe(true);
    expect(result.catalog.models.some((m) => m.id === "claude-page-2")).toBe(true);
  });

  it("uses upstream display names as labels for live models", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [{ id: "claude-opus-5", display_name: "Claude Opus 5" }],
        }),
    });

    const result = await getProviderOptions("anthropic");
    const added = result.catalog.models.find((m) => m.id === "claude-opus-5");
    // Brand prefix dropped so it reads like the baseline's "Opus 4.8".
    expect(added?.label).toBe("Opus 5");
    expect(added?.family).toBe("opus");
  });

  it("probes the ANTHROPIC_BASE_URL gateway when one is configured", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) => {
      if (name === "ANTHROPIC_API_KEY") return Promise.resolve("gateway-key");
      if (name === "ANTHROPIC_BASE_URL")
        return Promise.resolve(" https://llm.example.com/anthropic/ ");
      return Promise.reject(new Error("Secret not found"));
    });
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [{ id: "claude-gateway-model" }] }),
    });
    globalThis.fetch = fetchSpy;

    const result = await getProviderOptions("anthropic", { workspaceId: "ws-1" });
    expect(mockRetrieveSecret).toHaveBeenCalledWith("ANTHROPIC_BASE_URL", "global", "ws-1");
    const url = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe("https://llm.example.com/anthropic/v1/models");
    const headers = fetchSpy.mock.calls[0][1].headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("gateway-key");
    expect(result.source).toBe("live");
    expect(result.catalog.models.some((m) => m.id === "claude-gateway-model")).toBe(true);
  });

  it("keys the cache on the gateway, so switching it refreshes the list", async () => {
    let baseUrl = "https://gw-a.example.com";
    mockRetrieveSecret.mockImplementation((name: unknown) => {
      if (name === "ANTHROPIC_API_KEY") return Promise.resolve("gateway-key");
      if (name === "ANTHROPIC_BASE_URL") return Promise.resolve(baseUrl);
      return Promise.reject(new Error("Secret not found"));
    });
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [{ id: "claude-x" }] }),
    });

    await getProviderOptions("anthropic");
    baseUrl = "https://gw-b.example.com";
    await getProviderOptions("anthropic");
    const keys = mockRedisSet.mock.calls.map((c) => c[0]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("ignores an invalid ANTHROPIC_BASE_URL and probes Anthropic directly", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) => {
      if (name === "ANTHROPIC_API_KEY") return Promise.resolve("sk-ant-xxx");
      if (name === "ANTHROPIC_BASE_URL") return Promise.resolve("not a url");
      return Promise.reject(new Error("Secret not found"));
    });
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [] }),
    });
    globalThis.fetch = fetchSpy;

    await getProviderOptions("anthropic");
    const url = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe("https://api.anthropic.com/v1/models");
  });

  it("ignores an ANTHROPIC_BASE_URL with credentials in it", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) => {
      if (name === "ANTHROPIC_API_KEY") return Promise.resolve("sk-ant-xxx");
      if (name === "ANTHROPIC_BASE_URL") return Promise.resolve("https://user:pass@gw.example.com");
      return Promise.reject(new Error("Secret not found"));
    });
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [] }),
    });
    globalThis.fetch = fetchSpy;

    await getProviderOptions("anthropic");
    const url = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe("https://api.anthropic.com/v1/models");
  });

  it("serves the baseline with the guard's error when the gateway host is blocked", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) => {
      if (name === "ANTHROPIC_API_KEY") return Promise.resolve("gateway-key");
      if (name === "ANTHROPIC_BASE_URL") return Promise.resolve("http://169.254.169.254");
      return Promise.reject(new Error("Secret not found"));
    });
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;

    const result = await getProviderOptions("anthropic");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.source).toBe("baseline");
    expect(result.error).toBe("Couldn't reach the model provider");
    expect(result.errorDetail).toMatch(/^blocked: /);
    expect(result.errorDetail).not.toContain("gateway-key");
  });

  it("keeps the gateway out of a failed probe's error, logging the detail instead", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) => {
      if (name === "ANTHROPIC_API_KEY") return Promise.resolve("gateway-key");
      if (name === "ANTHROPIC_BASE_URL")
        return Promise.resolve("https://llm-gateway.corp.example.com/anthropic");
      return Promise.reject(new Error("Secret not found"));
    });
    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(
        new TypeError(
          "fetch failed: getaddrinfo ENOTFOUND https://llm-gateway.corp.example.com/anthropic/v1/models",
        ),
      );

    const result = await getProviderOptions("anthropic", { workspaceId: "ws-1" });
    expect(result.source).toBe("baseline");
    expect(result.error).toBe("Couldn't reach the model provider");
    expect(result.error).not.toContain("llm-gateway.corp.example.com");
    expect(result.errorDetail).toContain("llm-gateway.corp.example.com");
    expect(mockLogWarn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(mockLogWarn.mock.calls[0]);
    expect(logged).toContain("llm-gateway.corp.example.com");
    expect(logged).not.toContain("gateway-key");
  });

  it("refuses to follow a redirect from the gateway", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) => {
      if (name === "ANTHROPIC_API_KEY") return Promise.resolve("gateway-key");
      if (name === "ANTHROPIC_BASE_URL") return Promise.resolve("https://gw.example.com");
      return Promise.reject(new Error("Secret not found"));
    });
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    globalThis.fetch = fetchSpy;

    await getProviderOptions("anthropic");
    expect(fetchSpy.mock.calls[0][1].redirect).toBe("error");
  });

  it("keeps an OAuth token on Anthropic's host even when a gateway is configured", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) => {
      if (name === "CLAUDE_CODE_OAUTH_TOKEN") return Promise.resolve("oauth-token");
      if (name === "ANTHROPIC_BASE_URL") return Promise.resolve("https://gw.example.com");
      return Promise.reject(new Error("Secret not found"));
    });
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [] }),
    });
    globalThis.fetch = fetchSpy;

    await getProviderOptions("anthropic");
    const url = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(url.origin).toBe("https://api.anthropic.com");
    expect(mockRetrieveSecret.mock.calls.map((c) => c[0])).not.toContain("ANTHROPIC_BASE_URL");
  });

  it("gives up on a hung upstream and serves the baseline", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    const fetchSpy = vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    globalThis.fetch = fetchSpy;

    const result = await getProviderOptions("anthropic");
    expect(result.source).toBe("baseline");
    expect(result.errorDetail).toMatch(/timed out/);
    expect(fetchSpy.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("probes upstream and merges when no cache entry exists", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [{ id: "claude-opus-4-7" }, { id: "claude-new-model-id" }],
        }),
    });

    const result = await getProviderOptions("anthropic");
    expect(result.source).toBe("live");
    expect(result.cached).toBe(false);
    expect(result.catalog.models.some((m) => m.id === "claude-new-model-id")).toBe(true);
    expect(mockRedisSet).toHaveBeenCalled();
  });

  it("uses the cached list when present (skipping the probe)", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    mockRedisGet.mockResolvedValueOnce(
      JSON.stringify({
        models: [{ id: "claude-from-cache", displayName: "From Cache" }],
        refreshedAt: 1700000000,
      }),
    );
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;

    const result = await getProviderOptions("anthropic");
    expect(result.source).toBe("live");
    expect(result.cached).toBe(true);
    expect(result.refreshedAt).toBe(1700000000);
    expect(fetchSpy).not.toHaveBeenCalled();
    const cachedModel = result.catalog.models.find((m) => m.id === "claude-from-cache");
    expect(cachedModel?.label).toBe("From Cache");
  });

  it("reads the legacy ids-only cache shape", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    mockRedisGet.mockResolvedValueOnce(
      JSON.stringify({
        ids: ["claude-from-cache"],
        refreshedAt: 1700000000,
      }),
    );
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;

    const result = await getProviderOptions("anthropic");
    expect(result.cached).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.catalog.models.some((m) => m.id === "claude-from-cache")).toBe(true);
  });

  it("force-refresh bypasses the cache", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    mockRedisGet.mockResolvedValueOnce(
      JSON.stringify({ ids: ["cached-id"], refreshedAt: 1700000000 }),
    );
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [{ id: "fresh-id" }] }),
    });
    globalThis.fetch = fetchSpy;

    const result = await getProviderOptions("anthropic", { forceRefresh: true });
    expect(fetchSpy).toHaveBeenCalled();
    expect(result.source).toBe("live");
    expect(result.cached).toBe(false);
    expect(result.catalog.models.some((m) => m.id === "fresh-id")).toBe(true);
    expect(result.catalog.models.some((m) => m.id === "cached-id")).toBe(false);
  });

  it("probes one credential on demand at most once per window, serving the cache otherwise", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    // Another forced refresh of this credential holds the slot.
    mockRedisSet.mockImplementation((...args: unknown[]) =>
      Promise.resolve(args.includes("NX") ? null : "OK"),
    );
    mockRedisGet.mockResolvedValueOnce(
      JSON.stringify({ ids: ["cached-id"], refreshedAt: 1700000000 }),
    );
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;

    const result = await getProviderOptions("anthropic", { forceRefresh: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.cached).toBe(true);
    expect(result.catalog.models.some((m) => m.id === "cached-id")).toBe(true);
    const slot = mockRedisSet.mock.calls.find((c) => c.includes("NX"));
    expect(slot?.[0]).toMatch(/^optio:agent-options:anthropic:[0-9a-f]{16}:forced$/);
  });

  it("falls back to baseline when the upstream probe fails", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({}),
    });

    const result = await getProviderOptions("anthropic");
    expect(result.source).toBe("baseline");
    expect(result.error).toBe("Couldn't reach the model provider");
    expect(result.errorDetail).toMatch(/401/);
  });

  it("strips the `models/` prefix from gemini ids", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("aiza-xxx");
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          models: [{ name: "models/gemini-4-pro" }, { name: "models/gemini-3-pro" }],
        }),
    });

    const result = await getProviderOptions("gemini");
    expect(result.source).toBe("live");
    expect(result.catalog.models.some((m) => m.id === "gemini-4-pro")).toBe(true);
    // already in the baseline — not duplicated
    const geminiThreeProEntries = result.catalog.models.filter((m) => m.id === "gemini-3-pro");
    expect(geminiThreeProEntries.length).toBe(1);
  });
});

describe("resolveLiveModelId", () => {
  beforeEach(() => {
    mockRetrieveSecret.mockReset();
    mockRedisGet.mockReset();
    mockRedisSet.mockReset();
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const liveList = (ids: string[]) =>
    vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: ids.map((id) => ({ id })) }),
    }) as unknown as typeof fetch;

  it("resolves an alias to the newest live model of its family", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    globalThis.fetch = liveList(["claude-opus-5-5", "claude-opus-4-8"]);
    expect(await resolveLiveModelId("anthropic", "opus")).toBe("claude-opus-5-5");
  });

  it("falls back to the baseline alias without a live list", async () => {
    mockRetrieveSecret.mockRejectedValue(new Error("Secret not found"));
    expect(await resolveLiveModelId("anthropic", "opus")).toBe("claude-opus-4-8");
  });

  it("passes a pinned id through without probing", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;
    expect(await resolveLiveModelId("anthropic", "claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
    expect(await resolveLiveModelId("anthropic", "constructor")).toBe("constructor");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockRetrieveSecret).not.toHaveBeenCalled();
  });

  it("picks the newest latest model when nothing is stored", async () => {
    mockRetrieveSecret.mockResolvedValueOnce("sk-ant-xxx");
    globalThis.fetch = liveList(["claude-opus-5-5"]);
    expect(await resolveLiveModelId("anthropic", "  ")).toBe("claude-opus-5-5");
  });
});

describe("getProviderOptions for Codex", () => {
  beforeEach(() => {
    mockRetrieveSecret.mockReset();
    mockRedisGet.mockReset();
    mockRedisSet.mockReset();
    mockCodexModelsFor.mockReset();
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
    mockRetrieveSecret.mockRejectedValue(new Error("Secret not found"));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const reported = {
    host: { id: "h1", name: "MacBook-Pro" },
    codex: {
      fetchedAt: "2026-09-24T10:00:00.000Z",
      models: [
        {
          id: "gpt-5.7",
          label: "GPT-5.7",
          efforts: ["low", "medium", "high", "max"],
          defaultEffort: "medium",
        },
      ],
    },
  };

  it("leads with the Codex catalog a machine reported, and says whose", async () => {
    mockCodexModelsFor.mockResolvedValue(reported);
    const result = await getProviderOptions("openai", {
      machines: { userId: "u1", hostId: "h1" },
    });
    expect(mockCodexModelsFor).toHaveBeenCalledWith("u1", "h1");
    expect(result.source).toBe("live");
    expect(result.liveFrom).toBe("Codex on MacBook-Pro");
    expect(result.refreshedAt).toBe(Date.parse("2026-09-24T10:00:00.000Z") / 1000);
    expect(result.catalog.models[0]).toMatchObject({
      id: "gpt-5.7",
      latest: true,
      efforts: ["low", "medium", "high", "max"],
      defaultEffort: "medium",
    });
  });

  it("is the baseline when no machine reported a list, or none was asked for", async () => {
    mockCodexModelsFor.mockResolvedValue(null);
    const none = await getProviderOptions("openai", { machines: { userId: "u1" } });
    expect(none.source).toBe("baseline");
    expect(none.liveFrom).toBeUndefined();

    mockCodexModelsFor.mockResolvedValue(reported);
    const unasked = await getProviderOptions("openai");
    expect(unasked.liveFrom).toBeUndefined();
    expect(mockCodexModelsFor).toHaveBeenCalledTimes(1);
  });

  it("keeps an API key's list to the models Codex can drive", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) =>
      name === "OPENAI_API_KEY"
        ? Promise.resolve("sk-test")
        : Promise.reject(new Error("Secret not found")),
    );
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [
            { id: "gpt-5.7-codex" },
            { id: "gpt-5.7" },
            { id: "text-embedding-3-large" },
            { id: "gpt-5-audio-preview" },
            { id: "dall-e-3" },
          ],
        }),
    });
    const result = await getProviderOptions("openai");
    const ids = result.catalog.models.map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(["gpt-5.7-codex", "gpt-5.7"]));
    expect(ids).not.toContain("text-embedding-3-large");
    expect(ids).not.toContain("gpt-5-audio-preview");
    expect(ids).not.toContain("dall-e-3");
  });

  // #863: the filter knew GPT-5 alone, so a key that could see GPT-6 (and
  // whatever follows it) still got a picker that stopped at the baseline.
  it("keeps the GPT generations after 5 an API key lists, not the ones before", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) =>
      name === "OPENAI_API_KEY"
        ? Promise.resolve("sk-test")
        : Promise.reject(new Error("Secret not found")),
    );
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [
            { id: "gpt-6.3-sol" },
            { id: "gpt-6.3-sol-2026-12-02" },
            { id: "gpt-7-terra" },
            { id: "gpt-12" },
            { id: "gpt-6-realtime" },
            { id: "gpt-6.3-sol-transcribe" },
            { id: "gpt-4o" },
            { id: "gpt-4.1-mini" },
            { id: "gpt-3.5-turbo" },
            { id: "gpt-image-2" },
          ],
        }),
    });
    const result = await getProviderOptions("openai");
    expect(result.source).toBe("live");
    const ids = result.catalog.models.filter((m) => m.source === "live").map((m) => m.id);
    expect(ids).toEqual(["gpt-6.3-sol", "gpt-6.3-sol-2026-12-02", "gpt-7-terra", "gpt-12"]);
  });

  it("filters a list cached before the filter existed too", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) =>
      name === "OPENAI_API_KEY"
        ? Promise.resolve("sk-test")
        : Promise.reject(new Error("Secret not found")),
    );
    mockRedisGet.mockResolvedValue(
      JSON.stringify({ models: [{ id: "whisper-1" }, { id: "gpt-5.9" }], refreshedAt: 1 }),
    );
    const ids = (await getProviderOptions("openai")).catalog.models.map((m) => m.id);
    expect(ids).toContain("gpt-5.9");
    expect(ids).not.toContain("whisper-1");
  });
});

describe("anthropicEfforts", () => {
  it("reads a model's supported effort levels in Claude Code's order", async () => {
    const { anthropicEfforts } = await import("./agent-options-service.js");
    expect(
      anthropicEfforts({
        supported: true,
        max: { supported: true },
        low: { supported: true },
        xhigh: { supported: false },
        high: { supported: true },
        medium: { supported: true },
      }),
    ).toEqual(["low", "medium", "high", "max"]);
    expect(anthropicEfforts({ supported: false })).toEqual([]);
    expect(anthropicEfforts(undefined)).toBeUndefined();
  });
});

describe("modelBelongsToAgent (#644)", () => {
  beforeEach(() => {
    mockRetrieveSecret.mockReset();
    mockRedisGet.mockReset();
    mockRedisSet.mockReset();
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("answers from the baseline catalog without probing", async () => {
    expect(await modelBelongsToAgent("claude-code", "opus")).toBe(true);
    expect(await modelBelongsToAgent("claude-code", "claude-opus-4-7")).toBe(true);
    expect(mockRetrieveSecret).not.toHaveBeenCalled();
  });

  it("accepts a model only the live list offers", async () => {
    mockRetrieveSecret.mockImplementation((name: unknown) =>
      name === "ANTHROPIC_API_KEY"
        ? Promise.resolve("sk-ant-xxx")
        : Promise.reject(new Error("Secret not found")),
    );
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ data: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }] }),
    });

    expect(
      await modelBelongsToAgent("claude-code", "claude-opus-5-5", { workspaceId: "ws-1" }),
    ).toBe(true);
    expect(mockRetrieveSecret).toHaveBeenCalledWith("ANTHROPIC_API_KEY", "global", "ws-1");
  });

  it("rejects a model neither list offers; a probe that cannot run keeps the baseline answer", async () => {
    mockRetrieveSecret.mockRejectedValue(new Error("Secret not found"));
    expect(await modelBelongsToAgent("claude-code", "claude-opus-5-5")).toBe(false);
    expect(await modelBelongsToAgent("gemini", "sonnet")).toBe(false);
  });
});
