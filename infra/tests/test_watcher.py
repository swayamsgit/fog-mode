"""The watcher, against a real DynamoDB and a real SNS API (moto), with a scripted feed.

These tests are the ones that catch the failures a unit test of the policy cannot: numbers coming
back from DynamoDB as Decimal, two ticks racing for the same alert, a retried invocation writing
the same alert twice, and a feed that stops talking.
"""
import json
import os
import pathlib
import sys
import unittest

os.environ.setdefault("AWS_ACCESS_KEY_ID", "local")
os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "local")
os.environ.setdefault("AWS_DEFAULT_REGION", "ap-south-1")

import boto3  # noqa: E402
from moto import mock_aws  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services" / "connection"))
sys.path.insert(0, str(ROOT / "infra" / "local"))

import policy  # noqa: E402
from _ctx import LambdaContextStub  # noqa: E402

START = 1_000_000
JOURNEY = {
    "journeyId": "j-test",
    "status": "watching",
    "station": "KOTA",
    "leg1Service": "RAJ",
    "leg1Name": "Rajdhani Express",
    "leg2Service": "GTM",
    "leg2Name": "Golden Temple Mail",
    "leg1Arr": START + 55,
    "leg2Dep": START + 85,
    "fromPf": 3,
    "toPf": 1,
    "cancelled": False,
    "streak": 0,
}


class WatcherTest(unittest.TestCase):
    def setUp(self):
        self.mock = mock_aws()
        self.mock.start()
        self.addCleanup(self.mock.stop)
        import create_tables
        create_tables.create("")
        self.sns = boto3.client("sns")
        self.sqs = boto3.client("sqs")
        os.environ["ALERT_TOPIC_ARN"] = self.sns.create_topic(Name="alerts")["TopicArn"]
        self.queue_url = self.sqs.create_queue(QueueName="q")["QueueUrl"]
        self.sqs.set_queue_attributes(QueueUrl=self.queue_url, Attributes={
            "Policy": json.dumps({"Version": "2012-10-17", "Statement": [{
                "Effect": "Allow", "Principal": "*", "Action": "sqs:SendMessage",
                "Resource": boto3.client("sqs").get_queue_attributes(
                    QueueUrl=self.queue_url, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"]}]})})
        self.sns.subscribe(TopicArn=os.environ["ALERT_TOPIC_ARN"], Protocol="sqs",
                           Endpoint=self.sqs.get_queue_attributes(
                               QueueUrl=self.queue_url, AttributeNames=["QueueArn"])["Attributes"]["QueueArn"])
        import watcher
        self.watcher = watcher
        watcher._ddb = None
        watcher._sns = None
        self.ctx = LambdaContextStub()
        self.readings = {}
        watcher.feed.fetch = lambda service_id, now: self.readings.get(now)
        self.put(JOURNEY)

    def put(self, item):
        table = self.watcher._tables()["journeys"]
        table.put_item(Item={k: v for k, v in item.items()})

    def tick(self, minute):
        os.environ["FOGMODE_NOW"] = str(START + minute)
        return self.watcher.handler({"source": "aws.events"}, self.ctx)

    def item(self):
        return self.watcher._tables()["journeys"].get_item(Key={"journeyId": "j-test"})["Item"]

    def messages(self):
        out = []
        while True:
            batch = self.sqs.receive_message(QueueUrl=self.queue_url, MaxNumberOfMessages=10).get("Messages", [])
            if not batch:
                return out
            out.extend(batch)

    def test_decimal_numbers_from_dynamodb_keep_the_real_change_time(self):
        """DynamoDB returns Decimal; the policy must still see 3 and 1 and charge 9 minutes, not 13."""
        item = self.item()
        self.assertIsInstance(item["fromPf"], type(item["leg1Arr"]))  # both Decimal
        result = self.watcher.evaluate(item, START)
        self.assertEqual(result["change"], policy.change_time("KOTA", 3, 1))
        self.assertEqual(result["change"], 9)
        self.assertEqual(result["deadline"], START + 85 - 9)

    def test_an_alert_is_published_once_and_lands_in_the_ledger(self):
        for minute in range(6):
            self.readings[START + minute] = {"at": START + minute, "delay": 30 + minute}
            self.tick(minute)
        alerts = self.watcher._tables()["alerts"].query(
            KeyConditionExpression=boto3.dynamodb.conditions.Key("journeyId").eq("j-test")).get("Items", [])
        delivered = self.messages()
        self.assertGreaterEqual(len(alerts), 1)
        self.assertEqual(len(delivered), len(alerts), "every ledger entry must have one SNS message")
        body = json.loads(delivered[0]["Body"])
        self.assertIn("Connection at risk", body["Message"])
        self.assertIn("Golden Temple Mail", body["Message"])
        self.assertIn("Next services", body["Message"])

    def test_two_ticks_racing_for_the_same_alert_only_one_wins(self):
        first = self.watcher.claim_alert_slot("j-test", START + 10, 1234.0)
        second = self.watcher.claim_alert_slot("j-test", START + 11, 1235.0)
        self.assertTrue(first)
        self.assertFalse(second, "the conditional write must reject the second claim")

    def test_dedupe_window_is_twenty_minutes(self):
        self.watcher.claim_alert_slot("j-test", START + 10, 1234.0)
        self.assertFalse(self.watcher.claim_alert_slot("j-test", START + 29, 1234.0))
        self.assertTrue(self.watcher.claim_alert_slot("j-test", START + 30, 1234.0))

    def test_a_silent_feed_holds_on_confidence_instead_of_alerting(self):
        """The feed has been quiet for half an hour: the risk looks bad but the data is too old."""
        stale = {"tick": START - 1, "lastUpdate": {"at": START - 30, "delay": 40},
                 "trend": 0.1, "updates": [{"at": START - 45, "delay": 38}, {"at": START - 30, "delay": 40}]}
        self.put({**JOURNEY, "feedJson": json.dumps(stale), "streak": 1})
        self.tick(0)
        decision = json.loads(self.item()["lastDecision"])
        self.assertFalse(decision["alert"])
        self.assertFalse(decision["gates"][3]["ok"], "confidence gate should be the one holding")
        self.assertEqual(decision["gates"][3]["k"], "confidence")
        self.assertIn("too stale to alarm on", decision["reasons"][0])
        self.assertEqual(self.messages(), [])

    def test_the_alert_names_next_services_even_after_the_last_train_today(self):
        late = START + 400                      # past every departure from the interchange
        names = self.watcher.next_departures(late)
        self.assertEqual(len(names), 3)
        self.assertGreater(names[0]["depEpochMin"], late)
        self.assertEqual(names[0]["id"], "GTM")  # 01:35, the first after midnight

    def test_nonsense_readings_are_dropped_not_trusted(self):
        self.readings[START] = {"at": START, "delay": 12}
        self.tick(0)
        before = json.loads(self.item()["feedJson"])
        for minute, bad in ((1, {"at": START + 1, "delay": float("nan")}),
                            (2, {"at": START + 2, "delay": -5}),
                            (3, {"at": START - 30, "delay": 99}),
                            (4, {"at": START + 400, "delay": 14})):
            self.readings[START + minute] = bad
            self.tick(minute)
        after = json.loads(self.item()["feedJson"])
        self.assertEqual(after["updates"][:-1] if len(after["updates"]) > 1 else after["updates"],
                         before["updates"])
        for update in after["updates"]:
            self.assertGreaterEqual(update["delay"], 0)
            self.assertLessEqual(update["at"], START + 4)

    def test_a_cancelled_first_leg_never_alerts(self):
        self.put({**JOURNEY, "cancelled": True})
        for minute in range(10):
            self.readings[START + minute] = {"at": START + minute, "delay": 45}
            self.tick(minute)
        decision = json.loads(self.item()["lastDecision"])
        self.assertFalse(decision["alert"])
        self.assertEqual(decision["gates"][0]["k"], "service running")
        self.assertFalse(decision["gates"][0]["ok"])

    def test_a_stopped_journey_is_not_evaluated(self):
        self.watcher._tables()["journeys"].update_item(
            Key={"journeyId": "j-test"}, UpdateExpression="SET #s = :v",
            ExpressionAttributeNames={"#s": "status"}, ExpressionAttributeValues={":v": "stopped"})
        out = self.tick(0)
        self.assertEqual(out["evaluated"], 0)


if __name__ == "__main__":
    unittest.main()
