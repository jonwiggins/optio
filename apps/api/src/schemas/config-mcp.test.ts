import { describe, expect, it } from "vitest";
import { ManifestSchema } from "./config.js";

const mcpManifest = (spec: Record<string, unknown>) => ({
  apiVersion: "optio/v1",
  kind: "McpServer",
  metadata: { name: "wiki" },
  spec,
});

describe("McpServer manifest spec", () => {
  it("accepts a stdio server with command", () => {
    const result = ManifestSchema.safeParse(mcpManifest({ command: "npx" }));
    expect(result.success).toBe(true);
  });

  it("accepts an http server with transport, url and headers", () => {
    const result = ManifestSchema.safeParse(
      mcpManifest({
        transport: "http",
        url: "https://wiki.example.com/mcp",
        headers: { Authorization: "Bearer ${{WIKI_TOKEN}}" },
      }),
    );
    expect(result.success).toBe(true);
  });

  it("rejects http with command, naming both field groups", () => {
    const result = ManifestSchema.safeParse(
      mcpManifest({
        transport: "http",
        url: "https://wiki.example.com/mcp",
        command: "npx",
      }),
    );
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error)).toContain("command");
    expect(JSON.stringify(result.error)).toContain("url");
  });

  it("rejects http with args", () => {
    const result = ManifestSchema.safeParse(
      mcpManifest({
        transport: "http",
        url: "https://wiki.example.com/mcp",
        args: ["-y", "mcp-remote"],
      }),
    );
    expect(result.success).toBe(false);
  });

  it("rejects http with installCommand", () => {
    const result = ManifestSchema.safeParse(
      mcpManifest({
        transport: "http",
        url: "https://wiki.example.com/mcp",
        installCommand: "npm i -g mcp-remote",
      }),
    );
    expect(result.success).toBe(false);
  });

  it("rejects stdio with url", () => {
    const result = ManifestSchema.safeParse(
      mcpManifest({ command: "npx", url: "https://wiki.example.com/mcp" }),
    );
    expect(result.success).toBe(false);
  });

  it("rejects stdio with headers", () => {
    const result = ManifestSchema.safeParse(
      mcpManifest({ command: "npx", headers: { Authorization: "Bearer x" } }),
    );
    expect(result.success).toBe(false);
  });

  it("rejects http without url", () => {
    const result = ManifestSchema.safeParse(mcpManifest({ transport: "http" }));
    expect(result.success).toBe(false);
  });

  it("rejects neither command nor url", () => {
    const result = ManifestSchema.safeParse(mcpManifest({}));
    expect(result.success).toBe(false);
  });
});
