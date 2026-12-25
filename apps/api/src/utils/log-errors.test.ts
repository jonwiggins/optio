import pino from "pino";
import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { logger } from "../logger.js";
import { errorMessage, serializeError } from "./log-errors.js";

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

/** What the API's logger writes for these bindings. */
function logged(bindings: object): string {
  const lines: string[] = [];
  const serializers = (logger as unknown as Record<symbol, Record<string, (e: Error) => unknown>>)[
    pino.symbols.serializersSym
  ];
  pino({ serializers }, { write: (l: string) => void lines.push(l) }).warn(bindings, "it failed");
  return lines.join("");
}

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
  });
});
