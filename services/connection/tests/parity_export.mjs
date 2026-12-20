// Exports what the browser engine decides over the same seeded streams robustness.mjs runs,
// so the Python port can be checked against it. Writes JSON to the path given as argv[2].
import { writeFileSync } from 'node:fs';
import { makeFeed, estimate, pMiss, decide, changeTime, POLICY, mins } from '../../../web/engine.js';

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

function run(family, trace) {
  const kind = families[family];
  const cancelled = family === 'cancelled first leg';
  const pf1 = family === 'unknown platform' ? null : 3;
  const pf2 = family === 'unknown platform' ? null : 1;
  const change = changeTime('KOTA', pf1, pf2);
  const leg2Dep = family === 'zero slack connection' ? JOURNEY.leg1Arr + change : JOURNEY.leg2Dep;
  const deadline = leg2Dep - change;
  const startNow = family === 'journey already in the past' ? leg2Dep + 30 : JOURNEY.leg1Arr - 55;

  const feedKind = kind === 'none' ? 'comfortable'
    : (kind === 'future' || kind === 'recover' || kind === 'flap') ? 'garbage' : kind;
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
  const rows = [];
  let worstP = 0, blindTicks = 0;

  for (let i = 0; i < TICKS; i++) {
    feed.step();
    now += 1;
    const est = estimate(feed, JOURNEY);
    const p = pMiss(est.eta, est.sigma, deadline);
    if (est.blind) blindTicks++;
    worstP = Math.max(worstP, Number.isFinite(p) ? p : 0);
    streak = p >= POLICY.riskThreshold ? streak + 1 : 0;
    const d = decide({ p, eta: est.eta, sigma: est.sigma, deadline, now, confidence: est.confidence, streak, lastAlertAt, cancelled });
    if (d.alert) { alerts.push(now); lastAlertAt = now; }
    if (trace) rows.push({ i, tick: feed.tick, eta: est.eta, sigma: est.sigma, confidence: est.confidence, p, alert: d.alert, level: d.level, minutesToDeadline: d.minutesToDeadline });
  }
  return { alerts, worstP, blindTicks, rows };
}

const out = { policy: POLICY, journey: JOURNEY, runs: [], traces: {} };
for (const family of Object.keys(families)) {
  for (let r = 0; r < RUNS; r++) {
    const s = 1000 + r * 7 + family.length;
    useSeed(s);
    const res = run(family, false);
    out.runs.push({ family, seed: s, alerts: res.alerts, worstP: res.worstP, blindTicks: res.blindTicks });
  }
}
// Two full per-tick traces, for a readable diff when something drifts.
for (const [family, r] of [['gaps and stale timestamps', 0], ['out of order and nonsense', 3]]) {
  const s = 1000 + r * 7 + family.length;
  useSeed(s);
  out.traces[family] = run(family, true).rows;
}
Math.random = savedRandom;
writeFileSync(process.argv[2], JSON.stringify(out));
console.log('runs', out.runs.length, 'alerts', out.runs.reduce((a, b) => a + b.alerts.length, 0));
