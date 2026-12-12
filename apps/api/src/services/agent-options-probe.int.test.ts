/**
 * The live model list's credential lookup against real Postgres (issue #902).
 * A deployment's agent sign-in is a `global` secret, stored with no workspace;
 * a signed-in caller always has one. The probe has to find the secret the way
 * a pod run does, or everyone signed in gets the hardcoded baseline.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const guardedFetch = vi.hoisted(() => vi.fn());
vi.mock("../utils/outbound-url.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/outbound-url.js")>()),
  guardedFetch,
}));

import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import { getProviderOptions } from "./agent-options-service.js";
import { deleteSecret, storeSecret } from "./secret-service.js";

const LIVE_ONLY_MODEL = "claude-opus-9-9";

let workspaceId: string;

beforeAll(async () => {
  workspaceId = (await insertWorkspace()).id;
});

beforeEach(async () => {
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
    await deleteSecret(name, "global").catch(() => {});
  }
  guardedFetch.mockReset();
  guardedFetch.mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          data: [{ id: LIVE_ONLY_MODEL, display_name: "Opus 9.9" }],
          has_more: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
});

describe("live model probe credentials", () => {
  it("probes with the deployment's OAuth token for a caller in a workspace", async () => {
    await storeSecret("CLAUDE_CODE_OAUTH_TOKEN", "oauth-token-value", "global");

    const result = await getProviderOptions("anthropic", { workspaceId, forceRefresh: true });

    expect(result.error).toBeUndefined();
    expect(result.source).toBe("live");
    expect(JSON.stringify(result.catalog)).toContain(LIVE_ONLY_MODEL);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    const [url, init] = guardedFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models\?/);
    expect(init.headers.Authorization).toBe("Bearer oauth-token-value");
  });

  it("probes the deployment's gateway with its API key for a caller in a workspace", async () => {
    await storeSecret("ANTHROPIC_API_KEY", "api-key-value", "global");
    await storeSecret("ANTHROPIC_BASE_URL", "https://gateway.example.com", "global");

    const result = await getProviderOptions("anthropic", { workspaceId, forceRefresh: true });

    expect(result.source).toBe("live");
    const [url, init] = guardedFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toMatch(/^https:\/\/gateway\.example\.com\/v1\/models\?/);
    expect(init.headers["x-api-key"]).toBe("api-key-value");
  });

  it("still returns the baseline when no credential is stored", async () => {
    const result = await getProviderOptions("anthropic", { workspaceId, forceRefresh: true });

    expect(result.source).toBe("baseline");
    expect(guardedFetch).not.toHaveBeenCalled();
  });
});
