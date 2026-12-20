#!/usr/bin/env bash
# Create the cache table in DynamoDB Local (or LocalStack) so the Lambda can cache.
set -euo pipefail
ENDPOINT="${1:-http://localhost:8000}"
aws dynamodb create-table \
  --endpoint-url "$ENDPOINT" \
  --table-name fogmode-corridor-cache \
  --attribute-definitions AttributeName=routeKey,AttributeType=S \
  --key-schema AttributeName=routeKey,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST \
  --region ap-south-1 || true
aws dynamodb update-time-to-live \
  --endpoint-url "$ENDPOINT" \
  --table-name fogmode-corridor-cache \
  --time-to-live-specification Enabled=true,AttributeName=expiresAt \
  --region ap-south-1 || true
echo "table ready at $ENDPOINT"
