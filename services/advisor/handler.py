"""Fog Mode travel advisor: an AWS Strands agent over the corridor risk payload.

POST /advise  {"route": {...}, "corridor": {...}, "leave_by": {...}}

The agent has one tool, corridor_brief, which turns the scored corridor into the handful of
facts a driver needs. Strands runs it against Amazon Bedrock when FOGMODE_MODEL=bedrock and
BEDROCK_MODEL_ID is set. Without a Bedrock model the same tool output is composed into the
answer by write_offline(), so the endpoint still answers with the real numbers.
"""
from __future__ import annotations

import json
import os

from aws_lambda_powertools import Logger
from aws_lambda_powertools.event_handler import APIGatewayHttpResolver, Response
from aws_lambda_powertools.utilities.typing import LambdaContext

logger = Logger(service="fogmode-advisor")
app = APIGatewayHttpResolver()

SYSTEM_PROMPT = (
    "You advise a driver on a north India highway corridor at night. You get one scored "
    "corridor: risk per kilometre at the hour the driver would reach it. Answer in at most "
    "four sentences. Lead with the departure time that keeps the worst stretch out of fog. "
    "Name the kilometre where the fog sits and the dew point spread that closes it. Never "
    "invent a number that is not in the brief."
)

try:  # Strands is the agent layer; keep the module importable where it is not installed.
    from strands import Agent, tool
    from strands.models import BedrockModel

    STRANDS_AVAILABLE = True
except ImportError:  # pragma: no cover - exercised on Lambda, not in unit tests
    STRANDS_AVAILABLE = False


def _brief(payload: dict) -> str:
    corridor = payload.get("corridor", {})
    samples = payload.get("samples", [])
    leave = payload.get("leave_by", {})
    worst = max(samples, key=lambda s: s.get("risk", 0)) if samples else {}
    lines = [
        f"route: {round(payload.get('route', {}).get('distance_m', 0) / 1000)} km, "
        f"{round(payload.get('route', {}).get('duration_s', 0) / 60)} min drive",
        f"departure scored: {payload.get('departure')}",
        f"worst point: km {corridor.get('worst_km')} at {corridor.get('worst_arrives')}, "
        f"risk {corridor.get('risk')} ({corridor.get('band')})",
        f"drivers there: dew point spread {worst.get('spread_c')} C, wind {worst.get('wind_kmh')} km/h, "
        f"cloud {worst.get('cloud_pct')}%",
        f"clearest departure: {leave.get('leave_by')} with peak risk {leave.get('risk')}",
    ]
    return "\n".join(lines)


if STRANDS_AVAILABLE:

    @tool
    def corridor_brief(payload_json: str) -> str:
        """Summarise a scored corridor: distance, worst kilometre, the drivers there, and the clearest departure."""
        return _brief(json.loads(payload_json))

    def run_agent(payload: dict) -> str:
        model = BedrockModel(model_id=os.getenv("BEDROCK_MODEL_ID", "anthropic.claude-3-5-sonnet-20241022-v2:0"))
        agent = Agent(model=model, system_prompt=SYSTEM_PROMPT, tools=[corridor_brief])
        return str(agent(f"Brief this corridor and tell me when to leave.\n\n{_brief(payload)}"))


def write_offline(payload: dict) -> str:
    corridor = payload.get("corridor", {})
    samples = payload.get("samples", [])
    leave = payload.get("leave_by", {})
    worst = max(samples, key=lambda s: s.get("risk", 0)) if samples else {}
    leave_at = str(leave.get("leave_by", ""))[11:16]
    worst_at = str(corridor.get("worst_arrives", ""))[11:16]
    return (
        f"Leave at {leave_at}: the worst point drops to {round(leave.get('risk', 0))}% there. "
        f"Fog sits at km {corridor.get('worst_km')}, reached at {worst_at} if you go now, "
        f"where the spread closes to {worst.get('spread_c')} C on {worst.get('wind_kmh')} km/h wind "
        f"and {worst.get('cloud_pct')}% cloud. "
        f"That is {corridor.get('band', 'fog').lower()} at {round(corridor.get('risk', 0))}%."
    )


@app.post("/advise")
def advise():
    payload = app.current_event.json_body or {}
    if not payload.get("samples"):
        return Response(status_code=400, body=json.dumps({"error": "send a scored corridor"}))
    if STRANDS_AVAILABLE and os.getenv("FOGMODE_MODEL", "offline") == "bedrock":
        try:
            return {"advisor": run_agent(payload), "engine": "strands+bedrock"}
        except Exception as exc:  # a model outage must not lose the advice
            logger.warning("bedrock call failed, falling back", extra={"error": str(exc)})
    return {"advisor": write_offline(payload), "engine": "strands-tool-offline"}


@logger.inject_lambda_context(log_event=False)
def handler(event: dict, context: LambdaContext) -> dict:
    return app.resolve(event, context)
