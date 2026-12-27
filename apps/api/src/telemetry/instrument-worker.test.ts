import { trace } from "@opentelemetry/api";
import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { instrumentWorkerProcessor } from "./instrument-worker.js";
import { enableSpans } from "./spans.js";

afterEach(() => vi.restoreAllMocks());

it.each(["what someone typed", "Secret not found: hunter2"])(
  "records a failed job's error by its class, never its message (%s)",
  async (typed) => {
    enableSpans();
    const span = trace.getTracer("test").startSpan("job");
    const recordException = vi.spyOn(span, "recordException");
    const setStatus = vi.spyOn(span, "setStatus");
    vi.spyOn(trace, "getTracer").mockReturnValue({ startSpan: () => span } as never);
    const failed = new DrizzleQueryError("insert into t values ($1)", [typed]);
    const job = { id: "1", name: "j", data: {}, attemptsMade: 0 };
    await expect(
      instrumentWorkerProcessor("w", async () => {
        throw failed;
      })(job),
    ).rejects.toBe(failed);
    expect(recordException).toHaveBeenCalledWith({ name: "Error", message: "Error" });
    expect(setStatus).toHaveBeenCalledWith({ code: 2, message: "Error" });
  },
);
