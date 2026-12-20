import type { AgentTaskInput, AgentContainerConfig, AgentResult } from "@optio/shared";

/**
 * An agent's result, read line by line as its output streams (a worker
 * never holds a run's whole output: docs/plans/scale-out.md §1). Lines come
 * in order, without their newline; `finish` reads the result once the
 * agent exited.
 */
export interface AgentResultParser {
  push(line: string): void;
  finish(exitCode: number): AgentResult;
}

export interface AgentAdapter {
  readonly type: string;
  readonly displayName: string;

  /** Validate that required secrets are available */
  validateSecrets(availableSecrets: string[]): { valid: boolean; missing: string[] };

  /** Build the container configuration for running this agent */
  buildContainerConfig(input: AgentTaskInput): AgentContainerConfig;

  /** Parse agent output to determine the result (a whole output: `createResultParser` fed every line) */
  parseResult(exitCode: number, logs: string): AgentResult;

  /** A parser to feed the agent's output line by line as it streams */
  createResultParser(): AgentResultParser;
}

/** Feeds a whole output to a line parser: what every adapter's `parseResult` is. */
export function parseAllLines(
  parser: AgentResultParser,
  exitCode: number,
  logs: string,
): AgentResult {
  for (const line of logs.split("\n")) parser.push(line);
  return parser.finish(exitCode);
}

/** Keep the first PR link in streamed output. Each pattern starts at an HTTPS scheme. */
export function firstPrMatch(re: RegExp): {
  push(line: string): void;
  readonly value: RegExpMatchArray | null;
} {
  let value: RegExpMatchArray | null = null;
  return {
    push(line) {
      if (value !== null) return;
      // Treat adjacent links as separate candidates. Each matcher anchors at the scheme.
      if (!line.includes("https://")) return;
      for (const candidate of line.split(/(?=https:\/\/)/)) {
        value = candidate.match(re);
        if (value !== null) return;
      }
    },
    get value() {
      return value;
    },
  };
}

/** Match the diagnostic's words in order without rescanning partial matches. */
export function inOrder(line: string, ...words: string[]): boolean {
  const text = line.toLowerCase();
  let start = 0;
  for (const word of words) {
    const index = text.indexOf(word, start);
    if (index < 0) return false;
    start = index + word.length;
  }
  return true;
}
