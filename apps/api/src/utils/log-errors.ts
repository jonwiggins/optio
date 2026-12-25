/**
 * How errors are logged. A failed query's error carries the row it was
 * writing: Drizzle puts every parameter in its message, and Postgres quotes
 * the offending value in its own (`detail`, `where`). Those rows hold
 * people's conversations and prompts, so of a database error only what
 * identifies the failure is logged.
 */
import { stdSerializers } from "pino";

type Loose = Error & Record<string, unknown>;
type Logged = { type: string; message: string; stack: string; [key: string]: unknown };

/** Drizzle's "Failed query", or the driver's error from Postgres itself. */
const fromDatabase = (e: unknown): boolean =>
  e instanceof Error &&
  (("query" in e && "params" in e) || e.name === "PostgresError" || "severity" in e);

function chain(err: unknown): Loose[] {
  const out: Loose[] = [];
  for (let e = err; e instanceof Error && !out.includes(e as Loose); e = e.cause)
    out.push(e as Loose);
  return out;
}

/** What names a failed query without quoting it. */
function describe(errors: Loose[]): string {
  const code = errors.find((e) => typeof e.code === "string")?.code;
  return `Database query failed${code ? ` (${String(code)})` : ""}`;
}

/** An error's message, fit to show or keep: never a query or its values. */
export function errorMessage(err: unknown, fallback = String(err)): string {
  if (!(err instanceof Error)) return fallback;
  const errors = chain(err);
  const first = errors.findIndex(fromDatabase);
  return first === 0 ? describe(errors) : err.message;
}

/** `String(err)`, likewise. */
export function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${errorMessage(err)}` : String(err);
}

/** The `err` serializer of every logger here. */
export function serializeError(err: Error): Logged {
  if (!(err instanceof Error)) return err;
  const errors = chain(err);
  const first = errors.findIndex(fromDatabase);
  if (first < 0) return stdSerializers.err(err);
  const inner = errors.slice(first);
  const field = (name: string) => inner.find((e) => typeof e[name] === "string")?.[name];
  return {
    type: errors[0].name,
    message: [...errors.slice(0, first).map((e) => e.message), describe(inner)].join(": "),
    code: field("code"),
    table: field("table_name") ?? field("table"),
    constraint: field("constraint_name") ?? field("constraint"),
    // Frames only: a stack starts with the message, however many lines it has.
    stack: errors
      .flatMap((e) => (e.stack ?? "").split("\n").filter((l) => /^\s+at .+:\d+:\d+\)?$/.test(l)))
      .join("\n"),
  };
}
