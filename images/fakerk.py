"""Fake RootlessKit-API-Socket.

dockerd im Rootless-Modus (daemon.json {"rootless": true}, nötig weil im
Pod-Userns keine cgroups anlegbar sind) erwartet eine RootlessKit-API-Socket
unter $ROOTLESSKIT_STATE_DIR/api.sock und verbindet sich beim Start aktiv
(Port-Driver-Client). Ohne RootlessKit beantwortet dieser Fake nur die
API-Endpunkte. Port-Publishing (docker run -p) funktioniert dadurch NICHT
(echte Forwards gäbe es nur mit RootlessKit); Builds/Tests brauchen es
nicht. Siehe Smoke-Tests dind-userns-root-smoke (docker04).
"""
import http.server
import json
import os
import socketserver

STATE_DIR = os.environ.get("ROOTLESSKIT_STATE_DIR", "/tmp/rk")
SOCK = os.path.join(STATE_DIR, "api.sock")

# Vollstaendige Info-Response: moby v29 (fillRootlessVersion, daemon/
# info_unix.go) dereferenziert networkDriver OHNE nil-Check — eine leere
# Antwort panickt den HTTP-Handler und Clients sehen EOF statt Docker.
# Driver "host"/"implicit" sind die nil-freien Varianten (kein slirp4netns/
# pasta-Exec, kein Port-Forwarding — dokumentierte Limitierung).
INFO = {
    "apiVersion": "1.1.0",
    "version": "0.14.0",
    "stateDir": STATE_DIR,
    "childPID": 1,
    "networkDriver": {"driver": "host"},
    "portDriver": {"driver": "implicit", "protos": ["tcp", "udp"]},
}


class Handler(http.server.BaseHTTPRequestHandler):
    def _send(self, code, obj=None):
        data = json.dumps(obj).encode() if obj is not None else b""
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.endswith("/v1/info") or self.path.endswith("/info"):
            self._send(200, INFO)
        elif self.path.endswith("/ports"):
            self._send(200, {"ports": []})
        else:
            self._send(200, INFO)

    def do_POST(self):
        self._send(200, {"id": 1})

    def do_DELETE(self):
        self._send(204)

    def log_message(self, *args):
        pass


def main():
    os.makedirs(STATE_DIR, exist_ok=True)
    try:
        os.unlink(SOCK)
    except FileNotFoundError:
        pass
    socketserver.UnixStreamServer(SOCK, Handler).serve_forever()


if __name__ == "__main__":
    main()
