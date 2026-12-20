"""Create the two tables, the status index and the TTLs, at any DynamoDB-compatible endpoint.

    python infra/local/create_tables.py --endpoint http://localhost:8000

Works against DynamoDB Local, LocalStack or the moto server, so the local path never needs the
aws CLI. It is the same shape cdk deploy creates.
"""
from __future__ import annotations

import argparse

import boto3
from botocore.exceptions import ClientError

JOURNEYS = "fogmode-journeys"
ALERTS = "fogmode-alerts"


def create(endpoint: str, region: str = "ap-south-1") -> None:
    kwargs = {"endpoint_url": endpoint} if endpoint else {}
    ddb = boto3.client("dynamodb", region_name=region, **kwargs)
    try:
        ddb.create_table(
            TableName=JOURNEYS,
            AttributeDefinitions=[
                {"AttributeName": "journeyId", "AttributeType": "S"},
                {"AttributeName": "status", "AttributeType": "S"},
                {"AttributeName": "leg2Dep", "AttributeType": "N"},
            ],
            KeySchema=[{"AttributeName": "journeyId", "KeyType": "HASH"}],
            BillingMode="PAY_PER_REQUEST",
            GlobalSecondaryIndexes=[{
                "IndexName": "status-index",
                "KeySchema": [{"AttributeName": "status", "KeyType": "HASH"},
                              {"AttributeName": "leg2Dep", "KeyType": "RANGE"}],
                "Projection": {"ProjectionType": "ALL"},
            }],
        )
        ddb.get_waiter("table_exists").wait(TableName=JOURNEYS)
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "ResourceInUseException":
            raise
        print(f"{JOURNEYS} already exists")
    ddb.update_time_to_live(TableName=JOURNEYS,
                            TimeToLiveSpecification={"Enabled": True, "AttributeName": "expiresAt"})

    try:
        ddb.create_table(
            TableName=ALERTS,
            AttributeDefinitions=[{"AttributeName": "journeyId", "AttributeType": "S"},
                                  {"AttributeName": "alertId", "AttributeType": "S"}],
            KeySchema=[{"AttributeName": "journeyId", "KeyType": "HASH"},
                       {"AttributeName": "alertId", "KeyType": "RANGE"}],
            BillingMode="PAY_PER_REQUEST",
        )
        ddb.get_waiter("table_exists").wait(TableName=ALERTS)
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "ResourceInUseException":
            raise
        print(f"{ALERTS} already exists")
    ddb.update_time_to_live(TableName=ALERTS,
                            TimeToLiveSpecification={"Enabled": True, "AttributeName": "expiresAt"})
    print(f"tables ready at {endpoint or 'in-process emulator'}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--endpoint", default="http://localhost:8000")
    ap.add_argument("--region", default="ap-south-1")
    args = ap.parse_args()
    create(args.endpoint, args.region)
