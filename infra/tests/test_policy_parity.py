"""The server-side policy must decide exactly where the browser engine decides.

tests/fixtures/policy_parity.json is produced by services/connection/tests/parity_export.mjs,
which replays the same 660 seeded update streams that tests/robustness.mjs runs. If the port
drifts, an alert tick moves and this test fails.

Regenerate the fixture with:
    node services/connection/tests/parity_export.mjs infra/tests/fixtures/policy_parity.json
"""
import json
import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services" / "connection"))

from policy import Feed, Rng, POLICY, change_time, decide, estimate, p_miss  # noqa: E402

FIXTURE = pathlib.Path(__file__).resolve().parent / "fixtures" / "policy_parity.json"
TICKS = 150

FAMILIES = {
    "clean": "comfortable",
    "no updates at all": "none",
    "gaps and stale timestamps": "patchy",
    "out of order and nonsense": "garbage",
    "future timestamps": "future",
    "jump then recover": "recover",
    "flapping around the threshold": "flap",
    "unknown platform": "comfortable",
    "cancelled first leg": "comfortable",
    "zero slack connection": "comfortable",
    "journey already in the past": "comfortable",
}


def run_family(family, seed, journey, trace=False):
    """A line-by-line port of run() in services/connection/tests/parity_export.mjs."""
    kind = FAMILIES[family]
    cancelled = family == "cancelled first leg"
    pf1 = None if family == "unknown platform" else 3
    pf2 = None if family == "unknown platform" else 1
    change = change_time("KOTA", pf1, pf2)
    leg2_dep = journey["leg1Arr"] + change if family == "zero slack connection" else journey["leg2Dep"]
    deadline = leg2_dep - change
    start_now = leg2_dep + 30 if family == "journey already in the past" else journey["leg1Arr"] - 55

    feed_kind = "comfortable" if kind == "none" else ("garbage" if kind in ("future", "recover", "flap") else kind)
    feed = Feed(feed_kind, Rng(seed))

    now, streak, last_alert_at = start_now, 0, None
    alerts, rows = [], []
    worst_p, blind_ticks = 0.0, 0

    for i in range(TICKS):
        if kind == "none":
            feed.tick += 1
        else:
            feed.step()
            if kind == "recover" and feed.tick > 40 and feed.delay > 20:
                feed.delay -= 1.5
            if kind == "flap" and feed.lastUpdate:
                feed.lastUpdate["delay"] = 18 + (6 if feed.tick % 2 else -6)
        now += 1
        state = {"tick": feed.tick, "lastUpdate": feed.lastUpdate, "trend": feed.trend, "updates": feed.updates}
        est = estimate(state, journey)
        p = p_miss(est["eta"], est["sigma"], deadline)
        if est.get("blind"):
            blind_ticks += 1
        worst_p = max(worst_p, p)
        streak = streak + 1 if p >= POLICY["riskThreshold"] else 0
        d = decide(p=p, eta=est["eta"], sigma=est["sigma"], deadline=deadline, now=now,
                   confidence=est["confidence"], streak=streak, last_alert_at=last_alert_at,
                   cancelled=cancelled)
        if d["alert"]:
            alerts.append(now)
            last_alert_at = now
        if trace:
            rows.append({"i": i, "eta": est["eta"], "sigma": est["sigma"], "confidence": est["confidence"],
                         "p": p, "alert": d["alert"], "level": d["level"],
                         "minutesToDeadline": d["minutesToDeadline"]})
    return {"alerts": alerts, "worstP": worst_p, "blindTicks": blind_ticks, "rows": rows}


@unittest.skipUnless(FIXTURE.exists(), "run parity_export.mjs first")
class ParityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fx = json.loads(FIXTURE.read_text())

    def test_policy_constants_match(self):
        for key, value in self.fx["policy"].items():
            self.assertEqual(POLICY[key], value, key)

    def test_every_alert_tick_matches_the_browser(self):
        journey = self.fx["journey"]
        mismatches = []
        for run in self.fx["runs"]:
            got = run_family(run["family"], run["seed"], journey)
            if got["alerts"] != run["alerts"]:
                mismatches.append(f"{run['family']} seed {run['seed']}: js {run['alerts']} py {got['alerts']}")
            if abs(got["worstP"] - run["worstP"]) > 1e-9:
                mismatches.append(f"{run['family']} seed {run['seed']}: peak risk js {run['worstP']} py {got['worstP']}")
            if got["blindTicks"] != run["blindTicks"]:
                mismatches.append(f"{run['family']} seed {run['seed']}: blind js {run['blindTicks']} py {got['blindTicks']}")
        self.assertEqual(mismatches, [], f"{len(mismatches)} of {len(self.fx['runs'])} runs diverged")
        self.assertEqual(len(self.fx["runs"]), 660)

    def test_per_tick_values_match_on_full_traces(self):
        journey = self.fx["journey"]
        for family, rows in self.fx["traces"].items():
            seed = 1000 + (0 if family == "gaps and stale timestamps" else 3) * 7 + len(family)
            got = run_family(family, seed, journey, trace=True)["rows"]
            self.assertEqual(len(got), len(rows))
            for js, py in zip(rows, got):
                self.assertEqual(js["alert"], py["alert"], f"{family} tick {js['i']}")
                self.assertEqual(js["level"], py["level"], f"{family} tick {js['i']}")
                for field in ("eta", "sigma", "confidence", "p", "minutesToDeadline"):
                    self.assertAlmostEqual(js[field], py[field], places=9, msg=f"{family} tick {js['i']} {field}")


if __name__ == "__main__":
    unittest.main()
