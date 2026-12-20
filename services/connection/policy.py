"""The connection alert policy, ported from web/engine.js.

This file must not diverge from the browser engine: the page and the always-on watcher have to
agree on when a traveller gets interrupted. The port is checked against the JS by
tests/test_policy_parity.py, which replays the same 660 seeded update streams through both
implementations and compares every alert tick.

Nothing here talks to a railway API. The feed adapter lives in feed.py.
"""
from __future__ import annotations

import math

# ---------------------------------------------------------------- sample timetable
STATIONS = {
    "BCT": {"name": "Mumbai Central", "change": 9, "platforms": 5},
    "BRC": {"name": "Vadodara", "change": 7, "platforms": 7},
    "RTM": {"name": "Ratlam", "change": 6, "platforms": 5},
    "KOTA": {"name": "Kota", "change": 8, "platforms": 6},
    "MTJ": {"name": "Mathura", "change": 6, "platforms": 5},
    "NDLS": {"name": "New Delhi", "change": 11, "platforms": 16},
}

SERVICES = [
    {"id": "RAJ", "name": "Rajdhani Express", "from": "BCT", "to": "NDLS", "dep": "17:00",
     "stops": {"BRC": "19:35", "RTM": "22:40", "KOTA": "01:05", "MTJ": "04:20", "NDLS": "06:10"}},
    {"id": "GTM", "name": "Golden Temple Mail", "from": "KOTA", "to": "NDLS", "dep": "01:35",
     "stops": {"MTJ": "04:05", "NDLS": "07:05"}},
    {"id": "PAS", "name": "Paschim Express", "from": "KOTA", "to": "NDLS", "dep": "03:10",
     "stops": {"MTJ": "05:40", "NDLS": "08:35"}},
    {"id": "SWR", "name": "Swaraj Express", "from": "KOTA", "to": "NDLS", "dep": "04:25",
     "stops": {"MTJ": "06:50", "NDLS": "09:40"}},
    {"id": "MLW", "name": "Malwa Express", "from": "KOTA", "to": "NDLS", "dep": "06:15",
     "stops": {"MTJ": "08:45", "NDLS": "11:50"}},
]

POLICY = {
    "riskThreshold": 0.55,
    "minActionMinutes": 12,
    "minConfidence": 0.45,
    "sustainedTicks": 2,
    "dedupeMinutes": 20,
}


def clamp(v: float, lo: float, hi: float) -> float:
    return min(hi, max(lo, v))


def finite(x, default: float = 0.0) -> float:
    """JS Number.isFinite(x) ? x : default, including None and NaN."""
    if isinstance(x, bool) or not isinstance(x, (int, float)):
        return default
    return float(x) if math.isfinite(x) else default


def js_round(x: float) -> int:
    """Math.round: half up, toward +infinity, unlike Python's banker's rounding."""
    return int(math.floor(x + 0.5))


def mins(hhmm: str) -> int:
    h, m = (int(p) for p in hhmm.split(":"))
    return h * 60 + m


def hhmm(t: float) -> str:
    m = ((js_round(t) % 1440) + 1440) % 1440
    return f"{m // 60:02d}:{m % 60:02d}"


# ---------------------------------------------------------------- platform change time
def change_time(station: str, from_pf, to_pf) -> int:
    st = STATIONS.get(station)
    if not st:
        return 12
    if not _is_num(from_pf) or not _is_num(to_pf) or float(from_pf) < 1 or float(to_pf) < 1:
        return js_round(st["change"] * 1.6)
    gap = abs(float(from_pf) - float(to_pf))
    if gap == 0:
        return js_round(st["change"] * 0.25)
    crossing = 1 if (float(from_pf) <= 3 and float(to_pf) >= 4) else 0
    per_platform = st["change"] * 0.18
    return js_round(st["change"] + per_platform * (gap - 1) + crossing * st["change"] * 0.35)


def _is_num(x) -> bool:
    return not isinstance(x, bool) and isinstance(x, (int, float)) and math.isfinite(x)


# ---------------------------------------------------------------- feed
def sanitise_update(u: dict | None, tick: float) -> dict | None:
    """An update is usable only with a finite delay and a timestamp that is not in the future."""
    if not u or not _is_num(u.get("delay")) or not _is_num(u.get("at")):
        return None
    if u["delay"] < 0 or u["delay"] > 720:
        return None
    if u["at"] > tick:
        return {"delay": u["delay"], "at": tick, "skew": u["at"] - tick}
    return {"delay": u["delay"], "at": u["at"], "skew": 0}


class Rng:
    """The harness's seeded generator, so the streams reproduce bit for bit."""

    def __init__(self, seed: int):
        self.seed = seed

    def __call__(self) -> float:
        # The reference generator multiplies in float64 and then applies JS `&`, which truncates
        # through int32. The product passes 2^53, so low bits are lost there; Python integers
        # would keep them and the streams would part company. Reproduce the double arithmetic.
        v = float(self.seed) * 1103515245.0 + 12345.0
        self.seed = int(v) % (1 << 32) & 0x7FFFFFFF
        return self.seed / 0x7FFFFFFF


FEED_CONFIG = {
    "comfortable": {"start": 1, "drift": 0, "noise": 0.15, "jump": 0.0, "every": (3, 6), "gapAt": None},
    "tight": {"start": 18, "drift": 0.05, "noise": 1.0, "jump": 0.02, "every": (3, 6), "gapAt": None},
    "patchy": {"start": 12, "drift": 0.06, "noise": 1.4, "jump": 0.02, "every": (4, 8), "gapAt": (30, 60)},
    "garbage": {"start": 14, "drift": 0.04, "noise": 1.0, "jump": 0.03, "every": (5, 12), "gapAt": (20, 34), "garbage": True},
}


class Feed:
    """A delay process with a patchy update stream, mirroring makeFeed() in engine.js."""

    def __init__(self, scenario: str, rnd: Rng | None = None):
        self.rnd = rnd or Rng(1)
        self.cfg = FEED_CONFIG.get(scenario, {})
        self.tick = 0
        # cfg.start is declared in the reference implementation but never applied there:
        # every scenario starts at delay 0. Kept identical so the streams stay comparable.
        self.delay = 0.0
        self.trend = 0.0
        self.lastUpdate = None
        self.updates: list[dict] = []
        self.gapUntil = 0
        self._next = 0

    def cut(self, minutes: int = 15) -> None:
        self.gapUntil = self.tick + minutes

    def step(self) -> "Feed":
        cfg = self.cfg
        self.tick += 1
        self.delay += (cfg.get("drift", 0.0)
                       + max(0.0, (self.rnd() - 0.55) * cfg.get("noise", 0.0))
                       + (1 + self.rnd() * 2 if self.rnd() < cfg.get("jump", 0.0) else 0))
        forced = self.gapUntil and self.tick <= self.gapUntil
        gap = cfg.get("gapAt")
        in_gap = forced or (gap and gap[0] <= self.tick <= gap[1])
        if not in_gap and self.tick >= self._next:
            raw = {"at": self.tick, "delay": js_round(self.delay * 10) / 10}
            if cfg.get("garbage"):
                roll = self.rnd()
                if roll < 0.25:
                    raw["at"] = self.tick - 6 - self.rnd() * 10
                elif roll < 0.4:
                    raw["at"] = self.tick + 5 + self.rnd() * 20
                elif roll < 0.5:
                    raw["delay"] = float("nan")
                elif roll < 0.58:
                    raw["delay"] = -12
            clean = sanitise_update(raw, self.tick)
            if not clean:
                self._next = self.tick + cfg["every"][0] + self.rnd() * (cfg["every"][1] - cfg["every"][0])
                return self
            if self.lastUpdate and clean["at"] < self.lastUpdate["at"]:
                self._next = self.tick + cfg["every"][0] + self.rnd() * (cfg["every"][1] - cfg["every"][0])
                return self
            self.lastUpdate = {"at": clean["at"], "delay": clean["delay"]}
            self.updates.append(dict(self.lastUpdate))
            recent = self.updates[-4:]
            self.trend = (clamp((recent[-1]["delay"] - recent[0]["delay"]) / (len(recent) - 1), 0, 0.35)
                          if len(recent) > 1 else 0)
            self._next = self.tick + cfg["every"][0] + self.rnd() * (cfg["every"][1] - cfg["every"][0])
        return self

    def snapshot(self) -> dict:
        """The only state estimate() needs, so it can live in a DynamoDB item."""
        return {
            "tick": self.tick,
            "lastUpdate": self.lastUpdate,
            "trend": self.trend,
            "updates": self.updates[-6:],
        }


# ---------------------------------------------------------------- the estimate
def estimate(feed: dict | None, journey: dict) -> dict:
    sched = finite(journey.get("leg1Arr"), 0)
    last = (feed or {}).get("lastUpdate")
    if not feed or not last:
        return {"eta": sched + 8, "sigma": 28, "staleMin": 999, "confidence": 0.05,
                "updates": 0, "blind": True}
    tick = finite(feed.get("tick"), 0)
    stale = max(0.0, tick - finite(last.get("at"), 0))
    minutes_left = max(0.0, sched - tick)
    delay = finite(last.get("delay"), 0)
    projected = clamp(delay + finite(feed.get("trend"), 0) * minutes_left, 0, delay + 12)
    updates = feed.get("updates") or []
    dispersion = (max(abs(u["delay"] - delay) for u in updates[-5:]) if len(updates) > 1 else 2)
    sigma = clamp(finite(2.5 + stale * 0.85 + dispersion * 0.45, 12), 2.5, 30)
    confidence = clamp(finite(1 / (1 + stale / 12), 0.05), 0.05, 1)
    return {
        "eta": sched + finite(projected, 8),
        "sigma": sigma,
        "staleMin": stale,
        "confidence": confidence,
        "updates": len(updates),
        "projectedDelay": projected,
    }


def p_miss(eta, sigma, deadline) -> float:
    """P(arrival is later than the deadline), normal CDF, same polynomial as the page."""
    if not _is_num(eta) or not _is_num(deadline):
        return 0.5
    s = sigma if _is_num(sigma) and sigma > 0.1 else 0.1
    z = (deadline - eta) / s
    t = 1 / (1 + 0.2316419 * abs(z))
    d = 0.3989423 * math.exp((-z * z) / 2)
    p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))))
    cdf = 1 - p if z > 0 else p
    return clamp(1 - cdf, 0, 1)


def _pct(x: float) -> str:
    v = x * 100
    return str(int(math.floor(v + 0.5)) if v >= 0 else -int(math.floor(-v + 0.5)))


# ---------------------------------------------------------------- the alert policy
def decide(p: float, eta: float, sigma: float, deadline: float, now: float, confidence: float,
           streak: int, last_alert_at, cancelled: bool = False) -> dict:
    minutes_to_deadline = finite(deadline, 0) - finite(now, 0)
    reasons = []
    if cancelled:
        reasons.insert(0, "the first leg is cancelled, so there is no connection to save")
    if confidence < POLICY["minConfidence"]:
        reasons.append(f"data too stale to alarm on: confidence {_pct(confidence)}%")
    if last_alert_at is not None and now - last_alert_at < POLICY["dedupeMinutes"]:
        reasons.append(f"already alerted {js_round(now - last_alert_at)} min ago")
    if p < POLICY["riskThreshold"]:
        reasons.append(f"risk {_pct(p)}% under the {js_round(POLICY['riskThreshold'] * 100)}% threshold")
    if minutes_to_deadline < POLICY["minActionMinutes"]:
        reasons.append(f"only {js_round(max(0.0, minutes_to_deadline))} min to act")
    if streak < POLICY["sustainedTicks"]:
        reasons.append("first reading, waiting for the next one")

    dedupe_ok = not (last_alert_at is not None and now - last_alert_at < POLICY["dedupeMinutes"])
    gates = [
        {"k": "service running", "ok": not cancelled, "v": "cancelled" if cancelled else "running"},
        {"k": "risk", "ok": p >= POLICY["riskThreshold"],
         "v": f"{_pct(p)}% / {js_round(POLICY['riskThreshold'] * 100)}%"},
        {"k": "time to act", "ok": minutes_to_deadline >= POLICY["minActionMinutes"],
         "v": f"{js_round(max(0.0, minutes_to_deadline))} / {POLICY['minActionMinutes']} min"},
        {"k": "confidence", "ok": confidence >= POLICY["minConfidence"],
         "v": f"{_pct(confidence)}% / {js_round(POLICY['minConfidence'] * 100)}%"},
        {"k": "sustained", "ok": streak >= POLICY["sustainedTicks"],
         "v": f"{streak} / {POLICY['sustainedTicks']} reads"},
        {"k": "dedupe", "ok": dedupe_ok,
         "v": "no alert yet" if last_alert_at is None else f"{js_round(now - last_alert_at)} min ago"},
    ]
    alert = all(g["ok"] for g in gates)
    level = "clear"
    if p >= 0.75:
        level = "gone"
    elif p >= 0.45:
        level = "risk"
    elif p >= 0.2:
        level = "watch"
    return {
        "alert": alert,
        "gates": gates,
        "level": level,
        "reasons": ["connection is probably gone, you can still act"] if alert else reasons,
        "minutesToDeadline": minutes_to_deadline,
        "eta": eta,
        "sigma": sigma,
        "deadline": deadline,
    }


def next_services(leg2_dep: float, count: int = 3) -> list[dict]:
    later = [s for s in SERVICES if s["from"] == "KOTA" and mins(s["dep"]) > leg2_dep]
    later.sort(key=lambda s: mins(s["dep"]))
    return later[:count]
