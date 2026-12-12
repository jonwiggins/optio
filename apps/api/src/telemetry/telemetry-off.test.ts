import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("loads no OpenTelemetry package and starts nothing when telemetry is off (the default)", async () => {
  vi.stubEnv("OPTIO_OTEL_ENABLED", "");
  vi.stubEnv("OPTIO_METRICS_PORT", "");
  const loaded: string[] = [];
  for (const name of [
    "@opentelemetry/api",
    "@opentelemetry/sdk-node",
    "@opentelemetry/auto-instrumentations-node",
    "@opentelemetry/exporter-trace-otlp-proto",
    "@opentelemetry/exporter-metrics-otlp-proto",
    "@opentelemetry/exporter-logs-otlp-proto",
    "@opentelemetry/exporter-prometheus",
    "@opentelemetry/sdk-metrics",
    "@opentelemetry/sdk-logs",
    "@opentelemetry/sdk-trace",
    "@opentelemetry/resources",
    "@opentelemetry/semantic-conventions",
  ]) {
    vi.doMock(name, () => {
      loaded.push(name);
      return {};
    });
  }
  const { initTelemetry, shutdownTelemetry, registerMetricCallbacks } =
    await import("../telemetry.js");
  await initTelemetry();
  await registerMetricCallbacks({ activeTasks: () => 1 });
  await shutdownTelemetry();
  expect(loaded).toEqual([]);
});
