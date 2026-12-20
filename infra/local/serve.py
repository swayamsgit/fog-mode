"""The watch API on your machine: a real HTTP server in front of the real Lambda handler.

    python infra/local/serve.py --port 8080
    curl -s localhost:8080/journeys -d '{"leg1Arr":"01:05","leg2Dep":"01:35","station":"KOTA","fromPf":3,"toPf":1}'
    curl -s localhost:8080/journeys/<id>

Needs a DynamoDB-compatible endpoint (see create_tables.py) and nothing else.
"""
from __future__ import annotations

import argparse
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from invoke import invoke_api


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _send(self, status: int, payload: str) -> None:
        body = payload.encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("access-control-allow-origin", "*")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _dispatch(self, method: str) -> None:
        url = urlparse(self.path)
        path = url.path
        length = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}") if length else None
        journey_id = path.split("/journeys/")[1].split("/")[0] if path.startswith("/journeys/") else None
        try:
            result = invoke_api(method, path, {k: v[0] for k, v in parse_qs(url.query).items()},
                                body, journey_id)
        except Exception as exc:  # surface it like a 500 rather than dropping the connection
            self._send(500, json.dumps({"error": str(exc)}))
            return
        if isinstance(result, dict) and "statusCode" in result:
            self._send(result["statusCode"], result.get("body") or "{}")
        else:
            self._send(200, json.dumps(result))

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def do_OPTIONS(self):
        self._send(204, "")

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8080)
    args = ap.parse_args()
    print(f"watch API on http://localhost:{args.port}")
    ThreadingHTTPServer(("0.0.0.0", args.port), Handler).serve_forever()
