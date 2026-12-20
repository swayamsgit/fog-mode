"""A scripted running-status feed, so the watcher has something to poll without a railway API.

    python infra/local/feed.py --port 8090
    FEED_URL=http://localhost:8090/status python infra/local/tick.py --now ...

It is deliberately stateless: the delay is a function of the minute you ask about, so every
request gets a consistent answer and a demo replays the same way twice. The ramp builds for an
hour, holds, and repeats; that is enough to watch the gates open and close.
"""
from __future__ import annotations

import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse


def delay_at(minute: int) -> float | None:
    phase = minute % 120
    if 45 <= phase < 62:      # the feed goes quiet for a quarter of an hour
        return None
    if phase < 45:
        return round(2 + phase * 0.9, 1)
    return round(40 + (phase - 62) * 0.2, 1)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        query = parse_qs(urlparse(self.path).query)
        try:
            minute = int(query.get("at", ["0"])[0])
        except ValueError:
            minute = 0
        delay = delay_at(minute)
        if delay is None:
            self.send_response(204)
            self.send_header("content-length", "0")
            self.end_headers()
            return
        body = json.dumps({"at": minute, "delay": delay, "platform": 1}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8090)
    args = ap.parse_args()
    print(f"scripted feed on http://localhost:{args.port}/status")
    ThreadingHTTPServer(("0.0.0.0", args.port), Handler).serve_forever()
