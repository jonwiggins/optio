import { z } from "zod";

export const mcpEndpoint = z
  .string()
  .url()
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ["https:", "http:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  }, "Use an HTTP(S) MCP endpoint without credentials, query or fragment");

export const mcpHeaders = z
  .record(z.string().regex(/^[a-zA-Z0-9_-]+$/), z.string().regex(/^[^\r\n]*$/))
  .refine(
    (headers) =>
      Object.entries(headers).every(
        ([key, value]) =>
          !/authorization|token|cookie|api[-_]?key|secret/i.test(key) ||
          /\$\{\{[^}]+\}\}/.test(value),
      ),
    "Use secret references for authentication headers",
  );

export function refineMcpTransport(value: Record<string, unknown>, ctx: z.RefinementCtx) {
  const http = value.url != null || value.headers != null || value.transport === "http";
  if (
    http &&
    (value.command != null ||
      value.args != null ||
      value.installCommand != null ||
      value.env != null ||
      value.transport === "stdio")
  ) {
    for (const path of ["command", "url"])
      ctx.addIssue({
        code: "custom",
        path: [path],
        message: "Cannot mix stdio (command, args, installCommand, env) with HTTP (url, headers)",
      });
  }
  if (http && !value.url)
    ctx.addIssue({ code: "custom", message: "An HTTP MCP server needs a url", path: ["url"] });
  if (!http && !value.command)
    ctx.addIssue({
      code: "custom",
      message: "A stdio MCP server needs a command",
      path: ["command"],
    });
}
