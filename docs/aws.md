# The AWS side: the watcher that keeps working after you close the tab

The page at [fog-mode.pages.dev](https://fog-mode.pages.dev) decides risk in your browser while you
are looking at it. That is the demo. It cannot wake you at 03:40, because it only exists while the
tab does.

This stack is the other half: **EventBridge ticks every minute, a Lambda evaluates every watched
journey against the same policy the page runs, DynamoDB holds the journey and the alert ledger, and
SNS sends the one alert worth sending.** It runs whether or not anyone is looking.

```
                    ┌──────────────────────────────┐
   every minute ───▶│ EventBridge  rate(1 minute)  │
                    └──────────────┬───────────────┘
                                   ▼
                    ┌──────────────────────────────┐      ┌────────────────────┐
                    │ Lambda  fogmode-watcher      │─────▶│ DynamoDB journeys  │
                    │ policy.py = web/engine.js    │◀─────│ status-index (GSI) │
                    │ (parity-tested)              │      │ TTL                │
                    └──────┬───────────────┬───────┘      └────────────────────┘
                           │               │              ┌────────────────────┐
                   feed poll               │              │ DynamoDB alerts    │
                           ▼               ▼              │ ledger + dedupe    │
              ┌────────────────────┐  ┌─────────┐         └────────────────────┘
              │ running-status feed│  │   SNS   │──▶ email / SQS / anything
              │ (simulated, see ↓) │  │  topic  │
              └────────────────────┘  └─────────┘
                                   ▲
                                   │ register / read / stop
                    ┌──────────────────────────────┐
                    │ HTTP API  →  Lambda fogmode-api │
                    └──────────────────────────────┘
```

## Why these four services

The hackathon asks for AWS open-source tools on your own machine, AWS cloud services, or a mix, and
says "projects built locally and projects deployed on AWS are scored with the same care"
([wemakedevs.org/aws/winter](https://www.wemakedevs.org/aws/winter)). This stack is built so both
are true of the same code: it is infrastructure as code you can deploy, and it runs end to end on
your laptop with no account.

| Service | What it is doing here, specifically |
| --- | --- |
| **EventBridge** | A `rate(1 minute)` rule, `fogmode-watch-tick`. It is the clock. Nothing else in the product keeps time, which is why the watcher works with the tab closed. |
| **Lambda** | Two functions from one package. `fogmode-watcher` is the tick: it evaluates every live journey. `fogmode-api` registers a journey, returns its current decision, and stops it. Both use AWS Lambda Powertools for structured logs, EMF metrics and X-Ray tracing. |
| **DynamoDB** | `fogmode-journeys` is one item per journey, with the last reading, the decision and the streak, plus a `status-index` GSI the ticker queries. `fogmode-alerts` is the ledger: the audit trail, and the thing that makes a retried invocation harmless. Both have TTLs. |
| **SNS** | `fogmode-connection-alerts` fans the alert out. The message carries the arrival, the platform deadline, the probability and the next three services. `cdk deploy -c alertEmail=you@example.com` subscribes a real address. |

## The policy is the page's policy, not a second implementation

`services/connection/policy.py` is a port of `web/engine.js`. A port that drifts would mean the page
and the alert disagree about whether you are going to miss your train, which is the one thing this
product cannot afford.

So the port is checked mechanically. `services/connection/tests/parity_export.mjs` replays the same
660 seeded update streams that `tests/robustness.mjs` runs, through the browser engine, and writes
down every alert tick and two full per-tick traces. `infra/tests/test_policy_parity.py` replays the
same streams through the Python port and compares:

```
node services/connection/tests/parity_export.mjs infra/tests/fixtures/policy_parity.json
python -m unittest tests.test_policy_parity      # 660 streams, 474 alerts, identical ticks
```

It fails if a single alert moves, if peak risk differs by more than 1e-9, or if a per-tick `eta`,
`sigma`, `confidence` or `p` drifts on the two full traces. That test found two real bugs while it
was being written: the reference generator's `cfg.start` is never applied, and JS `&` truncates a
product above 2^53 so an exact-integer LCG walks a different sequence. Both are reproduced rather
than "fixed", because matching the page is the requirement.

## Dedupe: the conditional write, not a `if` statement

An `if last_alert_at > now - 20` check is a race. Two ticks overlapping, or EventBridge retrying an
invocation, would both read the same old value and both send.

The claim is a DynamoDB conditional update instead:

```python
UpdateExpression="SET lastAlertAt = :now, lastAlertEta = :eta",
ConditionExpression="attribute_not_exists(lastAlertAt) OR lastAlertAt <= :cutoff"
```

Exactly one writer can win, and a loser gets `ConditionalCheckFailedException` and stops. The ledger
write has its own guard, `attribute_not_exists(alertId)` with the alert id set to the tick minute,
so a retry cannot append the same alert twice. If the SNS publish itself fails, the claim is
released (`REMOVE lastAlertAt`) and the invocation raises, so the retry can send it properly rather
than silently swallowing it.

## Reproduce it in two minutes

This is the whole thing, from a fresh clone, with nothing installed and no AWS account. It takes
about twenty seconds end to end.

```bash
git clone https://github.com/swayamsgit/fog-mode && cd fog-mode/infra
python3 -m venv .venv && . .venv/bin/activate
pip install -q -r requirements-dev.txt
python local/demo.py --pace 0.3     # --pace is only so it reads well on screen
```

It finishes with `OK: 3 alerts, 7 stale holds, every gate respected`, and the three alerts are
printed in full, each naming the next service: `Next services from KOTA: Golden Temple Mail 01:35,
Paschim Express 03:10, Swaraj Express 04:25.`

## Run it with no AWS account

```bash
cd infra
make install          # python deps + node deps
make demo             # the whole thing, end to end, in one process
```

`make demo` stands up DynamoDB, SNS and an SQS subscriber with [moto](https://github.com/getmoto/moto),
registers a journey through the real API handler, fires 80 one-minute ticks through the real
watcher, and prints the decision on every tick. Alerts go through the real SNS API and are read back
off the queue, so "the alert was sent" is a delivered message, not a log line. It exits non-zero if
a gate is violated.

Expected shape of the output (this is the actual run):

```
journey 1fc9c188ab72: change at Kota is 9 min, deadline 76 min after the start
 min   feed    eta   sig  conf      p  decision
   4      8     20   4.8  100%    43%  hold: risk
  24      -     37  16.7   50%    88%  ALERT
  27      -     36  19.2   44%    83%  hold: confidence
  69     38     38   2.7  100%   100%  hold: time to act
ledger entries: 3  |  SNS messages on the queue: 3
OK: 3 alerts, 7 stale holds, every gate respected
```

That one run shows the whole policy: an early hold on risk, an alert, the confidence gate closing
when the feed goes quiet, the dedupe window holding, and the time-to-act gate closing near the end.

The rest:

```bash
make test             # 19 tests: parity, watcher, API
make synth            # render the CloudFormation, no account, no deploy
make serve            # the watch API on :8080, needs a DynamoDB (see below)
```

To run the HTTP API against a local DynamoDB:

```bash
docker run -d -p 8000:8000 amazon/dynamodb-local        # or: python -m moto.server -p 8000
python infra/local/create_tables.py --endpoint http://localhost:8000
DYNAMODB_ENDPOINT=http://localhost:8000 python infra/local/serve.py --port 8080

curl -s localhost:8080/journeys -d '{"station":"KOTA","fromPf":3,"toPf":1,
  "leg1Service":"RAJ","leg2Service":"GTM","leg1Arr":"01:05","leg2Dep":"01:35"}'
# {"journeyId":"...","changeMinutes":9,"deadline":...,"policy":{...}}

python infra/local/tick.py            # fire one EventBridge tick by hand
curl -s localhost:8080/journeys/<id>  # the decision, gate by gate, and the ledger
```

`FOGMODE_NOW` (epoch minutes) pins the clock, so a demo replays the same way twice. It is a test
seam, not production behaviour.

## Run it in emulators, if you have Docker

```bash
docker compose -f infra/local/docker-compose.yml up -d      # LocalStack + DynamoDB Local + scripted feed
python infra/local/create_tables.py --endpoint http://localhost:4566
npx cdklocal deploy                                          # npm i -g aws-cdk-local
```

## Deploy it for real

There is no AWS account behind this project and no card was used, so **nothing here has been
deployed**. The stack is ordinary CDK and should deploy as-is:

```bash
cd infra && npm install
npx cdk bootstrap
npx cdk deploy -c alertEmail=you@example.com -c FOGMODE_FEED_URL=https://your-feed.example/status
```

`cdk synth` is proven (see below). `cdk deploy` is not, for the obvious reason.

## What is proven here, and what is not

| Claim | Status |
| --- | --- |
| Policy parity with `web/engine.js` over 660 streams | **Proven.** `make parity`, zero divergences. |
| The full path: API → DynamoDB → tick → policy → conditional dedupe → SNS → delivered message | **Proven** in one process with moto. `make demo`. |
| DynamoDB access patterns: GSI query, TTL, conditional write, ledger query | **Proven** against the DynamoDB API. |
| `cdk synth` renders the whole stack, with Python dependencies bundled into the Lambda asset | **Proven.** 2 tables, 1 rule, 1 topic, 4 routes, 2 functions, bundled `aws_lambda_powertools`. |
| `cdk deploy` to a real account | **Not proven.** No account, no card. |
| LocalStack + `cdklocal deploy` | **Not proven here.** Docker is not available in the environment this was built in. The compose file is standard and the handler code is emulator-agnostic. |
| A real railway running-status feed | **Not proven, and not claimed.** The feed is a seam (`FEED_URL`); locally it is a script. |
| SNS to a real phone number | **Not proven.** SMS to +91 needs an origination identity approved in an AWS account. Email subscriptions need only an address. |

## Two things that were broken and are now fixed

1. **Lambda code assets did not install `requirements.txt`.** `lambda.Code.fromAsset` copies the
   directory as-is, and the Python runtime does not ship `aws_lambda_powertools`, so a deployed
   function would have failed on import the first time it ran. `infra/lib/fogmode-stack.ts` now
   bundles with local `pip` (and falls back to the SAM build image when Docker is available). The
   synthesized asset contains `aws_lambda_powertools/` — that is checked, not assumed.
2. **`local/invoke.sh` sent only `rawQueryString`.** The Powertools HTTP resolver reads
   `queryStringParameters`, so the documented local invocation returned `400 from and to must be
   'lat,lng'`. Both are now set, and `infra/local/invoke.py` builds a correct API Gateway v2 event.

## Cost

Everything sits inside the always-free tier. One tick a minute is 43,200 invocations a month
against 1M free Lambda requests; at 512 MB and well under a second per tick that is roughly 11,000
GB-seconds against 400,000 free. EventBridge allows 14M events a month. Two on-demand DynamoDB
tables with TTL, and a handful of SNS publishes. At demo scale the bill is zero.

## Files

```
services/connection/policy.py      the ported policy: estimate, pMiss, decide, changeTime, nextServices
services/connection/feed.py        the running-status feed seam (FEED_URL)
services/connection/watcher.py     the EventBridge tick: evaluate, dedupe, publish
services/connection/api.py         POST /journeys, GET /journeys/{id}, DELETE /journeys/{id}
services/connection/tests/         parity_export.mjs, the fixture generator
infra/lib/fogmode-stack.ts         EventBridge, 2 Lambdas, 2 tables, SNS, HTTP API, S3 + CloudFront
infra/local/demo.py                the whole stack, in one process, no account
infra/local/serve.py               the watch API as a real HTTP server
infra/local/feed.py                a scripted feed to poll
infra/local/create_tables.py       tables + GSI + TTL at any DynamoDB endpoint
infra/local/invoke.py              API Gateway v2 events for either handler
infra/local/docker-compose.yml     LocalStack, DynamoDB Local, the scripted feed
infra/tests/                       parity, watcher, API
```

`services/risk_api/` and `services/advisor/` are the earlier corridor-fog prototype (route scoring
against Open-Meteo). They are kept for the record and are not part of this stack.
