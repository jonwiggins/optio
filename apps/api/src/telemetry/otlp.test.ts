/**
 * The OTLP path of telemetry.ts against a stand-in collector: the real SDK,
 * the real exporters, real HTTP. What an operator with OPTIO_OTEL_ENABLED
 * relies on, each of which an OpenTelemetry upgrade has broken or could:
 * the metric interval, log export, traces with the service's resource,
 * context propagation and the auto-instrumentations.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { context, logs, metrics, propagation, trace } from "@opentelemetry/api";
import { initTelemetry, shutdownTelemetry } from "../telemetry.js";
import { startOtlpCollector } from "../test-utils/otlp-collector.js";
import { emitStateTransitionLog } from "./logs.js";
import { recordTaskComplete } from "./metrics.js";

const INTERVAL_MS = 250;
let collector: Awaited<ReturnType<typeof startOtlpCollector>>;

beforeAll(async () => {
  collector = await startOtlpCollector();
  vi.stubEnv("OPTIO_OTEL_ENABLED", "true");
  vi.stubEnv("OPTIO_OTEL_LOGS_ENABLED", "true");
  vi.stubEnv("OPTIO_OTEL_METRICS_INTERVAL_MS", String(INTERVAL_MS));
  // No Prometheus port: the OTLP reader is the only one.
  vi.stubEnv("OPTIO_METRICS_PORT", "");
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", collector.url);
  vi.stubEnv("OTEL_SERVICE_NAME", "optio-api-under-test");
  vi.stubEnv("npm_package_version", "9.8.7-test");
  // The SDK's own batching variables, still read for the trace exporter.
  vi.stubEnv("OTEL_BSP_SCHEDULE_DELAY", "200");
  // Nothing of the SDK's own metric configuration: the interval is Optio's.
  vi.stubEnv("OTEL_METRIC_EXPORT_INTERVAL", "");
  vi.stubEnv("OTEL_METRICS_EXPORTER", "");
  await initTelemetry();
});

afterAll(async () => {
  await shutdownTelemetry();
  trace.disable();
  metrics.disable();
  logs.disable();
  context.disable();
  propagation.disable();
  vi.unstubAllEnvs();
  await collector.close();
});

it("exports metrics through Optio's reader at OPTIO_OTEL_METRICS_INTERVAL_MS", async () => {
  recordTaskComplete({ state: "completed" });
  // Several exports while the SDK is running (a shutdown flush would be one,
  // and the SDK's own default interval is a minute).
  await vi.waitFor(() => expect(collector.to("/v1/metrics").length).toBeGreaterThanOrEqual(3), {
    timeout: 5_000,
    interval: 50,
  });
  expect(collector.sent("/v1/metrics", "optio_tasks_total", "optio-api-under-test")).toBe(true);
});

it("exports Optio's log records through the logs API the SDK registered", async () => {
  emitStateTransitionLog("task-otlp-1", "queued", "running", "test");
  await vi.waitFor(
    () =>
      expect(
        collector.sent("/v1/logs", "task.state_transition", "task-otlp-1", "optio-api-under-test"),
      ).toBe(true),
    { timeout: 10_000, interval: 100 },
  );
});

it("exports spans with the service's resource, in the caller's context", async () => {
  const tracer = trace.getTracer("optio-api");
  let traceId = "";
  const carrier: Record<string, string> = {};
  await tracer.startActiveSpan("optio.test.outer", async (outer) => {
    traceId = outer.spanContext().traceId;
    // The context survives an await (the SDK's context manager is in place)…
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(trace.getActiveSpan()).toBe(outer);
    // …a child started later joins the same trace…
    tracer.startActiveSpan("optio.test.inner", (inner) => {
      expect(inner.spanContext().traceId).toBe(traceId);
      inner.end();
    });
    // …and it is what goes out on the wire (W3C trace context).
    propagation.inject(context.active(), carrier);
    outer.end();
  });
  expect(carrier.traceparent).toBe(`00-${traceId}-${carrier.traceparent.split("-")[2]}-01`);

  await vi.waitFor(
    () =>
      expect(
        collector.sent(
          "/v1/traces",
          "optio.test.outer",
          "optio.test.inner",
          "service.name",
          "optio-api-under-test",
          "service.version",
          "9.8.7-test",
          "service.namespace",
          "deployment.environment",
        ),
      ).toBe(true),
    // Inside the batch processor's default 5 s: OTEL_BSP_SCHEDULE_DELAY is honoured.
    { timeout: 4_000, interval: 50 },
  );
});

it("loads the auto-instrumentations: an outgoing fetch is traced and carries traceparent", async () => {
  const seen: (string | undefined)[] = [];
  const http = await import("node:http");
  const target = http.createServer((req, res) => {
    seen.push(req.headers.traceparent as string | undefined);
    res.end("ok");
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const { port } = target.address() as import("node:net").AddressInfo;
  try {
    await trace.getTracer("optio-api").startActiveSpan("optio.test.fetch", async (span) => {
      await fetch(`http://127.0.0.1:${port}/instrumented`);
      span.end();
    });
  } finally {
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
  expect(seen[0]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  await vi.waitFor(
    () => expect(collector.sent("/v1/traces", "@opentelemetry/instrumentation-undici")).toBe(true),
    { timeout: 3_000, interval: 50 },
  );
});
