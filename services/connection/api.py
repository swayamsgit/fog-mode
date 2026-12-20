"""The watch API: register a journey, read its live decision, stop watching it.

POST   /journeys            start watching a connection
GET    /journeys/{id}       current decision, gate by gate, plus the alert ledger
DELETE /journeys/{id}       stop watching

The decision is the same policy the page runs. The page computes it in the browser while you are
looking at it; this endpoint is what keeps computing it when the tab is closed, which is the whole
reason the traveller gets woken up instead of finding out at the platform.
"""
from __future__ import annotations

import json
import os
import time
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import boto3
from aws_lambda_powertools import Logger
from aws_lambda_powertools.event_handler import APIGatewayHttpResolver, Response
from aws_lambda_powertools.utilities.typing import LambdaContext
from boto3.dynamodb.conditions import Key

import policy

logger = Logger(service="fogmode-api")
app = APIGatewayHttpResolver()

JOURNEYS = os.getenv("JOURNEYS_TABLE", "fogmode-journeys")
ALERTS = os.getenv("ALERTS_TABLE", "fogmode-alerts")
IST = timezone(timedelta(hours=5, minutes=30))
JOURNEY_TTL_DAYS = int(os.getenv("JOURNEY_TTL_DAYS", "3"))

_ddb = None


def _tables():
    global _ddb
    if _ddb is None:
        kwargs = {"endpoint_url": os.getenv("DYNAMODB_ENDPOINT")} if os.getenv("DYNAMODB_ENDPOINT") else {}
        resource = boto3.resource("dynamodb", **kwargs)
        _ddb = {"journeys": resource.Table(JOURNEYS), "alerts": resource.Table(ALERTS)}
    return _ddb


def _epoch_minutes(value, now: int) -> int:
    """Accept epoch minutes, an ISO timestamp, or a HH:MM time (the next occurrence of it)."""
    if value is None or value == "":
        raise ValueError("a time is required")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return int(value)
    value = str(value)
    try:
        return int(datetime.fromisoformat(value).timestamp() // 60)
    except ValueError:
        pass
    minute_of_day = policy.mins(value)
    candidate = now - (now % 1440) + minute_of_day
    return candidate if candidate >= now - 180 else candidate + 1440


def _clean(value):
    """DynamoDB returns Decimal; JSON does not serialise it."""
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, dict):
        return {k: _clean(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_clean(v) for v in value]
    return value


@app.post("/journeys")
def create():
    body = app.current_event.json_body or {}
    now = int(os.getenv("FOGMODE_NOW") or time.time() // 60)
    try:
        leg1_arr = _epoch_minutes(body.get("leg1Arr") or body.get("leg1", {}).get("arr"), now)
        leg2_dep = _epoch_minutes(body.get("leg2Dep") or body.get("leg2", {}).get("dep"), now)
    except (ValueError, TypeError):
        return Response(status_code=400, body=json.dumps(
            {"error": "leg1Arr and leg2Dep are required, as ISO timestamps or HH:MM"}))
    if leg2_dep <= leg1_arr:
        return Response(status_code=400, body=json.dumps({"error": "leg2Dep must be after leg1Arr"}))

    station = (body.get("station") or "KOTA").upper()
    journey_id = body.get("journeyId") or uuid.uuid4().hex[:12]
    item = {
        "journeyId": journey_id,
        "status": "watching",
        "station": station,
        "leg1Service": body.get("leg1Service") or body.get("leg1", {}).get("service") or "RAJ",
        "leg1Name": body.get("leg1Name") or body.get("leg1", {}).get("name") or "Rajdhani Express",
        "leg2Service": body.get("leg2Service") or body.get("leg2", {}).get("service") or "GTM",
        "leg2Name": body.get("leg2Name") or body.get("leg2", {}).get("name") or "Golden Temple Mail",
        "leg1Arr": leg1_arr,
        "leg2Dep": leg2_dep,
        "fromPf": body.get("fromPf"),
        "toPf": body.get("toPf"),
        "cancelled": bool(body.get("cancelled", False)),
        "streak": 0,
        "createdAt": now,
        "updatedAt": now,
        "expiresAt": int(time.time()) + JOURNEY_TTL_DAYS * 86400,
    }
    item["changeMinutes"] = policy.change_time(station, item["fromPf"], item["toPf"])
    _tables()["journeys"].put_item(Item={k: (Decimal(str(v)) if isinstance(v, float) else v)
                                        for k, v in item.items() if v is not None})
    logger.info("watching a journey", extra={"journey": journey_id, "change": item["changeMinutes"]})
    return Response(status_code=201, body=json.dumps({
        "journeyId": journey_id,
        "changeMinutes": item["changeMinutes"],
        "deadline": (leg2_dep - item["changeMinutes"]),
        "policy": policy.POLICY,
    }))


@app.get("/journeys/<journey_id>")
def read(journey_id: str):
    item = _tables()["journeys"].get_item(Key={"journeyId": journey_id}).get("Item")
    if not item:
        return Response(status_code=404, body=json.dumps({"error": "no such journey"}))
    ledger = _tables()["alerts"].query(
        KeyConditionExpression=Key("journeyId").eq(journey_id),
        ScanIndexForward=False, Limit=10,
    ).get("Items", [])
    last = json.loads(item["lastDecision"]) if item.get("lastDecision") else None
    return {
        "journey": _clean({k: v for k, v in item.items() if k not in ("feedJson", "lastDecision")}),
        "lastDecision": last,
        "alerts": _clean([{k: v for k, v in a.items() if k != "message"} for a in ledger]),
    }


@app.delete("/journeys/<journey_id>")
def stop(journey_id: str):
    _tables()["journeys"].update_item(Key={"journeyId": journey_id},
                                      UpdateExpression="SET #s = :done", ExpressionAttributeNames={"#s": "status"},
                                      ExpressionAttributeValues={":done": "stopped"})
    return {"journeyId": journey_id, "status": "stopped"}


@app.get("/health")
def health():
    return {"ok": True, "policy": policy.POLICY}


@logger.inject_lambda_context(log_event=False)
def handler(event: dict, context: LambdaContext) -> dict:
    return app.resolve(event, context)
