/**
 * A Prometheus endpoint for the deployment's monitoring
 * (docs/prometheus.md "Prometheus endpoint and dashboard").
 *
 * With `OPTIO_METRICS_PORT` set, the API serves its metrics as Prometheus
 * text at `/metrics` on a separate listener. The chart exposes it through
 * a cluster Service and restricts access to the configured monitoring audience.
 *
 *   OPTIO_OTEL_ENABLED=true  → a second metric reader next to the OTLP one
 *                              (`prometheusReader`, one hook in telemetry.ts)
 *   otherwise                → a meter provider with this reader alone
 *                              (`startPrometheusOnly`): no OTLP collector, no
 *                              traces, no auto-instrumentation
 *
 * Unset (the default), this listener does not load.
 *
 * The OTel packages are imported here only when the endpoint is on, as
 * telemetry.ts does for OTLP.
 */
import { logger } from "../logger.js";

/**
 * The port `OPTIO_METRICS_PORT` asks for, or null when the endpoint is off
 * (unset, empty, `0`, `off`, `false`) or the value isn't a port (1-65535).
 */
export function metricsPort(
  raw: string | undefined = process.env.OPTIO_METRICS_PORT,
): number | null {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v || v === "0" || v === "off" || v === "false") return null;
  const port = Number(v);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/** Whether the API serves Prometheus metrics (`OPTIO_METRICS_PORT` set to a port). */
export function prometheusEnabled(): boolean {
  return metricsPort() !== null;
}

/**
 * The Prometheus reader on `OPTIO_METRICS_PORT`, listening on every interface
 * as soon as it is made, or null when the endpoint is off. Series carry no `otel_scope_*`
 * labels (one scope, `optio-api`, would be on every one); `target_info`
 * keeps the service name and version. A value that isn't a port is logged
 * and leaves the endpoint off: monitoring never stops the API from starting.
 */
export async function prometheusReader(): Promise<
  import("@opentelemetry/exporter-prometheus").PrometheusExporter | null
> {
  const port = metricsPort();
  if (port === null) {
    const raw = (process.env.OPTIO_METRICS_PORT ?? "").trim();
    if (raw && !["0", "off", "false"].includes(raw.toLowerCase())) {
      logger.error(
        { value: raw },
        "OPTIO_METRICS_PORT is not a port number (1-65535); the metrics endpoint is off",
      );
    }
    return null;
  }
  const { PrometheusExporter } = await import("@opentelemetry/exporter-prometheus");
  const { createServer } = await import("node:http");

  // Optio runs the listener and hands requests to the exporter. The
  // exporter's own listener binds to `localhost` unless told a host, where
  // Prometheus (which scrapes the pod's address through the metrics Service)
  // can't reach it, and it can't be told "every interface" on an IPv6 pod
  // (`::` breaks its request parsing). `listen` with no host is every
  // interface, IPv6 and IPv4 where the machine has both: what it was before.
  class Reader extends PrometheusExporter {
    private readonly listener = createServer((req, res) => {
      let path: string | null = null;
      try {
        path = new URL(req.url ?? "", "http://metrics.invalid").pathname;
      } catch {
        // Falls through to 400.
      }
      if (path === "/metrics") this.getMetricsRequestHandler(req, res);
      else res.writeHead(path === null ? 400 : 404).end();
    }).unref();

    /**
     * Starts listening; `done` hears how that went, once. The `error`
     * handler stays for the listener's lifetime: a server with none throws
     * its next error (a failed accept when the process is out of file
     * descriptors, say) as an uncaught exception, which stops the API.
     * Monitoring never does that: a later error is logged — the first of
     * its kind, then at most once a minute while it repeats — and the
     * listener carries on.
     */
    listen(done: (err?: Error) => void): void {
      let started = false;
      const said = new Map<string, number>();
      this.listener.on("error", (err: NodeJS.ErrnoException) => {
        if (!started) {
          started = true;
          done(err);
          return;
        }
        const code = err.code ?? err.message;
        const now = Date.now();
        if (now - (said.get(code) ?? -Infinity) < 60_000) return;
        said.set(code, now);
        logger.error({ err, port }, "The metrics endpoint's listener reported an error");
      });
      this.listener.listen(port, () => {
        started = true;
        done();
      });
    }

    override async onShutdown(): Promise<void> {
      await super.onShutdown();
      await new Promise<void>((resolve) => {
        this.listener.closeAllConnections();
        this.listener.close(() => resolve());
      });
    }
  }

  const reader = new Reader({ preventServerStart: true, withoutScopeInfo: true });
  reader.listen((err) => {
    if (err) {
      logger.error(
        { err, port },
        "The metrics endpoint could not listen; Prometheus can't scrape this API",
      );
    } else {
      logger.info({ port }, `Prometheus metrics on :${port}/metrics`);
    }
  });
  return reader;
}

/**
 * The endpoint with no OTLP: a meter provider whose only reader is the
 * Prometheus one, made the global provider so every `metrics.getMeter` —
 * metrics.ts — records into it. The existing Fastify metrics plugin still records HTTP metrics;
 * SDK auto-instrumentation remains disabled.
 * Returns its shutdown (stops the listener), or null when the endpoint is off.
 */
export async function startPrometheusOnly(): Promise<(() => Promise<void>) | null> {
  const reader = await prometheusReader();
  if (!reader) return null;
  const { MeterProvider } = await import("@opentelemetry/sdk-metrics");
  const { resourceFromAttributes } = await import("@opentelemetry/resources");
  const { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } =
    await import("@opentelemetry/semantic-conventions");
  const { metrics } = await import("@opentelemetry/api");
  const provider = new MeterProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME ?? "optio-api",
      [ATTR_SERVICE_VERSION]: process.env.npm_package_version ?? "0.1.0",
      "service.namespace": "optio",
    }),
    readers: [reader],
  });
  metrics.setGlobalMeterProvider(provider);

  const { enableMetrics, initMetrics } = await import("./metrics.js");
  enableMetrics();
  initMetrics();

  return async () => {
    try {
      await provider.shutdown();
    } catch {
      // Best-effort, like the OTLP SDK's shutdown.
    }
  };
}
