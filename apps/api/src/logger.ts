import pino from "pino";
import { serializeError } from "./utils/log-errors.js";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  serializers: { err: serializeError },
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty", options: { colorize: true } }
      : undefined,
});
