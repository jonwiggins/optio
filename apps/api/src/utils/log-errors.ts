/**
 * What an error may say once it leaves the code that caught it: in a log, a
 * response, a stored row or a trace. A failed query's error carries the row
 * it was writing: Drizzle puts every parameter in its message, and Postgres
 * quotes the offending value in its own (`detail`, `where`). Those rows hold
 * people's conversations and prompts, so of a database error only what
 * identifies the failure is passed on. Every other error is left as it is.
 */
import { stdSerializers, type LogFn, type Logger, type LoggerOptions } from "pino";

type Loose = Error & Record<string, unknown>;
type Logged = { type: string; message: string; stack: string; [key: string]: unknown };

const FAILED = "Database query failed";
/** How Drizzle's message begins; it ends with "\nparams: " and their values. */
const QUERY = "Failed query: ";

/** Drizzle's "Failed query", or the driver's error from Postgres itself. */
const fromDatabase = (e: Loose): boolean =>
  ("query" in e && "params" in e) || e.name === "PostgresError" || "severity" in e;

/** An error and its causes, outermost first. */
function chain(err: unknown): Loose[] {
  const out: Loose[] = [];
  for (let e = err; e instanceof Error && !out.includes(e as Loose); e = e.cause)
    out.push(e as Loose);
  return out;
}

const members = (e: Loose): unknown[] => (Array.isArray(e.errors) ? e.errors : []);

/** What names a failed query without quoting it. */
function describe(errors: Loose[]): string {
  const code = errors.find((e) => typeof e.code === "string")?.code;
  return code ? `${FAILED} (${String(code)})` : FAILED;
}

/** Undefined column and table: Postgres names what our own SQL asked for, never a value. */
const NAMES_ONLY = new Set(["42703", "42P01"]);

/** For the log: `describe`, and which column or table isn't there. */
function diagnose(errors: Loose[]): string {
  const missing = errors.find((e) => e.name === "PostgresError" && NAMES_ONLY.has(String(e.code)));
  return missing ? `${describe(errors)}: ${missing.message}` : describe(errors);
}

/** Text that a failed query's message was copied into, without the query. */
function withoutQuery(text: string): string {
  const at = text.indexOf(QUERY);
  return at >= 0 && text.includes("\nparams: ", at) ? text.slice(0, at) + FAILED : text;
}

/**
 * The message of a caught error, fit to answer, store or log: as it is,
 * except that a failed query is only named. `eslint.config.js` asks for this
 * instead of reading `.message` off whatever was caught.
 */
export function errorMessage(err: unknown, fallback = String(err)): string {
  if (!(err instanceof Error)) return fallback;
  const errors = chain(err);
  return fromDatabase(errors[0]) ? describe(errors) : withoutQuery(err.message);
}

/** `String(err)`, likewise. */
export function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${errorMessage(err)}` : String(err);
}

/** Whether a failed query is anywhere in it: a cause, one of several, or copied text. */
function quotes(err: unknown, seen = new Set<unknown>()): boolean {
  if (!(err instanceof Error) || seen.has(err)) return false;
  seen.add(err);
  const e = err as Loose;
  return (
    fromDatabase(e) ||
    withoutQuery(e.message) !== e.message ||
    [e.cause, ...members(e)].some((inner) => quotes(inner, seen))
  );
}

/** The messages of an error and its causes; what follows a failed query quotes it. */
function said(errors: Loose[]): string {
  const first = errors.findIndex(fromDatabase);
  const outer = first < 0 ? errors : errors.slice(0, first);
  return [
    ...outer.map((e) => withoutQuery(e.message)),
    ...(first < 0 ? [] : [diagnose(errors.slice(first))]),
  ].join(": ");
}

/** The `err` serializer of every logger here. */
export function serializeError(err: Error): Logged {
  if (!(err instanceof Error)) return err;
  if (!quotes(err)) return stdSerializers.err(err);
  const errors = chain(err);
  const field = (name: string) => errors.find((e) => typeof e[name] === "string")?.[name];
  const several = errors.flatMap(members);
  return {
    type: errors[0].name,
    message: said(errors),
    code: field("code"),
    table: field("table_name") ?? field("table"),
    constraint: field("constraint_name") ?? field("constraint"),
    // Frames only: a stack starts with the message, however many lines it has.
    stack: errors
      .flatMap((e) => (e.stack ?? "").split("\n").filter((l) => /^\s+at .+:\d+:\d+\)?$/.test(l)))
      .join("\n"),
    ...(several.length
      ? { aggregateErrors: several.map((e) => (e instanceof Error ? said(chain(e)) : String(e))) }
      : {}),
  };
}

/** What every logger here is made with. */
export const errorLogging = {
  serializers: { err: serializeError },
  hooks: {
    // Without a message pino logs the error's own.
    logMethod(this: Logger, args: Parameters<LogFn>, method: LogFn): void {
      const [first, message] = args as unknown[];
      const err = first instanceof Error ? first : (first as { err?: unknown } | null)?.err;
      if (message === undefined && err instanceof Error)
        method.apply(this, [
          first instanceof Error ? { err } : (first as object),
          errorMessage(err),
        ]);
      else method.apply(this, args);
    },
    // A message copied into any other field, or cut short on the way.
    streamWrite: (line: string) => line.replace(/Failed query: (?:[^"\\]|\\.)*/g, FAILED),
  },
} satisfies Pick<LoggerOptions, "serializers" | "hooks">;
