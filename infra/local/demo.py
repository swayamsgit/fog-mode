"""The whole AWS path, on one machine, with no AWS account and no Docker.

    pip install -r infra/requirements-dev.txt
    python infra/local/demo.py

It stands up DynamoDB, SNS and an SQS queue as subscribers with moto, registers a journey through
the real API handler, fires 70 one-minute EventBridge ticks through the real watcher, and prints
what the policy decided on each tick. Alerts are published to the real SNS API and read back off
the queue, so "the alert was sent" is a delivered message, not a log line.

The only thing replaced is the railway feed, which does not exist publicly: the scripted stream
below is what infra/local/feed.py serves over HTTP in the docker path.
"""
from __future__ import annotations

import json
import os
import sys
import time

os.environ.setdefault("AWS_ACCESS_KEY_ID", "local")
os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "local")
os.environ.setdefault("AWS_DEFAULT_REGION", "ap-south-1")
# Powertools logs JSON to stdout. That is right in CloudWatch and wrong in a screen recording, so
# it is off unless --verbose is passed. The stack still runs; only the log lines are silenced.
os.environ.setdefault("POWERTOOLS_LOG_LEVEL", "CRITICAL")
os.environ.setdefault("FOGMODE_NOW", "1000000")

import boto3  # noqa: E402
from moto import mock_aws  # noqa: E402

HERE = __import__("pathlib").Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[1] / "services" / "connection"))

# delay in minutes for tick i; None means the feed said nothing this minute
SCRIPT: dict[int, float | None] = {}
for i in range(0, 3):
    SCRIPT[i] = 3 + i
for i in range(3, 13):
    SCRIPT[i] = 6 + (i - 3) * 2.2          # delay building, updates arriving
for i in range(13, 34):
    SCRIPT[i] = None                        # the feed goes dark for twenty-one minutes
for i in range(34, 81):
    SCRIPT[i] = 34 + (i - 34) * 0.1         # updates return, the delay is real
TICKS = 80
START = 1_000_000


def main(argv: list[str] | None = None) -> int:
    import argparse
    ap = argparse.ArgumentParser(description="The whole AWS path, locally, with no AWS account.")
    ap.add_argument("--pace", type=float, default=0.0,
                    help="seconds to wait between ticks, for a screen recording (e.g. 0.3)")
    ap.add_argument("--verbose", action="store_true", help="show the structured logs too")
    args = ap.parse_args(argv)
    if args.verbose:
        os.environ["POWERTOOLS_LOG_LEVEL"] = "INFO"
    with mock_aws():
        from create_tables import create
        create("")
        sns = boto3.client("sns")
        sqs = boto3.client("sqs")
        topic_arn = sns.create_topic(Name="fogmode-connection-alerts")["TopicArn"]
        queue_url = sqs.create_queue(QueueName="alerts")["QueueUrl"]
        queue_arn = sqs.get_queue_attributes(QueueUrl=queue_url, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]
        sns.subscribe(TopicArn=topic_arn, Protocol="sqs", Endpoint=queue_arn)
        os.environ["ALERT_TOPIC_ARN"] = topic_arn

        import api
        import watcher
        from _ctx import LambdaContextStub
        ctx = LambdaContextStub()

        # The one simulated part: the railway running-status feed.
        watcher.feed.fetch = lambda service_id, now_min: (
            None if SCRIPT.get(now_min - START) is None
            else {"at": now_min, "delay": SCRIPT[now_min - START], "platform": 1}
        )

        created = api.handler({
            "version": "2.0", "rawPath": "/journeys", "rawQueryString": "",
            "queryStringParameters": None, "headers": {"content-type": "application/json"},
            "requestContext": {"http": {"method": "POST", "path": "/journeys"}, "stage": "$default"},
            "pathParameters": {}, "isBase64Encoded": False,
            "body": json.dumps({"leg1Service": "RAJ", "leg1Name": "Rajdhani Express",
                                "leg2Service": "GTM", "leg2Name": "Golden Temple Mail",
                                "station": "KOTA", "fromPf": 3, "toPf": 1,
                                "leg1Arr": START + 55, "leg2Dep": START + 85}),
        }, ctx)
        assert created["statusCode"] == 201, created
        journey_id = json.loads(created["body"])["journeyId"]
        print(f"journey {journey_id}: change at Kota is {json.loads(created['body'])['changeMinutes']} min, "
              f"deadline {json.loads(created['body'])['deadline'] - START} min after the start\n")
        print(f"{'min':>4} {'feed':>6} {'eta':>6} {'sig':>5} {'conf':>5} {'p':>6}  {'decision'}")
        print("-" * 74)

        rows = []
        for i in range(TICKS):
            os.environ["FOGMODE_NOW"] = str(START + i)   # one tick, one minute
            out = watcher.handler({"source": "aws.events"}, ctx)
            item = watcher._tables()["journeys"].get_item(Key={"journeyId": journey_id})["Item"]
            decision = json.loads(item["lastDecision"])
            est = json.loads(item.get("lastEstimate") or "{}")
            scripted = SCRIPT.get(i)
            held = next((g["k"] for g in decision["gates"] if not g["ok"]), None)
            verdict = "ALERT" if decision["alert"] else f"hold: {held}"
            rows.append({"i": i, "alert": decision["alert"], "p": float(item["lastP"]),
                         "reasons": decision["reasons"], "held": held})
            eta = est.get("eta")
            eta_txt = f"{eta - (START + 55):.0f}" if eta is not None else "-"
            sigma_txt = f"{est.get('sigma', 0):.1f}" if est else "-"
            conf_txt = f"{est.get('confidence', 0) * 100:.0f}%" if est else "-"
            feed_txt = "--" if scripted is None else f"{scripted:.0f}"
            print(f"{i:>4} {feed_txt:>6} {eta_txt:>6} {sigma_txt:>5} {conf_txt:>5} "
                  f"{float(item['lastP']) * 100:>5.0f}%  {verdict}")
            if args.pace:
                time.sleep(args.pace)
            if out["alertsSent"]:
                print(f"{'':>4} -> SNS published: {out['alertsSent']}")

        alerts = [r for r in rows if r["alert"]]
        stale_holds = [r for r in rows if r["held"] == "confidence"]
        read = api.handler({
            "version": "2.0", "rawPath": f"/journeys/{journey_id}", "rawQueryString": "",
            "queryStringParameters": None, "headers": {"content-type": "application/json"},
            "requestContext": {"http": {"method": "GET", "path": f"/journeys/{journey_id}"}, "stage": "$default"},
            "pathParameters": {"journeyId": journey_id}, "isBase64Encoded": False,
        }, ctx)

        messages = []
        while True:
            batch = sqs.receive_message(QueueUrl=queue_url, MaxNumberOfMessages=10, WaitTimeSeconds=0).get("Messages", [])
            if not batch:
                break
            messages.extend(batch)

        body = json.loads(read["body"])
        print(f"\nledger entries: {len(body['alerts'])}  |  SNS messages on the queue: {len(messages)}")
        for message in messages:
            print("  SNS alert delivered to the subscriber:")
            for line in json.loads(message["Body"])["Message"].split(". "):
                print("   ", line.strip().rstrip(".") + ".")

        failures = []
        if not alerts:
            failures.append("no alert fired on a journey that clearly misses its connection")
        if not stale_holds:
            failures.append("the confidence gate never held during the twelve dark minutes")
        if len(messages) != len(body["alerts"]):
            failures.append(f"{len(messages)} SNS messages but {len(body['alerts'])} ledger entries")
        for earlier, later in zip(alerts, alerts[1:]):
            if later["i"] - earlier["i"] < 20:
                failures.append(f"two alerts {later['i'] - earlier['i']} min apart")
        for row in alerts:
            if row["p"] < 0.55:
                failures.append(f"alert at {row['p']:.2f} risk, below the 0.55 gate")

        print("\n" + ("FAILED: " + "; ".join(failures) if failures else
                      f"OK: {len(alerts)} alerts, {len(stale_holds)} stale holds, every gate respected"))
        return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
