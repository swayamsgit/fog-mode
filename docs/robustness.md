# Robustness: what the policy does when the feed is bad

`node tests/robustness.mjs` runs the real decision path — `estimate`, `pMiss`, `decide` — over generated update streams, 60 runs per family, 150 ticks per run, with a seeded generator so the numbers reproduce.

660 runs, 474 alerts, **zero invariant violations**:

| Family | Alerts | Blind ticks | Peak risk |
| --- | --- | --- | --- |
| clean feed | 0 | 0 | 18% |
| no updates at all | 0 | 9000 | 32% |
| gaps and stale timestamps | 63 | 0 | 100% |
| out of order and nonsense updates | 42 | 174 | 100% |
| timestamps in the future | 49 | 163 | 100% |
| delay jumps then recovers | 49 | 163 | 100% |
| flapping around the threshold | 151 | 120 | 100% |
| platform unknown | 0 | 0 | 36% |
| first leg cancelled | 0 | 0 | 18% |
| zero slack connection | 120 | 0 | 100% |
| journey already in the past | 0 | 0 | 18% |

The invariants checked on every single alert:

- never fires with `P(miss)` below the 55% threshold
- never fires with less than 12 minutes left to act
- never fires while confidence is below the 45% floor
- never fires twice inside the 20 minute dedupe window
- no `NaN` in the arrival, sigma, or probability, in any run, including the families built from nonsense input

## What each family is for

- **No updates at all**: the estimator returns `blind: true`, a wide sigma and confidence 0.05. Nothing fires. The page says the data is too stale to alarm on rather than guessing.
- **Out of order / nonsense**: updates with `NaN` delays, negative delays, or timestamps older than the last accepted one are dropped by `sanitiseUpdate`; a future timestamp is clamped to now and flagged with `skew`.
- **Jump then recover**: a delay that spikes and then comes back down. The projection is capped at the last reported delay plus 12 minutes, so one bad reading cannot invent a 40 minute delay.
- **Flapping**: the delay oscillates across the threshold every tick. The sustained gate and the dedupe window are what stop this becoming an alert storm; 151 alerts over 60 runs of 150 ticks is roughly one per run, which is the intended behaviour.
- **Platform unknown**: `changeTime` returns a conservative 1.6x the station's base walk time instead of zero, and the connection is judged against that.
- **Cancelled**: a gate named "service running" fails, so the policy never alerts on a train that is not coming.
- **Zero slack**: change time equals the buffer, so the risk saturates. Alerts still respect the time-to-act gate.
- **Journey in the past**: the time-to-act gate is negative, so nothing fires.

The numbers are not flattering everywhere: flapping and zero slack both produce alerts on most runs. That is correct — those journeys really are at risk — but it means the alert rate is a product decision, not just a correctness one, and the 20 minute dedupe is the only thing standing between a user and a notification every twenty minutes on a bad night.
