/**
 * Codex reads its MCP servers from `$CODEX_HOME/config.toml` (`~/.codex` by
 * default) as `[mcp_servers.<name>]` tables — it never reads the `.mcp.json`
 * Claude Code takes from the checkout. So a Codex run gets the same servers
 * rendered as TOML in a `CODEX_HOME` of its own under the run's home
 * (`utils/harness-config.ts`), because concurrent runs on a repo pod (one per
 * worktree) can have different connections and must not share a config
 * file, and because Codex also writes its session logs there, which must
 * never land in the checkout.
 */
/** An MCP server as `.mcp.json` carries it (stdio only). */
export interface CodexMcpServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** The env var the exec scripts turn into `CODEX_HOME`. */
export const OPTIO_CODEX_HOME = "OPTIO_CODEX_HOME";

/** Script lines that point Codex at the run's own home, when it has one. */
export const EXPORT_CODEX_HOME: readonly string[] = [
  `if [ -n "\${${OPTIO_CODEX_HOME}:-}" ]; then export CODEX_HOME="\$${OPTIO_CODEX_HOME}"; fi`,
];

/**
 * Script lines that sign `codex exec` in with the stored OpenAI key. The key
 * is stored and injected as `OPENAI_API_KEY`, but `codex exec` reads only
 * `CODEX_API_KEY` (a login in `$CODEX_HOME/auth.json` aside, which a run's own
 * home never has) and otherwise sends no credentials at all. Only for a run
 * that signs in with a key: a Bedrock run that happens to have
 * an OpenAI key in its env is left alone, and so is a `CODEX_API_KEY` the
 * work set itself.
 */
export const EXPORT_CODEX_API_KEY: readonly string[] = [
  `if [ "\${OPTIO_CODEX_AUTH_MODE:-api-key}" = "api-key" ] && [ -n "\${OPENAI_API_KEY:-}" ] && [ -z "\${CODEX_API_KEY:-}" ]; then export CODEX_API_KEY="$OPENAI_API_KEY"; fi`,
];

/** A TOML basic string: quoted, with quotes, backslashes, and control characters escaped. */
export function tomlString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return out + '"';
}

/** A TOML key: bare when it can be, quoted otherwise. */
export function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

/**
 * The `config.toml` fragment declaring these MCP servers to Codex, in the
 * order given. Empty when there are none. Stdio tables only: an http server
 * has no command for Codex to run.
 */
export function codexMcpConfigToml(
  servers: Record<string, CodexMcpServer | { type: "http"; url: string }>,
): string {
  const lines: string[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (!("command" in server)) continue;
    lines.push(`[mcp_servers.${tomlKey(name)}]`);
    lines.push(`command = ${tomlString(server.command)}`);
    lines.push(`args = [${server.args.map(tomlString).join(", ")}]`);
    const env = Object.entries(server.env ?? {});
    if (env.length > 0) {
      lines.push("");
      lines.push(`[mcp_servers.${tomlKey(name)}.env]`);
      for (const [k, v] of env) lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
