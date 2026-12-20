# Fog Mode

Two trains, one connection, and a system that has to decide when to interrupt you.

**Live demo: [fog-mode.pages.dev](https://fog-mode.pages.dev)**

![Fog Mode, connection risk](docs/screenshot-connection.png)

You enter both legs of a journey. Fog Mode watches the first leg's running status, works out how long the change actually takes at your interchange, and decides whether the connection is at risk — and when an alert is worth sending while the updates are patchy.

## The hard part, and where it lives

A delay threshold is the wrong answer, because a delay number is only as good as the last update, and the update stream is the thing that fails. This is the part the product is built around, and it is all on the page.

**Arrival is a distribution, not a number.** `engine.js` estimates the arrival at the interchange as a normal distribution whose mean is the last reported delay projected to the arrival time, and whose sigma is *not* constant:

```
sigma = clamp(2.5 + staleness_minutes * 0.85 + recent_update_dispersion * 0.45, 2.5, 30)
```

Stale data widens the distribution. Jumpy updates widen it. A fresh, steady feed narrows it.

**The change is not a constant either.** `changeTime(station, fromPlatform, toPlatform)` is the station's own walk time, plus a per-platform penalty, plus a footbridge penalty when the change crosses the island block. At Kota, platform 3 to 1 is 9 minutes; the same station platform 1 to 1 is 2.

**The decision is a policy with five gates**, and every gate is shown with its live value on the page:

| Gate | Rule | Why |
| --- | --- | --- |
| Risk | `P(miss) >= 0.55` | below that it is noise, not news |
| Actionable | `>= 12 min` before you must be on the platform | an alert you cannot act on is just anxiety |
| Trust | `confidence >= 0.45`, where `confidence = 1 / (1 + staleness / 12)` | if the data is stale, the honest answer is "I do not know yet" |
| Sustained | risk above threshold for 2 consecutive evaluations | one reading is not a trend |
| Dedupe | no alert for the same journey within 20 minutes | three alerts for one risk is worse than none |

When any gate fails, the page says which one and why, in the decision log, with the numbers that were in front of the system at that moment.

## What the demo shows

Three scenarios replay the same journey against a deliberately degraded feed:

- **On time** — small delays, regular updates, no alert. The system stays quiet.
- **Running late** — delay builds, the distribution crosses the deadline, one alert fires with 20+ minutes to act, and the next three services from the interchange are named.
- **Patchy updates** — updates stop for half an hour. Risk climbs but confidence collapses, so the system holds its tongue and says why. When the feed returns, it fires once.

There is also a **Cut updates 15 min** button, so a judge can starve the feed at any moment and watch the policy change its mind.

## What is real, and what is simulated

- **Simulated: the running-status feed.** There is no free live Indian Railways running-status API. The feed here is a delay process with a patchy update stream, and the product says so in the header chip, in the footer, and in this file. No live railway data is claimed anywhere.
- **Simulated: the timetable.** Train names and station codes are real services on the Mumbai–Delhi corridor; the times are sample timetable data, not an authoritative timetable.
- **Real: the model and the policy.** The estimator, the platform-change model, the probability, the five gates and the dedupe are the actual decision path the product uses. Nothing on the page is a picture of a decision; it is the decision.
- **Real: the interchange geography.** Kota, Vadodara, Ratlam, Mathura and New Delhi, with platform counts that set the walk times.

## Does it hold up? The numbers

`tests/robustness.mjs` drives the real decision path, not a mock of it, over **660 generated update streams** of 150 ticks each, across eleven families of bad feed: no update at all, long gaps and stale stamps, out-of-order arrivals, nonsense values, timestamps in the future, a delay that jumps and recovers, a feed flapping around the threshold, an unknown platform, a cancelled first leg, zero slack, and a journey whose times are already in the past.

| | |
| --- | --- |
| Streams | 660 |
| Alerts fired | 474 |
| Alerts under a gate | 0 |
| Double alerts inside dedupe | 0 |
| NaN in arrival, sigma or probability | 0 |
| Crashes or thrown errors | 0 |

Every alert passed all five gates first: risk over 55%, more than 12 minutes left to act, confidence over 45%, risk sustained for two ticks, and nothing inside the 20 minute dedupe window. Full per-family table in [`docs/robustness.md`](docs/robustness.md); run it with `node tests/robustness.mjs`.

The unflattering part, kept in the table rather than smoothed out: a flapping feed produces about 2.5 alerts per run and a zero-slack journey about 2. Both are correctly at risk, but the alert rate is a product decision, and the dedupe window is the only thing standing between a user and a notification every twenty minutes on a bad night. Tuning that window against real data is the next real piece of work.

## Running it

```bash
python3 -m http.server 8080 --directory web
```

Open `localhost:8080`. No keys, no backend, no build step.

## AWS wiring

The page decides risk while the tab is open. The stack in `infra/`, `services/connection/` and `sam/` keeps deciding after it closes: an **EventBridge** rule ticks every minute, a **Lambda** evaluates every watched journey against the same policy the page runs, **DynamoDB** holds the journey and the alert ledger that makes dedupe work, and **SNS** sends the one alert worth sending.

`services/connection/policy.py` is a port of `web/engine.js`, not a second opinion: the same 660 seeded update streams run through both and every alert tick has to match, plus two full per-tick traces. Dedupe is a DynamoDB conditional write, so two concurrent ticks cannot both send.

**Read [`docs/aws.md`](docs/aws.md)** for the architecture, the local demo (`make demo` stands up DynamoDB, SNS and an SQS subscriber with no AWS account and reads real alerts off the queue) and the tests. That document is the entry point for the cloud half of this entry.

## Next

- Swap the simulator for a real feed the moment one is available: the estimator already takes `{lastUpdate: {at, delay}, updates[]}` and does not care where it comes from.
- Learn platform-change times per station from real transfer data instead of the current formula.
- Score alert quality offline: replay real delays and count how many alerts were useful, late, or noise.
