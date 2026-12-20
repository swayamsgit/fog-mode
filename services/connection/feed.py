"""The running-status feed adapter.

There is no free live Indian Railways running-status API, so this is a seam, not a claim: the
watcher asks FEED_URL for the latest reading for a service and gets either a reading or nothing.
Locally FEED_URL points at infra/local/feed.py, which replays a scripted patchy stream. Point it
at a real provider and nothing else in the stack changes.

A reading is {"at": <epoch minutes>, "delay": <minutes>, "platform": <int|null>}.
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request

FEED_URL = os.getenv("FEED_URL", "")
FEED_TIMEOUT = float(os.getenv("FEED_TIMEOUT_SECONDS", "4"))


def fetch(service_id: str, now_min: int) -> dict | None:
    """Return a raw reading, or None when the feed has nothing usable for this service."""
    if not FEED_URL:
        return None
    url = f"{FEED_URL}?{urllib.parse.urlencode({'service': service_id, 'at': now_min})}"
    req = urllib.request.Request(url, headers={"User-Agent": "fog-mode-watcher/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=FEED_TIMEOUT) as resp:
            payload = json.loads(resp.read().decode() or "{}")
    except (urllib.error.URLError, TimeoutError, ValueError):
        return None
    if not payload or payload.get("delay") is None:
        return None
    return {"at": payload.get("at", now_min), "delay": payload.get("delay"),
            "platform": payload.get("platform")}
