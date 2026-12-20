"""The always-on watcher: one EventBridge tick, every watched journey, one decision each.

EventBridge fires this every minute. For each journey that is still live it pulls the latest
reading, runs the same policy the page runs (policy.py, parity-tested against web/engine.js),
writes the decision back to DynamoDB, and — only when all five gates pass — claims the journey's
dedupe slot with a conditional write, publishes to SNS, and appends to the alert ledger.

The dedupe claim is the important part: `lastAlertAt <= :cutoff` inside a ConditionExpression is
what stops two concurrent ticks (or a retried invocation) sending the same alert twice.
"""
from __future__ import annotations

import json
import os
import time
from decimal import Decimal

import boto3
from aws_lambda_powertools import Logger, Metrics, Tracer
from aws_lambda_powertools.metrics import MetricUnit
from aws_lambda_powertools.utilities.typing import LambdaContext
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

import feed
import policy

logger = Logger(service="fogmode-watcher")
tracer = Tracer(service="fogmode-watcher")
metrics = Metrics(namespace="FogMode", service="fogmode-watcher")

JOURNEYS = os.getenv("JOURNEYS_TABLE", "fogmode-journeys")
ALERTS = os.getenv("ALERTS_TABLE", "fogmode-alerts")
TOPIC = os.getenv("ALERT_TOPIC_ARN", "")
ALERT_TTL_DAYS = int(os.getenv("ALERT_TTL_DAYS", "7"))
MAX_JOURNEYS = int(os.getenv("MAX_JOURNEYS_PER_TICK", "200"))

_ddb = None
_sns = None


def _tables():
    global _ddb
    if _ddb is None:
        kwargs = {"endpoint_url": os.getenv("DYNAMODB_ENDPOINT")} if os.getenv("DYNAMODB_ENDPOINT") else {}
        resource = boto3.resource("dynamodb", **kwargs)
        _ddb = {"journeys": resource.Table(JOURNEYS), "alerts": resource.Table(ALERTS)}
    return _ddb


def _sns_client():
    global _sns
    if _sns is None:
        kwargs = {"endpoint_url": os.getenv("SNS_ENDPOINT")} if os.getenv("SNS_ENDPOINT") else {}
        _sns = boto3.client("sns", **kwargs)
    return _sns


def now_minutes() -> int:
    """Epoch minutes. FOGMODE_NOW overrides it so a demo can replay a night in seconds."""
    override = os.getenv("FOGMODE_NOW")
    return int(override) if override else int(time.time() // 60)


def _num(value, default=0.0) -> float:
    return float(value) if isinstance(value, (int, float, Decimal)) else default


def _plain(value):
    """DynamoDB hands numbers back as Decimal, which the policy does not consider a number.

    Converting at the boundary keeps policy.py identical to the JS engine, which never sees a
    Decimal, and stops a platform pair silently being read as "unknown" (and charged the
    conservative change time instead of the real one).
    """
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    return value


def live_journeys(now: int) -> list[dict]:
    """Journeys still worth evaluating: watching, and leg two has not left yet."""
    table = _tables()["journeys"]
    items, kwargs = [], {
        "IndexName": "status-index",
        "KeyConditionExpression": Key("status").eq("watching") & Key("leg2Dep").gte(now),
        "Limit": MAX_JOURNEYS,
    }
    while True:
        page = table.query(**kwargs)
        items.extend(page.get("Items", []))
        if "LastEvaluatedKey" not in page or len(items) >= MAX_JOURNEYS:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    return items


def apply_reading(state: dict, reading: dict | None, now: int) -> dict:
    """Fold one feed reading into the journey's stored feed state, dropping unusable updates."""
    feed_state = json.loads(state.get("feedJson") or "null") or {"tick": now, "lastUpdate": None, "trend": 0.0, "updates": []}
    feed_state["tick"] = now
    if reading is None:
        return feed_state
    clean = policy.sanitise_update({"at": _num(reading.get("at"), now), "delay": reading.get("delay")}, now)
    if not clean:
        logger.info("dropped an unusable reading", extra={"reading": str(reading)})
        return feed_state
    last = feed_state.get("lastUpdate")
    if last and clean["at"] < last["at"]:
        logger.info("dropped an out of order reading", extra={"at": clean["at"], "last": last["at"]})
        return feed_state
    feed_state["lastUpdate"] = {"at": clean["at"], "delay": clean["delay"]}
    updates = list(feed_state.get("updates") or []) + [dict(feed_state["lastUpdate"])]
    feed_state["updates"] = updates[-6:]
    recent = feed_state["updates"][-4:]
    feed_state["trend"] = (policy.clamp((recent[-1]["delay"] - recent[0]["delay"]) / (len(recent) - 1), 0, 0.35)
                           if len(recent) > 1 else 0)
    if clean.get("skew"):
        logger.warning("reading timestamped in the future, clamped", extra={"skew_min": round(clean["skew"], 1)})
    return feed_state


def next_departures(leg2_dep: int, count: int = 3) -> list[dict]:
    """The next services from the interchange, as absolute epoch minutes."""
    minute_of_day = leg2_dep % 1440
    services = policy.next_services(minute_of_day, count)
    tomorrow = 0
    if not services:
        # nothing else leaves the interchange today: the next trains are after midnight
        services = policy.next_services(-1, count)
        tomorrow = 1440
    out = []
    for service in services:
        dep = policy.mins(service["dep"])
        day = leg2_dep - minute_of_day + dep + tomorrow
        if day < leg2_dep:
            day += 1440
        out.append({"id": service["id"], "name": service["name"], "dep": service["dep"],
                    "depEpochMin": day})
    return out


def claim_alert_slot(journey_id: str, now: int, eta: float) -> bool:
    """Atomically claim the dedupe window. Returns False when another tick already alerted."""
    cutoff = now - policy.POLICY["dedupeMinutes"]
    table = _tables()["journeys"]
    try:
        table.update_item(
            Key={"journeyId": journey_id},
            UpdateExpression="SET lastAlertAt = :now, lastAlertEta = :eta",
            ConditionExpression="attribute_not_exists(lastAlertAt) OR lastAlertAt <= :cutoff",
            ExpressionAttributeValues={":now": now, ":eta": Decimal(str(round(eta, 3))), ":cutoff": cutoff},
        )
        return True
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            metrics.add_metric(name="DedupeBlocked", unit=MetricUnit.Count, value=1)
            logger.info("dedupe blocked a second alert", extra={"journey": journey_id})
            return False
        raise


def publish(alert: dict) -> str:
    if not TOPIC:
        logger.warning("no ALERT_TOPIC_ARN set, alert not published", extra={"journey": alert["journeyId"]})
        return ""
    message = (
        f"Connection at risk: {alert['leg1Name']} arrives {alert['etaHHMM']}, "
        f"you need to be on the platform by {alert['deadlineHHMM']} for the {alert['leg2Name']}. "
        f"Chance you miss it: {round(alert['p'] * 100)}%. "
        f"Next services from {alert['station']}: "
        + ", ".join(f"{s['name']} {s['dep']}" for s in alert["next"])
    )
    resp = _sns_client().publish(
        TopicArn=TOPIC,
        Subject=f"Fog Mode: connection at risk ({alert['station']})",
        Message=message,
        MessageAttributes={
            "journeyId": {"DataType": "String", "StringValue": alert["journeyId"]},
            "risk": {"DataType": "Number", "StringValue": str(round(alert["p"], 3))},
        },
    )
    return resp.get("MessageId", "")


@tracer.capture_method
def evaluate(state: dict, now: int) -> dict:
    journey = {"leg1Arr": _num(state.get("leg1Arr")), "leg2Dep": _num(state.get("leg2Dep"))}
    cancelled = bool(state.get("cancelled", False))
    change = policy.change_time(state.get("station", "KOTA"),
                                _plain(state.get("fromPf")), _plain(state.get("toPf")))
    deadline = journey["leg2Dep"] - change
    feed_state = apply_reading(state, feed.fetch(state.get("leg1Service", ""), now), now)
    est = policy.estimate(feed_state, journey)
    p = policy.p_miss(est["eta"], est["sigma"], deadline)
    streak = int(state.get("streak", 0)) + 1 if p >= policy.POLICY["riskThreshold"] else 0
    last_alert_at = state.get("lastAlertAt")
    decision = policy.decide(
        p=p, eta=est["eta"], sigma=est["sigma"], deadline=deadline, now=now,
        confidence=est["confidence"], streak=streak,
        last_alert_at=int(last_alert_at) if last_alert_at is not None else None,
        cancelled=cancelled,
    )
    return {"decision": decision, "feed": feed_state, "estimate": est, "p": p, "streak": streak,
            "change": change, "deadline": deadline}


def handler(event: dict, context: LambdaContext | None = None) -> dict:
    """EventBridge scheduled invocation."""
    now = now_minutes()
    journeys = live_journeys(now)
    sent, held, failed = 0, 0, 0
    metrics.add_metric(name="JourneysEvaluated", unit=MetricUnit.Count, value=len(journeys))

    for state in journeys:
        journey_id = state["journeyId"]
        try:
            result = evaluate(state, now)
        except Exception as exc:  # one bad journey must not stop the tick
            failed += 1
            logger.exception("evaluation failed", extra={"journey": journey_id, "error": str(exc)})
            continue

        decision = result["decision"]
        tables = _tables()
        tables["journeys"].update_item(
            Key={"journeyId": journey_id},
            UpdateExpression=("SET streak = :s, lastDecision = :d, feedJson = :f, updatedAt = :u, "
                              "lastP = :p, lastEstimate = :e"),
            ExpressionAttributeValues={
                ":s": result["streak"], ":d": json.dumps(decision),
                ":f": json.dumps(result["feed"]), ":u": now, ":p": Decimal(str(round(result["p"], 4))),
                ":e": json.dumps({k: result["estimate"][k] for k in
                                  ("eta", "sigma", "confidence", "staleMin", "updates")}),
            },
        )

        if not decision["alert"]:
            held += 1
            failing = next((g["k"] for g in decision["gates"] if not g["ok"]), "unknown")
            metrics.add_metric(name=f"Held_{failing.replace(' ', '_')}", unit=MetricUnit.Count, value=1)
            logger.info("held", extra={"journey": journey_id, "reason": decision["reasons"][:1]})
            continue

        if not claim_alert_slot(journey_id, now, result["estimate"]["eta"]):
            held += 1
            continue

        alert = {
            "journeyId": journey_id,
            "station": state.get("station", "KOTA"),
            "leg1Name": state.get("leg1Name", state.get("leg1Service", "leg 1")),
            "leg2Name": state.get("leg2Name", state.get("leg2Service", "leg 2")),
            "p": result["p"],
            "etaHHMM": policy.hhmm(result["estimate"]["eta"] % 1440),
            "deadlineHHMM": policy.hhmm(result["deadline"] % 1440),
            "next": next_departures(int(result["feed"]["tick"])),
        }
        try:
            message_id = publish(alert)
        except Exception as exc:
            logger.exception("publish failed, releasing the dedupe claim", extra={"journey": journey_id})
            tables["journeys"].update_item(Key={"journeyId": journey_id},
                                           UpdateExpression="REMOVE lastAlertAt")
            raise

        tables["alerts"].put_item(
            Item={
                "journeyId": journey_id,
                "alertId": f"{now:012d}",
                "at": now,
                "p": Decimal(str(round(result["p"], 4))),
                "confidence": Decimal(str(round(result["estimate"]["confidence"], 4))),
                "eta": Decimal(str(round(result["estimate"]["eta"], 3))),
                "level": decision["level"],
                "message": json.dumps(alert),
                "snsMessageId": message_id,
                "expiresAt": int(time.time()) + ALERT_TTL_DAYS * 86400,
            },
            ConditionExpression="attribute_not_exists(alertId)",
        )
        sent += 1
        metrics.add_metric(name="AlertsSent", unit=MetricUnit.Count, value=1)
        logger.info("alert sent", extra={"journey": journey_id, "p": round(result["p"], 3),
                                         "message_id": message_id})

    metrics.add_metric(name="JourneysHeld", unit=MetricUnit.Count, value=held)
    if failed:
        metrics.add_metric(name="JourneysFailed", unit=MetricUnit.Count, value=failed)
    logger.info("tick complete", extra={"now": now, "evaluated": len(journeys), "sent": sent, "held": held})
    return {"now": now, "evaluated": len(journeys), "alertsSent": sent, "held": held, "failed": failed}


@logger.inject_lambda_context(log_event=True)
@tracer.capture_lambda_handler
@metrics.log_metrics(capture_cold_start_metric=True)
def lambda_handler(event: dict, context: LambdaContext) -> dict:
    return handler(event, context)
