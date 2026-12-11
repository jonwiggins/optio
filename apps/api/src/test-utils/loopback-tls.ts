/**
 * A TLS server on 127.0.0.1 for tests that measure a handshake. Its
 * certificate is the fake SAML IdP's self-signed one (`saml/idp-*.pem`,
 * CN `idp.example.test`): test key material that already exists, so a
 * client trusts `LOOPBACK_TLS_CERT_PATH` and relaxes only the name check
 * (`trustLoopbackTls`).
 */
import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

export const LOOPBACK_TLS_CERT_PATH = fileURLToPath(
  new URL("./saml/idp-cert.pem", import.meta.url),
);
const KEY_PATH = fileURLToPath(new URL("./saml/idp-key.pem", import.meta.url));

/** Client options that verify the loopback certificate but not its name. */
export function trustLoopbackTls(): Pick<tls.ConnectionOptions, "ca" | "checkServerIdentity"> {
  return { ca: readFileSync(LOOPBACK_TLS_CERT_PATH), checkServerIdentity: () => undefined };
}

export interface LoopbackServer {
  port: number;
  /**
   * What a server log would show for the connections so far: `end` for one
   * the client closed in order, otherwise the error (a reset, a failed
   * handshake).
   */
  log: string[];
  close(): Promise<void>;
}

function listening(server: net.Server, log: string[] = []): Promise<LoopbackServer> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("error", (err) => log.push(`tcp error: ${err.message}`));
    s.on("close", () => sockets.delete(s));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        log,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

function serverOptions(options: tls.TlsOptions): tls.TlsOptions {
  return {
    key: readFileSync(KEY_PATH),
    cert: readFileSync(LOOPBACK_TLS_CERT_PATH),
    ...options,
  };
}

/** TLS from the first byte, with Node's defaults plus `options`. */
export function startLoopbackTls(options: tls.TlsOptions = {}): Promise<LoopbackServer> {
  const log: string[] = [];
  const server = tls.createServer(serverOptions(options), (socket) => {
    socket.on("error", (err) => log.push(`tls error: ${err.message}`));
    socket.on("end", () => log.push("end"));
    socket.resume();
  });
  server.on("tlsClientError", (err) => log.push(`handshake failed: ${err.message}`));
  return listening(server, log);
}

/**
 * A server that answers the Postgres SSLRequest with `answer` and, for "S",
 * upgrades the connection to TLS the way PostgreSQL does.
 */
export function startLoopbackPostgres(
  answer: "S" | "N" | "E",
  options: tls.TlsOptions = {},
): Promise<LoopbackServer> {
  const log: string[] = [];
  const context = tls.createSecureContext(serverOptions(options));
  const server = net.createServer((socket) => {
    socket.once("data", (request: Buffer) => {
      if (request.length !== 8 || request.readUInt32BE(4) !== 80877103) {
        socket.destroy();
        return;
      }
      socket.write(answer);
      if (answer !== "S") {
        socket.on("end", () => log.push("end"));
        socket.resume();
        return;
      }
      const secure = new tls.TLSSocket(socket, { isServer: true, secureContext: context });
      secure.on("error", (err) => log.push(`tls error: ${err.message}`));
      secure.on("end", () => log.push("end"));
      secure.resume();
    });
  });
  return listening(server, log);
}

/** A server that accepts connections and never says anything. */
export function startLoopbackSilent(): Promise<LoopbackServer> {
  return listening(net.createServer(() => {}));
}
