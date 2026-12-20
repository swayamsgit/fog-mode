#!/usr/bin/env bash
# Hit the Lambda the way API Gateway would, through the Runtime Interface Emulator.
set -euo pipefail
PORT="${PORT:-9000}"
curl -s "localhost:${PORT}/2015-03-31/functions/function/invocations" -d '{
  "rawPath": "/risk",
  "rawQueryString": "from=28.6139,77.2090&to=30.9010,75.8573",
  "queryStringParameters": {"from": "28.6139,77.2090", "to": "30.9010,75.8573"},
  "requestContext": {"http": {"method": "GET", "path": "/risk"}},
  "headers": {"content-type": "application/json"}
}' | head -c 800
echo
