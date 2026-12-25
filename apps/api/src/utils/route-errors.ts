/**
 * What a route answers when it throws. Set before any route is registered: a
 * plugin's routes keep the handler that was there when they were added.
 */
import { STATUS_CODES } from "node:http";
import type { FastifyError, FastifyInstance } from "fastify";
import { errorMessage } from "./log-errors.js";

type Thrown = Error & Partial<Pick<FastifyError, "statusCode">> & { status?: unknown };

/** The status Fastify itself would answer with. */
function statusOf(error: Thrown, set: number): number {
  if (set !== 200) return set;
  const own = [error.statusCode, error.status].find((s) => Number(s) >= 400 && Number(s) <= 599);
  return own === undefined ? 500 : Number(own);
}

/** `String(err)`, without the query of a failed one. */
export function errorText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${errorMessage(err, "")}` : String(err);
}

export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: Thrown, req, reply) => {
    // Thrown by a handler's own `.parse()`; a route's schemas fail before it, with a 400.
    if (error.name === "ZodError") {
      req.log.error({ err: error }, "Hand-thrown Zod validation error");
      if (process.env.NODE_ENV !== "production")
        return reply.status(400).send({ error: "Validation error", details: error.message });
      const { issues } = error as unknown as { issues: Array<{ path: (string | number)[] }> };
      const fields = issues.map((i) => i.path.join(".")).filter(Boolean);
      const details = fields.length
        ? `Invalid fields: ${fields.join(", ")}`
        : "Invalid request body";
      return reply.status(400).send({ error: "Validation error", details });
    }
    if (error.name === "InvalidTransitionError")
      return reply.status(409).send({ error: error.message });

    const status = statusOf(error, reply.statusCode);
    // A refusal says what was wrong with the request: Fastify's own answer
    // (`{ statusCode, code, error, message }`, or what the route documents).
    // A failed query is never one, whatever status was set.
    if (status < 500 && errorMessage(error, "") === error.message) return reply.send(error);

    // Anything else is a fault here, and its message can quote what it was
    // working on. The same shape, without it.
    req.log.error({ req, res: reply, err: error }, "Request failed");
    const text = STATUS_CODES[status] ?? "Internal Server Error";
    return reply.status(status).send({ statusCode: status, error: text, message: text });
  });
}
