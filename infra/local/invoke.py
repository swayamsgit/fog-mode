"""Build a real API Gateway v2 event and call the Lambda handlers in process.

API Gateway sends query parameters in `queryStringParameters`; the Powertools resolver reads them
from there, not from `rawQueryString`. Both are set here so the event is shaped like the real one
(and so a judge curling the emulator sees the same behaviour as Lambda).

    python infra/local/invoke.py api POST /journeys --body '{"leg1Arr":"01:05","leg2Dep":"01:35"}'
    python infra/local/invoke.py api GET /journeys/abc123
    python infra/local/invoke.py tick
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
CONNECTION = HERE.parents[1] / "services" / "connection"
sys.path.insert(0, str(CONNECTION))
sys.path.insert(0, str(HERE))

from _ctx import LambdaContextStub  # noqa: E402


def load(module: str, filename: str):
    spec = importlib.util.spec_from_file_location(module, CONNECTION / filename)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[module] = mod
    spec.loader.exec_module(mod)
    return mod


def event(path: str, method: str = "GET", query: dict | None = None, body: dict | None = None,
          path_params: dict | None = None) -> dict:
    query = query or {}
    return {
        "version": "2.0",
        "rawPath": path,
        "rawQueryString": "&".join(f"{k}={v}" for k, v in query.items()),
        "queryStringParameters": query or None,
        "headers": {"content-type": "application/json"},
        "requestContext": {"http": {"method": method, "path": path, "sourceIp": "127.0.0.1"},
                           "stage": "$default", "requestId": "local"},
        "pathParameters": path_params or {},
        "body": json.dumps(body) if body is not None else None,
        "isBase64Encoded": False,
    }


def invoke_api(method: str, path: str, query=None, body=None, journey_id=None) -> dict:
    mod = load("fogmode_api", "api.py")
    return mod.handler(event(path, method, query, body, {"journeyId": journey_id} if journey_id else None),
                       LambdaContextStub())


def invoke_tick(now: int | None = None) -> dict:
    if now is not None:
        os.environ["FOGMODE_NOW"] = str(now)
    mod = load("fogmode_watcher", "watcher.py")
    return mod.handler({"source": "aws.events", "detail-type": "Scheduled Event"}, LambdaContextStub())


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("api", help="call the watch API")
    a.add_argument("method")
    a.add_argument("path")
    a.add_argument("--body", default=None)
    a.add_argument("--query", default=None)
    a.add_argument("--journey-id", default=None)
    t = sub.add_parser("tick", help="fire one EventBridge tick")
    t.add_argument("--now", type=int, default=None)
    args = ap.parse_args()

    if args.cmd == "tick":
        print(json.dumps(invoke_tick(args.now), indent=2))
        return 0
    result = invoke_api(args.method.upper(), args.path,
                        json.loads(args.query) if args.query else None,
                        json.loads(args.body) if args.body else None, args.journey_id)
    print(result.get("statusCode"), result.get("body") or json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
