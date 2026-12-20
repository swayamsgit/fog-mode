# Fog Mode

Fog risk along a north India highway corridor, hour by hour, and the one departure that keeps you out of it.

**Live demo: [fog-mode.pages.dev](https://fog-mode.pages.dev)**

![Fog Mode, Delhi to Ludhiana at 20:00](docs/screenshot-corridor.png)

The screen is the corridor itself: the route is lit segment by segment with the risk at the hour you would reach it, the leave-by time sits over the terrain, and the strip along the bottom is the whole night in one frame. The share card has its own link, [fog-mode.pages.dev/#card](https://fog-mode.pages.dev/#card).

Every winter the Indo-Gangetic plain loses mornings to radiation fog. The warning a driver gets is one number for a whole district. Fog Mode scores the corridor instead: it takes your route, samples it every 15 km, and asks what the air is doing at the hour you would actually reach each point. The result is a route that goes red where the fog sits, and a leave-by time that keeps you out of it.

## What it does

- **Corridor, not district.** The route is sampled at 23 points. Each point is scored at its own arrival time, so a 6 am departure is scored against 6 am conditions at km 20 and 9 am conditions at km 300.
- **Leave-by.** One line: leave at 09:00 and exposure drops from 77% to 0%.
- **Corridor strip.** Kilometres down the y axis, hours across the x axis, red where the fog sits. Click any hour to move the departure and the map repaints.
- **Bulletin vs corridor.** The same model collapsed to one grid point at the district centre, next to the corridor's worst point, with the gap in points. This is the argument the project makes: a single district number can read 3% while a stretch of the corridor reads 77%.
- **Share card.** Renders a 1080x1350 PNG of the night for a route, ready to send on WhatsApp.
- **Drivers on screen.** Dew point spread, wind and cloud at the worst point, plus an indicative visibility.

## How the risk is computed

Radiation fog forms when the ground cools the air to its dew point overnight under light wind and a clear sky. Fog Mode scores those four conditions at every sample point and every hour, each as a factor from 0 to 1, and multiplies them:

| Term | What it is | Shape |
| --- | --- | --- |
| Saturation | Dew point spread `T - Td` | logistic `1 / (1 + exp((spread - 1.5) / 0.75))`: 50% at 1.5 °C, ~88% at 0 °C, ~4% at 4 °C |
| Wind | 10 m wind, km/h | 0.8 below 1 km/h (calm gives dew, not deep fog), 1.0 from 1 to 8, then `1 - (w - 8) / 16`, floored at 0.04 as mixing breaks the layer up |
| Cloud | Total cloud cover, % | `(85 - cloud) / 85`, floored at 0.04; a clear sky lets the surface radiate |
| Night | Cooling accumulated since sunset | ramps 0 to 1 over the 5.5 hours after sunset, and burns off within 3 hours of sunrise |

`risk = 100 × (saturation × wind × cloud × night) ^ 0.8`

Drizzle under light wind wets the air and lifts the score (`raw × 1.25 + 0.04`, capped at 1). Bands: clear under 20, mist 20 to 40, fog 40 to 60, dense fog 60 to 80, severe above 80. Indicative visibility is Koschmieder-shaped, `1000 × exp(-0.05 × (risk - 25))` metres, floored at 30 m.

The model is deliberately transparent: no black box, no random number, every factor visible in the panel. `web/fog.js` and `services/risk_api/fog.py` are the same model in two languages, and `services/risk_api/tests/test_fog.py` pins both to identical outputs for the same inputs.

Data: [Open-Meteo](https://open-meteo.com) hourly forecast, no API key (temperature, dew point, humidity, 10 m wind, cloud, precipitation, sunrise and sunset). Routing: [OSRM](https://project-osrm.org) demo server. Basemap: Esri Dark Gray Canvas.

## Architecture

```
browser (static build, works with no backend)
  ├── fog.js          the risk model, client side
  ├── Open-Meteo      hourly forecast, 10 points per request
  └── OSRM            driving route

AWS stack (infra/, AWS CDK)
  ├── HTTP API        GET /risk    POST /advise
  ├── RiskApi         Lambda, Python 3.12, Lambda Powertools router + metrics + tracing
  │     └── DynamoDB  corridor score cache, TTL 900 s
  ├── Advisor         Lambda, Strands agent over the scored corridor
  └── S3 + CloudFront the same static build, served from AWS
```

### AWS tooling, and what each one actually does here

| Tool | Where | What it does |
| --- | --- | --- |
| **AWS CDK** (TypeScript) | `infra/` | Defines the whole stack: DynamoDB table with TTL, two Python Lambdas, HTTP API with two routes, S3 bucket, CloudFront distribution, bucket deployment. `npx cdk synth` produces a real template with a DynamoDB table, 2 Lambdas, API Gateway routes, CloudFront and IAM. |
| **Strands Agents** | `services/advisor/handler.py` | The travel advisor. A Strands `Agent` with one `@tool`, `corridor_brief`, which turns the scored corridor into the facts the advice is built from. Runs against Amazon Bedrock when `FOGMODE_MODEL=bedrock`; otherwise the same tool output is composed deterministically so the endpoint always answers. |
| **Lambda Powertools** | `services/risk_api/handler.py`, `services/advisor/handler.py` | `APIGatewayHttpResolver` for routing, `Logger` for structured logs, `Metrics` (cache hits and misses, corridors scored), `Tracer` on the handler and the upstream calls. |
| **DynamoDB** | `infra/lib/fogmode-stack.ts`, `local/docker-compose.yml` | Caches corridor scores per route and departure hour, TTL 900 s, so repeat viewers of the same route do not re-hit the forecast API. |
| **DynamoDB Local** | `local/docker-compose.yml` | The same table on your machine, with `DYNAMODB_ENDPOINT` pointed at it, so the cache path runs without an AWS account. |
| **Lambda Runtime Interface Emulator** | `services/*/Dockerfile` | The AWS base image ships RIE, so `docker compose up` gives you the real handler answering on port 9000 exactly as Lambda invokes it. |
| **AWS SAM CLI** | `sam/template.yaml` | The same two functions as a SAM template, for `sam local start-api` and `sam deploy` without CDK. |
| **LocalStack** | `local/docker-compose.yml` | DynamoDB, Lambda, API Gateway and S3 on localhost for `cdklocal deploy`, so the CDK stack can be applied with no AWS account. |

No AWS account was used to build this, so **nothing is deployed to real AWS** and nothing here is billed. What is real: the CDK stack synthesizes, the Lambda code runs locally against live forecast data, and the demo computes everything in your browser.

## Run it

**The demo, no backend.** Open the live link, or serve the static build:

```bash
python3 -m http.server 8080 --directory web
```

**The model tests.**

```bash
cd services/risk_api && python3 -m unittest discover -s tests -v
```

**The Lambda locally, with the cache.** Needs Docker.

```bash
cd local && docker compose up --build
./create_table.sh                 # table in DynamoDB Local
./invoke.sh                       # POST to the Lambda through RIE
```

**The whole stack on LocalStack.**

```bash
pip install aws-cdk-local aws-cdk-lib
cd infra && npx cdk synth
cdklocal bootstrap && cdklocal deploy
```

**The stack on real AWS.** `cd infra && npx cdk deploy` (needs an account, and a Bedrock model enabled for the advisor).

**SAM.**

```bash
cd sam && sam build && sam local start-api
```

## What is not finished

- **No official district-warning feed.** The "district" number in the comparison panel is this model collapsed to a single grid point at the corridor centre, not an IMD bulletin. It demonstrates the failure mode of a coarse warning honestly rather than claiming official data. Wiring a real bulletin feed is the next step.
- **Bedrock is wired but off.** The Strands agent is complete and its tool is real; there is no AWS account here to call a model, so the deployed advisor uses the deterministic writer. Set `FOGMODE_MODEL=bedrock` on a deployed stack to use it.
- **Fog is not verified against visibility observations.** The score is a physical proxy. Calibrating it against airport METAR visibility or a fog-detection product is the next piece of work.
- **Six corridors, all preset.** Delhi–Ludhiana, Delhi–Jaipur, Chandigarh–Delhi, Lucknow–Kanpur, Amritsar–Delhi and Delhi–Agra. Free-text origin and destination is not wired to the geocoder yet.

## Credits

Forecast data from [Open-Meteo](https://open-meteo.com) (CC BY 4.0). Routing from [OSRM](https://project-osrm.org). Basemap tiles by Esri. Built with help from Claude (Anthropic) for prototyping and ideation.

MIT licensed.
