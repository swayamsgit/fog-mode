import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from fog import band, night_factor, risk_factors, visibility_m  # noqa: E402

# Values produced by web/fog.js for the same inputs. Both implementations must agree.
PARITY = [
    ((0.2, 5, 10, 1.0), 79.4),
    ((1.5, 5, 10, 1.0), 52.0),
    ((3.0, 5, 10, 1.0), 16.5),
    ((6.0, 5, 10, 1.0), 0.7),
    ((0.5, 20, 10, 1.0), 24.8),
    ((0.5, 5, 90, 1.0), 6.3),
    ((0.5, 5, 10, 0.1), 11.9),
]


class ModelTest(unittest.TestCase):
    def test_matches_the_browser_model(self):
        for (spread, wind, cloud, night), expected in PARITY:
            got = risk_factors(10.0, 10.0 - spread, wind, cloud, 0.0, night)["risk"]
            self.assertAlmostEqual(got, expected, delta=0.1, msg=f"spread {spread}")

    def test_spread_closing_raises_risk(self):
        risks = [risk_factors(10.0, 10.0 - s, 5, 5)["risk"] for s in (6, 4, 2, 1, 0)]
        self.assertEqual(risks, sorted(risks))

    def test_strong_wind_breaks_it_up(self):
        calm = risk_factors(10.0, 9.8, 4, 5)["risk"]
        windy = risk_factors(10.0, 9.8, 24, 5)["risk"]
        self.assertLess(windy, calm / 2)

    def test_cloud_caps_the_cooling(self):
        clear = risk_factors(10.0, 9.8, 4, 0)["risk"]
        overcast = risk_factors(10.0, 9.8, 4, 95)["risk"]
        self.assertLess(overcast, clear / 5)

    def test_bands_and_visibility(self):
        self.assertEqual(band(5)[0], "Clear")
        self.assertEqual(band(95)[0], "Severe fog")
        self.assertLess(visibility_m(90), visibility_m(30))
        self.assertGreaterEqual(visibility_m(100), 30)

    def test_night_factor_peaks_before_dawn(self):
        from datetime import datetime, timedelta
        sunset = datetime(2026, 12, 20, 17, 30)
        sunrise = datetime(2026, 12, 21, 7, 15)
        rises, sets = [sunrise], [sunset]
        evening = night_factor(sunset + timedelta(hours=1), rises, sets)
        predawn = night_factor(sunrise - timedelta(hours=1), rises, sets)
        midday = night_factor(sunrise + timedelta(hours=5), rises, sets)
        self.assertLess(evening, predawn)
        self.assertGreater(predawn, 0.9)
        self.assertLess(midday, 0.1)


if __name__ == "__main__":
    unittest.main()
