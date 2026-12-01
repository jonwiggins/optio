import http from "node:http";
import type { AddressInfo } from "node:net";

/** One request an exporter made to the stand-in collector. */
interface OtlpPost {
  path: string;
  body: Buffer;
  at: number;
}

/**
 * A stand-in OTLP/HTTP collector: accepts every POST and keeps its body.
 * Protobuf carries strings as plain bytes, so a test can look for a span
 * name, a metric name or a resource attribute's value with `sent()`.
 */
export async function startOtlpCollector() {
  const posts: OtlpPost[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "POST") {
        posts.push({ path: req.url ?? "", body: Buffer.concat(chunks), at: Date.now() });
      }
      res.statusCode = 200;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    /** The requests to one signal's path (`/v1/traces`, `/v1/metrics`, `/v1/logs`). */
    to: (path: string) => posts.filter((p) => p.path === path),
    /** Whether any request to `path` carried every one of `texts`. */
    sent: (path: string, ...texts: string[]) =>
      posts.some((p) => p.path === path && texts.every((t) => p.body.includes(t))),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
