#!/usr/bin/env bash
# One command, no Docker, no AWS account: bring the stack up in process and assert it behaves.
# Exits non-zero if a gate is violated, so it can be a CI step.
set -euo pipefail
cd "$(dirname "$0")/.."
PY=${PY:-python3}
echo "== policy parity against the browser engine =="
$PY -m unittest tests.test_policy_parity 2>&1 | tail -3
echo
echo "== watcher and API =="
$PY -m unittest discover -s tests -p "test_[wa]*.py" 2>&1 | tail -3
echo
echo "== end to end: EventBridge ticks, DynamoDB, SNS delivery =="
$PY local/demo.py 2>/dev/null | tail -5
