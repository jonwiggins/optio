/** Older and custom agent images continue to run their native CLI directly. */
export function observeSubagents(bin: "claude" | "codex"): string {
  return `if [ -r /opt/optio/subagent-observer.mjs ]; then ${bin}() { node /opt/optio/subagent-observer.mjs ${bin} "$@"; }; fi`;
}
