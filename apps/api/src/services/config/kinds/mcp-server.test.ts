import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../../../db/client.js", () => ({ db: {} }));
vi.mock("../../../mcp-server-service.js", () => ({}));

import type { McpServerManifest } from "@optio/shared";
import { ManifestError, type ResolveContext } from "../context.js";
import { mcpServerHandler } from "./mcp-server.js";

const manifest = (spec: Record<string, unknown>) =>
  ({
    apiVersion: "optio/v1",
    kind: "McpServer",
    metadata: { name: "wiki" },
    spec,
  }) as unknown as McpServerManifest;

const ctx = (secretNames: Set<string> = new Set()) =>
  ({ secretNames, repos: new Map() }) as unknown as ResolveContext;

describe("kind: McpServer http transport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("desires an http server from transport, url and headers", async () => {
    const d = await mcpServerHandler.desire(
      manifest({
        transport: "http",
        url: "https://wiki.example.com/mcp",
        headers: { Authorization: "${{WIKI_TOKEN}}" },
      }),
      ctx(new Set(["WIKI_TOKEN"])),
    );
    expect(d.name).toBe("wiki");
    expect(d.transport).toBe("http");
    expect(d.url).toBe("https://wiki.example.com/mcp");
    expect(d.headers).toEqual({ Authorization: "${{WIKI_TOKEN}}" });
    expect(d.command).toBeNull();
  });

  it("requires header secret references to name an existing secret", async () => {
    const err = await mcpServerHandler
      .desire(
        manifest({
          transport: "http",
          url: "https://wiki.example.com/mcp",
          headers: { "X-Token": "${{NOPE}}" },
        }),
        ctx(new Set()),
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(ManifestError);
    expect(err.message).toContain("headers.X-Token");
    expect(err.message).toContain("NOPE");
  });

  it("desires a stdio server unchanged from a manifest without transport", async () => {
    const d = await mcpServerHandler.desire(
      manifest({ command: "npx", args: ["-y", "docs-mcp"] }),
      ctx(),
    );
    expect(d.command).toBe("npx");
    expect(d.args).toEqual(["-y", "docs-mcp"]);
    expect(d.transport).toBeNull();
    expect(d.url).toBeNull();
  });
});
