import pino from "pino";
import { errorLogging } from "./utils/log-errors.js";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  ...errorLogging,
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty", options: { colorize: true } }
      : undefined,
});
