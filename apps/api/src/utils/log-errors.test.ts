import pino from "pino";
import { DrizzleQueryError } from "drizzle-orm";
import { classifyError, describeError as describeAny } from "@optio/shared";
import { describe, expect, it } from "vitest";
import { logger } from "../logger.js";
import {
  describeError,
  errorLogging,
  errorMessage,
  errorText,
  serializeError,
} from "./log-errors.js";

const SECRET = "what someone said\nin private";
const failed = () => {
  const cause = Object.assign(new Error(`invalid input: "${SECRET}"`), {
    name: "PostgresError",
    severity: "ERROR",
    code: "22P02",
    detail: `Key (content)=(${SECRET})`,
    where: `JSON data, line 1: ${SECRET}`,
    table_name: "session_chat_events",
  });
  return new DrizzleQueryError("insert into t values ($1)", [SECRET], cause);
};

/** What the API's loggers write. */
function written(log: (logger: pino.Logger) => void): string {
  const lines: string[] = [];
  log(pino(errorLogging, { write: (l: string) => void lines.push(l) }));
  for (const line of lines) JSON.parse(line);
  return lines.join("");
}
const logged = (bindings: object) => written((l) => l.warn(bindings, "it failed"));

describe("logging a failed query", () => {
  it("names the failure and quotes neither the query nor its values", () => {
    for (const err of [failed(), new Error("could not save", { cause: failed() })]) {
      const line = logged({ err });
      expect(line).not.toMatch(/private|insert into/);
      expect(line).toContain("Database query failed (22P02)");
      expect(line).toContain("session_chat_events");
      expect(line).toMatch(/log-errors\.test/);
    }
    expect(logged({ err: new Error("could not save", { cause: failed() }) })).toContain(
      "could not save",
    );
  });

  it("covers the logger the services use", () => {
    const own = logger as unknown as Record<symbol, Record<string, unknown>>;
    expect(own[pino.symbols.serializersSym].err).toBe(serializeError);
    expect(own[pino.symbols.hooksSym]).toMatchObject(errorLogging.hooks);
  });

  it.each<[string, (l: pino.Logger) => void]>([
    ["one of several", (l) => l.warn({ err: new AggregateError([failed(), new Error("b")]) }, "x")],
    [
      "a cause of one of several",
      (l) => l.warn({ err: new AggregateError([new Error("a", { cause: failed() })]) }, "x"),
    ],
    [
      "a message copied to another error",
      (l) => l.warn({ err: new Error(`Sync: ${failed().message}`) }, "x"),
    ],
    ["an error with no message", (l) => l.error(failed())],
    ["bindings with no message", (l) => l.error({ err: failed() })],
    ["Postgres's own, with no message", (l) => l.error(failed().cause)],
    ["a string", (l) => l.warn({ error: failed().message, n: 1 }, "x")],
    ["a string cut short", (l) => l.warn({ error: failed().message.slice(0, 40) }, "x")],
    ["a nested string", (l) => l.warn({ a: { b: [String(failed())] } }, "x")],
    ["the message", (l) => l.warn(`it failed: ${failed().message}`)],
    ["a child's bindings", (l) => l.child({ error: failed().message }).warn("x")],
  ])("quotes nothing from %s", (_name, log) => {
    const line = written(log);
    expect(line).toContain("Database query failed");
    expect(line).not.toMatch(/private|insert into/);
  });

  it("keeps the rest of a line, and other errors' own message", () => {
    const line = written((l) =>
      l.warn({ error: `say "hi"\\ ${failed().message}`, after: "kept" }, "m"),
    );
    expect(JSON.parse(line)).toMatchObject({
      error: 'say "hi"\\ Database query failed',
      after: "kept",
      msg: "m",
    });
    expect(JSON.parse(written((l) => l.error(new Error("exit code 1"))))).toMatchObject({
      msg: "exit code 1",
      err: { message: "exit code 1" },
    });
    expect(JSON.parse(written((l) => l.info("%s of %d", "a", 2)))).toMatchObject({ msg: "a of 2" });
  });

  it.each([
    ["plain text", "private "],
    ["escapes", '\n"\\'],
  ])("writes a line however long the value is: %s", (_name, part) => {
    const error = `Failed query: ${part.repeat(12_000_000 / part.length)}`;
    const line = written((l) => l.warn({ error, after: "kept" }, "m"));
    expect(line.length).toBeLessThan(500);
    expect(JSON.parse(line)).toMatchObject({ error: "Database query failed", after: "kept" });
  });

  it("never throws, whatever the error is like", () => {
    const odd = Object.assign(new Error(), { message: { not: "text" } });
    const hostile = Object.defineProperty(new Error("x"), "message", {
      get: () => {
        throw new Error("private");
      },
    });
    for (const err of [odd, hostile]) {
      expect(JSON.parse(written((l) => l.error({ err }, "kept")))).toMatchObject({ msg: "kept" });
      expect(written((l) => l.error(err))).not.toContain("private");
    }
    const unreadable = null as unknown as string;
    expect(JSON.parse(errorLogging.hooks.streamWrite(unreadable))).toMatchObject({
      msg: "A log line could not be written",
    });
  });

  it("says which column or table isn't there, in the log alone", () => {
    for (const [code, message] of [
      ["42703", 'column "colour" does not exist'],
      ["42P01", 'relation "tasks" does not exist'],
    ]) {
      const cause = Object.assign(new Error(message), { name: "PostgresError", code });
      const err = new DrizzleQueryError("select $1", [SECRET], cause);
      expect(serializeError(err).message).toBe(`Database query failed (${code}): ${message}`);
      expect(logged({ err })).not.toMatch(/private|select/);
      expect(errorMessage(err)).toBe(`Database query failed (${code})`);
    }
  });

  it("reads an error whose message is empty, or no text at all", () => {
    expect(errorText(new TypeError())).toBe("TypeError");
    const odd = Object.assign(new TypeError(), { message: { a: 1 } }) as unknown as Error;
    expect(errorMessage(odd, "Session failed")).toBe("Session failed");
    for (const text of [errorMessage(odd), errorText(odd), describeError(odd)])
      expect(text).toBe("TypeError: [object Object]");
  });

  it("describes what a run failed with, and retries it as before", () => {
    expect(describeError(failed())).toBe("Database query failed (22P02)");
    expect(describeError(failed().cause)).toBe("Database query failed (22P02)");
    for (const err of [{ error: failed() }, { message: failed().message }, failed().message])
      expect(describeError(err)).toBe("Database query failed");
    for (const err of [new TypeError("bad"), "plain", { code: 7 }, { body: { message: "x" } }])
      expect(describeError(err)).toBe(describeAny(err));
    const full = new DrizzleQueryError(
      'insert into "agent_pods" ("id", "pool", "state", "error_message") values ($1, $2, $3, $4)',
      ["a", "repo", "provisioning", null],
      Object.assign(new Error("could not extend file"), { name: "PostgresError", code: "53100" }),
    );
    expect(classifyError(describeError(full)).retryable).toBe(true);
    expect(classifyError(describeAny(full)).retryable).toBe(true);
  });

  it("leaves every other error as it is", () => {
    const err = Object.assign(new Error("offline", { cause: new Error("ECONNREFUSED") }), {
      code: "X",
    });
    expect(serializeError(err)).toEqual(pino.stdSerializers.err(err));
  });

  it("keeps it out of what a person is shown", () => {
    expect(errorMessage(failed(), "x")).toBe("Database query failed (22P02)");
    expect(errorMessage(new Error("offline"), "x")).toBe("offline");
    expect(errorMessage("odd", "Session failed")).toBe("Session failed");
    expect(errorMessage("odd")).toBe("odd");
    expect(errorMessage(new Error(`Could not sync: ${failed().message}`))).toBe(
      "Could not sync: Database query failed",
    );
    expect(errorText(failed())).toBe("Error: Database query failed (22P02)");
    // What an agent or a CLI said about its own query-like trouble stays.
    for (const text of ["exit code 1: Failed query: no such host", "fatal: bad object HEAD"]) {
      expect(errorMessage(new Error(text))).toBe(text);
      expect(errorText(new Error(text))).toBe(String(new Error(text)));
    }
  });
});
