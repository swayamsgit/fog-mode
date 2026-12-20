"""Radiation fog risk model.

Fog forms when the air cools to its dew point overnight under light wind and a clear sky.
The dew point spread (T - Td) is the saturation term. Wind and cloud decide whether the
boundary layer can cool at all. Each term runs 0..1 and they multiply, so a corridor only
goes red when every condition lines up.

This is the same model as web/fog.js. The JS copy runs in the browser for the static demo,
this one runs inside the Lambda. tests/test_fog.py pins both to the same numbers.
"""
from __future__ import annotations

import math
from datetime import datetime

BANDS = (
    (20, "Clear", "#38bdf8"),
    (40, "Mist", "#5eead4"),
    (60, "Fog", "#fcd34d"),
    (80, "Dense fog", "#fb7185"),
    (101, "Severe fog", "#ef4444"),
)


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def band(risk: float) -> tuple[str, str]:
    for ceiling, label, colour in BANDS:
        if risk < ceiling:
            return label, colour
    return BANDS[-1][1], BANDS[-1][2]


def risk_factors(temp: float, dew: float, wind: float, cloud: float,
                 precip: float = 0.0, night: float = 1.0) -> dict:
    """Score one point at one hour, 0..100."""
    spread = max(0.0, temp - dew)
    # Saturation: logistic on the spread, 50% at 1.5 C, ~88% at 0 C, ~4% at 4 C.
    sat = 1.0 / (1.0 + math.exp((spread - 1.5) / 0.75))
    # Light mixing helps (1..8 km/h). Calm gives dew rather than deep fog, and above 8 km/h
    # the boundary layer keeps mixing dry air down and the fog breaks up.
    if wind < 1:
        wind_f = 0.8
    elif wind <= 8:
        wind_f = 1.0
    else:
        wind_f = max(0.04, 1.0 - (wind - 8) / 16.0)
    # A clear sky lets the surface radiate its heat away.
    cloud_f = clamp((85.0 - cloud) / 85.0, 0.04, 1.0)
    raw = sat * wind_f * cloud_f * night
    # Drizzle under light wind wets the air and can fog at a wider spread.
    if precip > 0.2 and wind < 10:
        raw = min(1.0, raw * 1.25 + 0.04)
    risk = 100.0 * math.pow(clamp(raw, 0.0, 1.0), 0.8)
    return {
        "risk": round(risk, 4),
        "spread": round(spread, 3),
        "sat": round(sat, 5),
        "wind": round(wind_f, 5),
        "cloud": round(cloud_f, 5),
        "night": round(night, 5),
    }


def night_factor(when: datetime, sunrises: list[datetime], sunsets: list[datetime]) -> float:
    """How far into the cooling night we are. Cooling builds after sunset and peaks before
    dawn; fog burns off within about three hours of sunrise."""
    rise = max((t for t in sunrises if t <= when), default=None)
    setting = max((t for t in sunsets if t <= when), default=None)
    if rise and (setting is None or rise > setting):
        hours = (when - rise).total_seconds() / 3600.0
        return clamp(1.0 - hours / 3.0, 0.05, 1.0)
    if setting:
        hours = (when - setting).total_seconds() / 3600.0
        return clamp((hours - 0.5) / 5.5, 0.0, 1.0)
    return 0.5


def visibility_m(risk: float) -> int:
    """Indicative visibility from the risk score, Koschmieder-shaped (exponential in extinction)."""
    return round(clamp(1000.0 * math.exp(-0.05 * max(0.0, risk - 25.0)), 30.0, 9000.0))
