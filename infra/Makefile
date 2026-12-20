# Everything a judge needs, with no AWS account.
#
#   make install     python + node dependencies for the local path
#   make demo        the whole stack end to end in one process (DynamoDB, SNS, SQS, EventBridge ticks)
#   make test        policy parity against the browser engine, the watcher, the API
#   make synth       render the CloudFormation template (no account, no deploy)
#   make serve       the watch API on :8080 against a local DynamoDB
#   make localstack  the same stack in LocalStack, if you have Docker
PY ?= python3

install:
	$(PY) -m pip install -q -r requirements-dev.txt
	npm install --no-audit --no-fund

demo:
	$(PY) local/demo.py

test:
	$(PY) -m unittest discover -s tests -v

parity:
	node ../services/connection/tests/parity_export.mjs tests/fixtures/policy_parity.json
	$(PY) -m unittest tests.test_policy_parity -v

synth:
	npx cdk synth --quiet

serve:
	$(PY) local/serve.py --port 8080

tables:
	$(PY) local/create_tables.py --endpoint $${ENDPOINT:-http://localhost:8000}

smoke:
	bash scripts/smoke.sh

localstack:
	docker compose -f local/docker-compose.yml up -d
	@echo "waiting for LocalStack..."
	@until curl -sf localhost:4566/_localstack/health >/dev/null; do sleep 2; done
	ENDPOINT=http://localhost:4566 $(PY) local/create_tables.py
	cd . && npx cdklocal deploy --require-approval never || echo "install cdklocal: npm i -g aws-cdk-local"

down:
	docker compose -f local/docker-compose.yml down -v

destroy:
	npx cdk destroy --force

.PHONY: install demo test parity synth serve tables smoke localstack down destroy
