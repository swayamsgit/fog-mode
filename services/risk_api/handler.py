"""Fog Mode corridor risk API.

GET /risk?from=28.6139,77.2090&to=30.9010,75.8573&depart=2026-12-20T20:00

Pulls a driving route from OSRM, samples it, pulls the hourly Open-Meteo forecast for every
sample, and scores radiation fog at the hour a driver would actually reach that point.
Results are cached in DynamoDB for CACHE_TTL_SECONDS, keyed by route and departure hour.
"""
from __future__ import annotations

import json
import os
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

from aws_lambda_powertools import Logger, Metrics, Tracer
from aws_lambda_powertools.event_handler import APIGatewayHttpResolver, Response
from aws_lambda_powertools.metrics import MetricUnit
from aws_lambda_powertools.utilities.typing import LambdaContext

import fog

logger = Logger(service="fogmode-risk")
tracer = Tracer(service="fogmode-risk")
metrics = Metrics(namespace="FogMode", service="fogmode-risk")
app = APIGatewayHttpResolver()

IST = timezone(timedelta(hours=5, minutes=30))
SAMPLE_POINTS = int(os.getenv("SAMPLE_POINTS", "22"))
CACHE_TTL = int(os.getenv("CACHE_TTL_SECONDS", "900"))
TABLE_NAME = os.getenv("CACHE_TABLE", "")
DDB_ENDPOINT = os.getenv("DYNAMODB_ENDPOINT", "")
OSRM = os.getenv("OSRM_URL", "https://router.project-osrm.org")
OPEN_METEO = os.getenv("OPEN_METEO_URL", "https://api.open-meteo.com/v1/forecast")
HOURLY = "temperature_2m,dew_point_2m,relative_humidity_2m,wind_speed_10m,cloud_cover,precipitation"


# ---------- storage ----------
def _table():
    if not TABLE_NAME:
        return None
    import boto3  # imported lazily so the model and tests run without the SDK

    kwargs = {"endpoint_url": DDB_ENDPOINT} if DDB_ENDPOINT else {}
    return boto3.resource("dynamodb", **kwargs).Table(TABLE_NAME)


def cache_get(key: str):
    table = _table()
    if table is None:
        return None
    try:
        item = table.get_item(Key={"routeKey": key}).get("Item")
        if item and int(item.get("expiresAt", 0)) > int(time.time()):
            metrics.add_metric(name="CacheHit", unit=MetricUnit.Count, value=1)
            return json.loads(item["payload"])
    except Exception as exc:  # a cache miss must never fail the request
        logger.warning("cache read failed", extra={"error": str(exc)})
    metrics.add_metric(name="CacheMiss", unit=MetricUnit.Count, value=1)
    return None


def cache_put(key: str, payload: dict) -> None:
    table = _table()
    if table is None:
        return
    try:
        table.put_item(Item={
            "routeKey": key,
            "payload": json.dumps(payload),
            "expiresAt": int(time.time()) + CACHE_TTL,
        })
    except Exception as exc:
        logger.warning("cache write failed", extra={"error": str(exc)})


# ---------- upstream data ----------
def get_json(url: str) -> dict | list:
    req = urllib.request.Request(url, headers={"User-Agent": "fog-mode/1.0"})
    with urllib.request.urlopen(req, timeout=12) as resp:
        return json.loads(resp.read().decode())


def driving_route(a: tuple[float, float], b: tuple[float, float]) -> dict:
    url = f"{OSRM}/route/v1/driving/{a[1]},{a[0]};{b[1]},{b[0]}?overview=full&geometries=geojson"
    payload = get_json(url)
    if not payload.get("routes"):
        raise ValueError("no route between those points")
    route = payload["routes"][0]
    return {
        "coords": [(lat, lng) for lng, lat in route["geometry"]["coordinates"]],
        "distance_m": route["distance"],
        "duration_s": route["duration"],
    }


def haversine(a, b) -> float:
    from math import asin, cos, radians, sin, sqrt

    r = 6371000.0
    d_lat, d_lng = radians(b[0] - a[0]), radians(b[1] - a[1])
    h = sin(d_lat / 2) ** 2 + cos(radians(a[0])) * cos(radians(b[0])) * sin(d_lng / 2) ** 2
    return 2 * r * asin(sqrt(h))


def sample_route(coords: list[tuple[float, float]], n: int) -> list[dict]:
    cumulative = [0.0]
    for i in range(1, len(coords)):
        cumulative.append(cumulative[-1] + haversine(coords[i - 1], coords[i]))
    total = cumulative[-1] or 1.0
    out, j = [], 0
    for k in range(n + 1):
        target = total * k / n
        while j < len(cumulative) - 2 and cumulative[j + 1] < target:
            j += 1
        span = cumulative[j + 1] - cumulative[j] or 1.0
        t = fog.clamp((target - cumulative[j]) / span, 0.0, 1.0)
        out.append({
            "lat": coords[j][0] + (coords[j + 1][0] - coords[j][0]) * t,
            "lng": coords[j][1] + (coords[j + 1][1] - coords[j][1]) * t,
            "km": round(target / 1000, 1),
            "frac": k / n,
        })
    return out


def forecast_for(samples: list[dict]) -> list[dict]:
    out = []
    for i in range(0, len(samples), 10):
        chunk = samples[i:i + 10]
        lat = ",".join(f"{s['lat']:.4f}" for s in chunk)
        lng = ",".join(f"{s['lng']:.4f}" for s in chunk)
        url = (f"{OPEN_METEO}?latitude={lat}&longitude={lng}&hourly={HOURLY}"
               "&daily=sunrise,sunset&forecast_days=2&timezone=Asia%2FKolkata")
        payload = get_json(url)
        out.extend(payload if isinstance(payload, list) else [payload])
    return out


def parse_local(stamp: str, offset_s: int) -> datetime:
    base = datetime.fromisoformat(stamp + (":00" if len(stamp) == 16 else ""))
    return (base - timedelta(seconds=offset_s)).replace(tzinfo=timezone.utc).astimezone(IST)


def score_corridor(samples: list[dict], forecasts: list[dict], departure: datetime,
                   duration_s: float) -> dict:
    offset = forecasts[0]["utc_offset_seconds"]
    hours = [parse_local(t, offset) for t in forecasts[0]["hourly"]["time"]]
    scored = []
    for sample, fc in zip(samples, forecasts):
        sunrise = [parse_local(s, offset) for s in fc["daily"]["sunrise"]]
        sunset = [parse_local(s, offset) for s in fc["daily"]["sunset"]]
        arrives = departure + timedelta(seconds=sample["frac"] * duration_s)
        idx = min(range(len(hours)), key=lambda i: abs(hours[i] - arrives))
        hourly = fc["hourly"]
        night = fog.night_factor(arrives, sunrise, sunset)
        factors = fog.risk_factors(
            temp=hourly["temperature_2m"][idx],
            dew=hourly["dew_point_2m"][idx],
            wind=hourly["wind_speed_10m"][idx],
            cloud=hourly["cloud_cover"][idx],
            precip=hourly["precipitation"][idx] or 0.0,
            night=night,
        )
        label, colour = fog.band(factors["risk"])
        scored.append({
            "km": sample["km"],
            "lat": sample["lat"],
            "lng": sample["lng"],
            "arrives": arrives.isoformat(),
            "risk": round(factors["risk"], 1),
            "band": label,
            "colour": colour,
            "visibility_m": fog.visibility_m(factors["risk"]),
            "spread_c": factors["spread"],
            "wind_kmh": hourly["wind_speed_10m"][idx],
            "cloud_pct": hourly["cloud_cover"][idx],
        })
    worst = max(scored, key=lambda s: s["risk"])
    return {
        "departure": departure.isoformat(),
        "samples": scored,
        "corridor": {
            "risk": worst["risk"],
            "band": worst["band"],
            "worst_km": worst["km"],
            "worst_arrives": worst["arrives"],
            "mean": round(sum(s["risk"] for s in scored) / len(scored), 1),
        },
    }


def leave_by(samples, forecasts, start: datetime, duration_s: float, hours_ahead: int = 18) -> dict:
    """Sweep departures and return the earliest one inside the clearest window."""
    candidates = []
    for step in range(hours_ahead):
        departure = (start + timedelta(hours=step)).replace(minute=0, second=0, microsecond=0)
        scored = score_corridor(samples, forecasts, departure, duration_s)
        candidates.append({
            "departure": departure.isoformat(),
            "risk": scored["corridor"]["risk"],
            "mean": scored["corridor"]["mean"],
        })
    best = min(candidates, key=lambda c: 0.7 * c["risk"] + 0.3 * c["mean"])
    threshold = 0.7 * best["risk"] + 0.3 * best["mean"] + 9
    inside = [c for c in candidates if 0.7 * c["risk"] + 0.3 * c["mean"] <= threshold]
    return {"leave_by": inside[0]["departure"], "window_end": inside[-1]["departure"],
            "risk": best["risk"], "candidates": candidates}


# ---------- http ----------
@app.get("/risk")
@tracer.capture_method
def risk():
    params = app.current_event.query_string_parameters or {}
    try:
        origin = tuple(float(v) for v in params["from"].split(","))
        dest = tuple(float(v) for v in params["to"].split(","))
    except (KeyError, ValueError):
        return Response(status_code=400, body=json.dumps({"error": "from and to must be 'lat,lng'"}))

    depart_raw = params.get("depart")
    departure = parse_local(depart_raw, 19800) if depart_raw else datetime.now(IST)
    departure = departure.replace(minute=0, second=0, microsecond=0)

    key = f"{origin[0]:.3f},{origin[1]:.3f}->{dest[0]:.3f},{dest[1]:.3f}@{departure:%Y-%m-%dT%H}"
    cached = cache_get(key)
    if cached:
        return Response(status_code=200, body=json.dumps(cached))

    route = driving_route(origin, dest)
    samples = sample_route(route["coords"], SAMPLE_POINTS)
    forecasts = forecast_for(samples)
    result = score_corridor(samples, forecasts, departure, route["duration_s"])
    result["route"] = {"distance_m": round(route["distance_m"]), "duration_s": round(route["duration_s"])}
    result["leave_by"] = leave_by(samples, forecasts, datetime.now(IST), route["duration_s"])
    result["model"] = "radiation fog: dew point spread x wind x cloud x night cooling"
    cache_put(key, result)
    metrics.add_metric(name="CorridorScored", unit=MetricUnit.Count, value=1)
    return Response(status_code=200, body=json.dumps(result))


@app.get("/health")
def health():
    return {"ok": True}


@logger.inject_lambda_context(log_event=False)
@tracer.capture_lambda_handler
@metrics.log_metrics(capture_cold_start_metric=True)
def handler(event: dict, context: LambdaContext) -> dict:
    return app.resolve(event, context)
