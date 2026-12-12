"""A stand-in for the RootlessKit API socket.

dockerd in rootless mode (daemon.json {"rootless": true}, needed because the
pod's user namespace cannot create cgroups) expects a RootlessKit API socket at
$ROOTLESSKIT_STATE_DIR/api.sock and connects to it at start (its port-driver
client). With no RootlessKit, this stub answers only the API endpoints. Port
publishing (docker run -p) therefore does NOT work (real forwards need
RootlessKit); builds and tests do not need it.
"""
import http.server
import json
import os
import socketserver

STATE_DIR = os.environ.get("ROOTLESSKIT_STATE_DIR", "/tmp/rk")
SOCK = os.path.join(STATE_DIR, "api.sock")

# A complete info response: moby v29 (fillRootlessVersion, daemon/
# info_unix.go) dereferences networkDriver WITHOUT a nil check, so an empty
# answer panics the HTTP handler and clients see EOF instead of Docker. The
# "host" / "implicit" drivers are the variants with no nil fields (no
# slirp4netns / pasta exec, no port forwarding: a documented limitation).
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
