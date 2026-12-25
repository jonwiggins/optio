import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import tls from "node:tls";
import { afterEach, expect, it, vi } from "vitest";
import { context, logs, metrics, propagation, trace } from "@opentelemetry/api";
import { startOtlpCollector } from "../test-utils/otlp-collector.js";
import { initTelemetry, registerMetricCallbacks, shutdownTelemetry } from "../telemetry.js";
import { recordTaskComplete } from "./metrics.js";
import { prometheusReader } from "./prometheus.js";
import { initTlsObservability, stopTlsObservability } from "../services/tls-observability.js";
import { startLoopbackTls, trustLoopbackTls } from "../test-utils/loopback-tls.js";

afterEach(async () => {
  await shutdownTelemetry();
  metrics.disable();
  trace.disable();
  logs.disable();
  context.disable();
  propagation.disable();
  vi.unstubAllEnvs();
});

async function freePort(): Promise<number> {
  const reservation = net.createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

/** This machine's own addresses, loopback first: what a scrape can arrive on. */
function localAddresses(): string[] {
  const out = ["127.0.0.1"];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      // IPv4 only: the bound-address test below covers IPv6.
      if (!a.internal && a.family === "IPv4") out.push(a.address);
    }
  }
  return out;
}

it("listens on every interface, not only loopback: the metrics Service reaches the pod's address", async () => {
  const port = await freePort();
  vi.stubEnv("OPTIO_OTEL_ENABLED", "false");
  vi.stubEnv("OPTIO_METRICS_PORT", String(port));
  await initTelemetry();
  const addresses = localAddresses();
  for (const address of addresses) {
    // A connection to one of this machine's own non-loopback addresses can take
    // seconds on a Mac (0.4 to 20 s measured), so allow more than waitFor's 1 s.
    await vi.waitFor(
      async () => {
        const response = await fetch(`http://${address}:${port}/metrics`);
        expect(response.status, address).toBe(200);
      },
      { timeout: 45_000 },
    );
  }
}, 120_000);

it("binds the unspecified address, whatever interfaces this machine has", async () => {
  const port = await freePort();
  vi.stubEnv("OPTIO_METRICS_PORT", String(port));
  const reader = await prometheusReader();
  try {
    // The reader's own listener (private): the one thing a loopback-only
    // machine can still check about where it listens.
    const listener = (reader as unknown as { listener: net.Server }).listener;
    await vi.waitFor(() => expect(listener.listening).toBe(true));
    const bound = listener.address() as AddressInfo;
    expect(bound.port).toBe(port);
    expect(["::", "0.0.0.0"]).toContain(bound.address);
  } finally {
    await reader!.shutdown();
  }
});

it("serves the same instruments next to the OTLP reader when both are on", async () => {
  const collector = await startOtlpCollector();
  const port = await freePort();
  vi.stubEnv("OPTIO_OTEL_ENABLED", "true");
  vi.stubEnv("OPTIO_OTEL_METRICS_INTERVAL_MS", "200");
  vi.stubEnv("OPTIO_METRICS_PORT", String(port));
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", collector.url);
  vi.stubEnv("OTEL_SERVICE_NAME", "optio-api-both");
  try {
    await initTelemetry();
    recordTaskComplete({ state: "completed" });
    await vi.waitFor(
      async () => {
        const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
        expect(text).toMatch(/optio_tasks_total\{state="completed"\} 1/);
        expect(text).toMatch(/target_info\{.*service_name="optio-api-both"/);
        expect(text).not.toContain("otel_scope_name");
        expect(collector.sent("/v1/metrics", "optio_tasks_total", "optio-api-both")).toBe(true);
      },
      { timeout: 5_000, interval: 100 },
    );
  } finally {
    await shutdownTelemetry();
    await collector.close();
  }
});

it("serves existing counters and live callbacks without an OTLP collector", async () => {
  const port = await freePort();
  vi.stubEnv("OPTIO_OTEL_ENABLED", "false");
  vi.stubEnv("OPTIO_METRICS_PORT", String(port));
  await initTelemetry();
  await registerMetricCallbacks({
    queueDepth: ({ state }) => (state === "queued" ? 7 : 0),
    activeTasks: () => 2,
    podCount: () => 1,
  });
  recordTaskComplete({ state: "completed" });
  await vi.waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toMatch(/optio_queue_depth\{state="queued"\} 7/);
    expect(text).toMatch(/optio_active_tasks 2/);
    expect(text).toMatch(/optio_tasks_total\{state="completed"\} 1/);
  });
});

it("serves the TLS key-exchange group of the API's own connections, by leg", async () => {
  const port = await freePort();
  vi.stubEnv("OPTIO_OTEL_ENABLED", "false");
  vi.stubEnv("OPTIO_METRICS_PORT", String(port));
  await initTelemetry();
  const classical = await startLoopbackTls({ ecdhCurve: "prime256v1" });
  initTlsObservability({ kubernetes: null, redisPorts: [classical.port] });
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = tls.connect(
        { host: "127.0.0.1", port: classical.port, ...trustLoopbackTls() },
        () => {
          socket.end();
          resolve();
        },
      );
      socket.on("error", reject);
    });
    await vi.waitFor(async () => {
      const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
      expect(text).toMatch(
        /optio_tls_handshakes_total\{leg="redis",protocol="TLSv1\.3",group="prime256v1"\} 1/,
      );
      expect(text).not.toContain("127.0.0.1");
    });
  } finally {
    stopTlsObservability();
    await classical.close();
  }
});
