"""The watch API: what a journey looks like when it is registered, read and stopped."""
import json
import os
import pathlib
import sys
import unittest

os.environ.setdefault("AWS_ACCESS_KEY_ID", "local")
os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "local")
os.environ.setdefault("AWS_DEFAULT_REGION", "ap-south-1")
os.environ.setdefault("FOGMODE_NOW", "1000000")

from moto import mock_aws  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services" / "connection"))
sys.path.insert(0, str(ROOT / "infra" / "local"))

from _ctx import LambdaContextStub  # noqa: E402


def event(method, path, body=None, journey_id=None):
    return {
        "version": "2.0", "rawPath": path, "rawQueryString": "", "queryStringParameters": None,
        "headers": {"content-type": "application/json"},
        "requestContext": {"http": {"method": method, "path": path}, "stage": "$default"},
        "pathParameters": {"journeyId": journey_id} if journey_id else {},
        "body": json.dumps(body) if body else None, "isBase64Encoded": False,
    }


class ApiTest(unittest.TestCase):
    def setUp(self):
        self.mock = mock_aws()
        self.mock.start()
        self.addCleanup(self.mock.stop)
        import create_tables
        create_tables.create("")
        import api
        self.api = api
        api._ddb = None
        self.ctx = LambdaContextStub()

    def post(self, body):
        return self.api.handler(event("POST", "/journeys", body), self.ctx)

    def test_a_registered_journey_gets_its_real_change_time(self):
        res = self.post({"leg1Arr": 1000055, "leg2Dep": 1000085, "station": "KOTA", "fromPf": 3, "toPf": 1})
        self.assertEqual(res["statusCode"], 201)
        body = json.loads(res["body"])
        self.assertEqual(body["changeMinutes"], 9)
        self.assertEqual(body["deadline"], 1000085 - 9)

    def test_an_unknown_platform_is_charged_the_conservative_change(self):
        res = self.post({"leg1Arr": 1000055, "leg2Dep": 1000085, "station": "KOTA"})
        self.assertEqual(json.loads(res["body"])["changeMinutes"], 13)  # 8 * 1.6, rounded

    def test_hhmm_times_are_accepted(self):
        res = self.post({"leg1Arr": "01:05", "leg2Dep": "01:35", "station": "KOTA", "fromPf": 3, "toPf": 1})
        self.assertEqual(res["statusCode"], 201)
        item = self.api._tables()["journeys"].get_item(
            Key={"journeyId": json.loads(res["body"])["journeyId"]})["Item"]
        self.assertEqual(int(item["leg2Dep"]) - int(item["leg1Arr"]), 30)

    def test_a_backwards_journey_is_rejected(self):
        res = self.post({"leg1Arr": 1000085, "leg2Dep": 1000055})
        self.assertEqual(res["statusCode"], 400)

    def test_reading_an_unknown_journey_is_a_404(self):
        self.assertEqual(self.api.handler(event("GET", "/journeys/nope", journey_id="nope"), self.ctx)["statusCode"], 404)

    def test_reading_returns_the_last_decision_and_the_ledger(self):
        created = json.loads(self.post({"leg1Arr": 1000055, "leg2Dep": 1000085, "station": "KOTA",
                                        "fromPf": 3, "toPf": 1})["body"])
        journey_id = created["journeyId"]
        self.api._tables()["journeys"].update_item(
            Key={"journeyId": journey_id},
            UpdateExpression="SET lastDecision = :d, lastP = :p",
            ExpressionAttributeValues={":d": json.dumps({"alert": False, "level": "watch", "gates": []}),
                                       ":p": __import__("decimal").Decimal("0.42")})
        body = json.loads(self.api.handler(event("GET", f"/journeys/{journey_id}", journey_id=journey_id),
                                           self.ctx)["body"])
        self.assertEqual(body["lastDecision"]["level"], "watch")
        self.assertEqual(body["journey"]["lastP"], 0.42)
        self.assertEqual(body["alerts"], [])

    def test_stopping_a_journey_takes_it_out_of_the_watch_list(self):
        created = json.loads(self.post({"leg1Arr": 1000055, "leg2Dep": 1000085})["body"])
        journey_id = created["journeyId"]
        self.assertEqual(len(self.api._tables()["journeys"].query(
            IndexName="status-index",
            KeyConditionExpression=__import__("boto3").dynamodb.conditions.Key("status").eq("watching")
            & __import__("boto3").dynamodb.conditions.Key("leg2Dep").gte(1000000))["Items"]), 1)
        self.api.handler(event("DELETE", f"/journeys/{journey_id}", journey_id=journey_id), self.ctx)
        self.assertEqual(self.api._tables()["journeys"].query(
            IndexName="status-index",
            KeyConditionExpression=__import__("boto3").dynamodb.conditions.Key("status").eq("watching")
            & __import__("boto3").dynamodb.conditions.Key("leg2Dep").gte(1000000))["Items"], [])


if __name__ == "__main__":
    unittest.main()
