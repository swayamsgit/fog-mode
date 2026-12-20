// Robustness suite for the alert policy.
// Runs the decision path over generated update streams, including deliberately broken ones,
// and checks the invariants the page claims. Run: node tests/robustness.mjs
import { makeFeed, estimate, pMiss, decide, changeTime, POLICY, mins } from '../web/engine.js';

const T = (s) => { const v = mins(s); return v < 720 ? v + 1440 : v; };
const JOURNEY = { leg1Arr: T('01:05'), leg2Dep: T('01:35') };
const RUNS = 60, TICKS = 150;

let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const savedRandom = Math.random;
const useSeed = (s) => { seed = s; Math.random = rnd; };

const families = {
  clean: 'comfortable',
  'no updates at all': 'none',
  'gaps and stale timestamps': 'patchy',
  'out of order and nonsense': 'garbage',
  'future timestamps': 'future',
  'jump then recover': 'recover',
  'flapping around the threshold': 'flap',
  'unknown platform': 'comfortable',
  'cancelled first leg': 'comfortable',
  'zero slack connection': 'comfortable',
  'journey already in the past': 'comfortable',
};

function run(family) {
  const kind = families[family];
  const cancelled = family === 'cancelled first leg';
  const pf1 = family === 'unknown platform' ? null : 3;
  const pf2 = family === 'unknown platform' ? null : 1;
  const change = changeTime('KOTA', pf1, pf2);
  const leg2Dep = family === 'zero slack connection' ? JOURNEY.leg1Arr + change : JOURNEY.leg2Dep;
  const deadline = leg2Dep - change;
  const startNow = family === 'journey already in the past' ? leg2Dep + 30 : JOURNEY.leg1Arr - 55;

  const feedKind = kind === 'none' ? 'comfortable'
    : (kind === 'future' || kind === 'recover' || kind === 'flap') ? 'garbage'
    : kind;
  const feed = makeFeed(feedKind);
  if (kind === 'none') feed.step = () => { feed.tick += 1; return feed; };
  if (kind === 'recover') {
    const step = feed.step;
    feed.step = () => { step(); if (feed.tick > 40 && feed.delay > 20) feed.delay -= 1.5; return feed; };
  }
  if (kind === 'flap') {
    const step = feed.step;
    feed.step = () => { step(); if (feed.lastUpdate) feed.lastUpdate.delay = 18 + (feed.tick % 2 ? 6 : -6); return feed; };
  }

  let now = startNow, streak = 0, lastAlertAt = null;
  const alerts = [];
  let worstP = 0, blindTicks = 0, sawNaN = false;

  for (let i = 0; i < TICKS; i++) {
    feed.step();
    now += 1;
    const est = estimate(feed, JOURNEY);
    const p = pMiss(est.eta, est.sigma, deadline);
    if (!Number.isFinite(p) || !Number.isFinite(est.eta) || !Number.isFinite(est.sigma)) sawNaN = true;
    if (est.blind) blindTicks++;
    worstP = Math.max(worstP, Number.isFinite(p) ? p : 0);
    streak = p >= POLICY.riskThreshold ? streak + 1 : 0;
    const d = decide({ p, eta: est.eta, sigma: est.sigma, deadline, now, confidence: est.confidence, streak, lastAlertAt, cancelled });
    if (d.alert) { alerts.push({ at: now, p, confidence: est.confidence, minutes: d.minutesToDeadline }); lastAlertAt = now; }
  }
  return { alerts, worstP, blindTicks, sawNaN };
}

const rows = [];
const violations = [];
let totalAlerts = 0, totalRuns = 0;

for (const family of Object.keys(families)) {
  let alertsHere = 0, blind = 0, nan = 0, worst = 0;
  for (let r = 0; r < RUNS; r++) {
    useSeed(1000 + r * 7 + family.length);
    const out = run(family);
    totalRuns++;
    alertsHere += out.alerts.length;
    totalAlerts += out.alerts.length;
    blind += out.blindTicks;
    if (out.sawNaN) nan++;
    worst = Math.max(worst, out.worstP);
    for (const a of out.alerts) {
      if (a.confidence < POLICY.minConfidence) violations.push(`${family}: alert at ${a.confidence.toFixed(2)} confidence`);
      if (a.minutes < POLICY.minActionMinutes) violations.push(`${family}: alert with ${a.minutes.toFixed(1)} min to act`);
      if (a.p < POLICY.riskThreshold) violations.push(`${family}: alert at ${(a.p * 100).toFixed(0)}% risk`);
    }
    for (let i = 1; i < out.alerts.length; i++) {
      if (out.alerts[i].at - out.alerts[i - 1].at < POLICY.dedupeMinutes) violations.push(`${family}: double alert ${out.alerts[i].at - out.alerts[i - 1].at} min apart`);
    }
  }
  rows.push({ family, alerts: alertsHere, blind, nan, worst });
}
Math.random = savedRandom;

console.log('family'.padEnd(34), 'alerts', 'blind ticks', 'NaN runs', 'peak risk');
for (const r of rows) {
  console.log(r.family.padEnd(34), String(r.alerts).padStart(6), String(r.blind).padStart(11), String(r.nan).padStart(8), `${(r.worst * 100).toFixed(0)}%`.padStart(9));
}
console.log(`\n${totalRuns} runs, ${TICKS} ticks each, ${totalAlerts} alerts total`);
console.log(violations.length === 0 ? 'no invariant violations' : `VIOLATIONS:\n${[...new Set(violations)].join('\n')}`);
process.exit(violations.length === 0 ? 0 : 1);
