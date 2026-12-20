// Fog Mode — connection risk engine.
//
// Everything here is a model with its assumptions written down, because the hard part of this
// problem is not "is the train late", it is "when is an alert still worth sending when the
// updates are patchy". Nothing in this file talks to a railway API: the feed is a simulator,
// and the timetable is sample data. Both are labelled as such in the UI.

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------- sample timetable
// Station codes are real, the times are sample timetable data, not a live feed.
export const STATIONS = {
  BCT: { name: 'Mumbai Central', change: 9, platforms: 5 },
  BRC: { name: 'Vadodara', change: 7, platforms: 7 },
  RTM: { name: 'Ratlam', change: 6, platforms: 5 },
  KOTA: { name: 'Kota', change: 8, platforms: 6 },
  MTJ: { name: 'Mathura', change: 6, platforms: 5 },
  NDLS: { name: 'New Delhi', change: 11, platforms: 16 },
};

export const SERVICES = [
  { id: 'RAJ', name: 'Rajdhani Express', from: 'BCT', to: 'NDLS', dep: '17:00', stops: { BRC: '19:35', RTM: '22:40', KOTA: '01:05', MTJ: '04:20', NDLS: '06:10' } },
  { id: 'GTM', name: 'Golden Temple Mail', from: 'KOTA', to: 'NDLS', dep: '01:35', stops: { MTJ: '04:05', NDLS: '07:05' } },
  { id: 'PAS', name: 'Paschim Express', from: 'KOTA', to: 'NDLS', dep: '03:10', stops: { MTJ: '05:40', NDLS: '08:35' } },
  { id: 'SWR', name: 'Swaraj Express', from: 'KOTA', to: 'NDLS', dep: '04:25', stops: { MTJ: '06:50', NDLS: '09:40' } },
  { id: 'MLW', name: 'Malwa Express', from: 'KOTA', to: 'NDLS', dep: '06:15', stops: { MTJ: '08:45', NDLS: '11:50' } },
];

const mins = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};
const hhmm = (t) => {
  const m = ((Math.round(t) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
export { hhmm, mins };

// ---------------------------------------------------------------- platform change time
// Changing platforms is not a constant. It is the station's own walk time plus a penalty for
// the platform pair: same platform costs nothing, a footbridge crossing costs the most.
export function changeTime(stationCode, fromPf, toPf) {
  const st = STATIONS[stationCode];
  if (!st) return 12;
  // an unknown platform is not a zero change: assume the worst pair and say so
  if (!Number.isFinite(+fromPf) || !Number.isFinite(+toPf) || +fromPf < 1 || +toPf < 1) {
    return Math.round(st.change * 1.6);
  }
  const gap = Math.abs(fromPf - toPf);
  if (gap === 0) return Math.round(st.change * 0.25);
  const crossing = fromPf <= 3 && toPf >= 4 ? 1 : 0; // island block to the far side
  const perPlatform = st.change * 0.18;
  return Math.round(st.change + perPlatform * (gap - 1) + crossing * st.change * 0.35);
}

// ---------------------------------------------------------------- the feed simulator
// A delay process plus a patchy update stream. `gapAt` makes updates stop for a window, which
// is the case the alert policy has to survive.
const finite = (x, d = 0) => (Number.isFinite(x) ? x : d);

// An update is only usable if it has a delay and a timestamp that is not in the future.
// Out-of-order and nonsense updates are dropped; a future stamp is clamped and flagged.
export function sanitiseUpdate(u, tick) {
  if (!u || !Number.isFinite(u.delay) || !Number.isFinite(u.at)) return null;
  if (u.delay < 0 || u.delay > 720) return null;
  if (u.at > tick) return { delay: u.delay, at: tick, skew: u.at - tick };
  return { delay: u.delay, at: u.at, skew: 0 };
}

export function makeFeed(scenario) {
  const base = { delay: 0, trend: 0, lastUpdate: null, updates: [], tick: 0 };
  const cfg = {
    comfortable: { start: 1, drift: 0, noise: 0.15, jump: 0.0, every: [3, 6], gapAt: null },
    tight: { start: 18, drift: 0.05, noise: 1.0, jump: 0.02, every: [3, 6], gapAt: null },
    patchy: { start: 12, drift: 0.06, noise: 1.4, jump: 0.02, every: [4, 8], gapAt: [30, 60] },
    garbage: { start: 14, drift: 0.04, noise: 1.0, jump: 0.03, every: [5, 12], gapAt: [20, 34], garbage: true },
  }[scenario] || {};

  let next = 0;
  const state = { ...base, cfg };

  state.cut = (minutes = 15) => { state.gapUntil = state.tick + minutes; };

  state.step = () => {
    state.tick += 1;
    // the train keeps moving whether or not anyone is watching it
    // a late train mostly gets later: small drift, occasional jumps, no fantasy recoveries
    state.delay += cfg.drift + Math.max(0, (Math.random() - 0.55) * cfg.noise) + (Math.random() < cfg.jump ? 1 + Math.random() * 2 : 0);
    const forced = state.gapUntil && state.tick <= state.gapUntil;
    const inGap = forced || (cfg.gapAt && state.tick >= cfg.gapAt[0] && state.tick <= cfg.gapAt[1]);
    if (!inGap && state.tick >= next) {
      const raw = { at: state.tick, delay: Math.round(state.delay * 10) / 10 };
      if (cfg.garbage) {
        // out-of-order, future-stamped and plain nonsense updates, the way a bad feed behaves
        const roll = Math.random();
        if (roll < 0.25) raw.at = state.tick - 6 - Math.random() * 10;      // stale re-delivery
        else if (roll < 0.4) raw.at = state.tick + 5 + Math.random() * 20;  // timestamp in the future
        else if (roll < 0.5) raw.delay = NaN;                               // missing value
        else if (roll < 0.58) raw.delay = -12;                              // impossible
      }
      const clean = sanitiseUpdate(raw, state.tick);
      if (!clean) { next = state.tick + cfg.every[0] + Math.random() * (cfg.every[1] - cfg.every[0]); return state; }
      if (state.lastUpdate && clean.at < state.lastUpdate.at) {             // older than what we have: drop
        next = state.tick + cfg.every[0] + Math.random() * (cfg.every[1] - cfg.every[0]);
        return state;
      }
      state.lastUpdate = { at: clean.at, delay: clean.delay };
      state.updates.push({ ...state.lastUpdate });
      const recent = state.updates.slice(-4);
      state.trend = recent.length > 1
        ? clamp((recent[recent.length - 1].delay - recent[0].delay) / (recent.length - 1), 0, 0.35)
        : 0;
      next = state.tick + cfg.every[0] + Math.random() * (cfg.every[1] - cfg.every[0]);
    }
    return state;
  };

  return state;
}

// ---------------------------------------------------------------- the estimate
// Arrival is modelled as a normal distribution around the projected arrival. Sigma is not a
// constant: it grows with the age of the last update, with how jumpy the recent updates have
// been, and it never drops below the timetable's own resolution.
export function estimate(feed, journey) {
  const sched = finite(journey.leg1Arr, 0);
  if (!feed || !feed.lastUpdate) {
    // never heard anything: say so with a wide range rather than a confident guess
    return { eta: sched + 8, sigma: 28, staleMin: 999, confidence: 0.05, updates: 0, blind: true };
  }
  const stale = Math.max(0, feed.tick - feed.lastUpdate.at);
  const remaining = clamp((journey.leg1Arr - feed.tick) / 60, 0, 1); // how much of leg one is left
  const minutesLeft = Math.max(0, journey.leg1Arr - feed.tick);
  const projected = clamp(feed.lastUpdate.delay + feed.trend * minutesLeft, 0, feed.lastUpdate.delay + 12);
  const dispersion = feed.updates.length > 1
    ? Math.max(...feed.updates.slice(-5).map((u) => Math.abs(u.delay - feed.lastUpdate.delay)))
    : 2;
  const sigma = clamp(finite(2.5 + stale * 0.85 + dispersion * 0.45, 12), 2.5, 30);
  const confidence = clamp(finite(1 / (1 + stale / 12), 0.05), 0.05, 1);
  return {
    eta: sched + finite(projected, 8),
    sigma,
    staleMin: stale,
    confidence,
    updates: feed.updates.length,
    projectedDelay: projected,
  };
}

export function pMiss(eta, sigma, deadline) {
  // normal CDF without a stats dependency
  if (!Number.isFinite(eta) || !Number.isFinite(deadline)) return 0.5;
  const s = Number.isFinite(sigma) && sigma > 0.1 ? sigma : 0.1;
  const z = (deadline - eta) / s;
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  const cdf = z > 0 ? 1 - p : p;
  return clamp(1 - cdf, 0, 1);
}

// ---------------------------------------------------------------- the alert policy
// This is the part the brief calls the hard part. An alert fires only when all of these hold:
//   1. the connection is probably gone          P(miss) >= 0.55
//   2. there is still time to act on it         minutes to the decision point >= 12
//   3. the data is good enough to trust         confidence >= 0.45
//   4. the risk is not a single noisy sample    sustained for 2 consecutive evaluations
//   5. we have not already said it recently     no alert for this journey in the last 20 min
// Otherwise it explains why it held, and that explanation is the thing the page shows.
export const POLICY = {
  riskThreshold: 0.55,
  minActionMinutes: 12,
  minConfidence: 0.45,
  sustainedTicks: 2,
  dedupeMinutes: 20,
};

export function decide({ p, eta, sigma, deadline, now, confidence, streak, lastAlertAt, cancelled = false }) {
  const minutesToDeadline = finite(deadline, 0) - finite(now, 0);
  const reasons = [];
  // ordered by what a person actually needs to hear first
  if (cancelled) reasons.unshift('the first leg is cancelled, so there is no connection to save');
  if (confidence < POLICY.minConfidence) reasons.push(`data too stale to alarm on: confidence ${(confidence * 100).toFixed(0)}%`);
  if (lastAlertAt !== null && now - lastAlertAt < POLICY.dedupeMinutes) reasons.push(`already alerted ${Math.round(now - lastAlertAt)} min ago`);
  if (p < POLICY.riskThreshold) reasons.push(`risk ${(p * 100).toFixed(0)}% under the ${Math.round(POLICY.riskThreshold * 100)}% threshold`);
  if (minutesToDeadline < POLICY.minActionMinutes) reasons.push(`only ${Math.round(Math.max(0, minutesToDeadline))} min to act`);
  if (streak < POLICY.sustainedTicks) reasons.push('first reading, waiting for the next one');

  const gates = [
    { k: 'service running', ok: !cancelled, v: cancelled ? 'cancelled' : 'running' },
    { k: 'risk', ok: p >= POLICY.riskThreshold, v: `${(p * 100).toFixed(0)}% / ${Math.round(POLICY.riskThreshold * 100)}%` },
    { k: 'time to act', ok: minutesToDeadline >= POLICY.minActionMinutes, v: `${Math.round(Math.max(0, minutesToDeadline))} / ${POLICY.minActionMinutes} min` },
    { k: 'confidence', ok: confidence >= POLICY.minConfidence, v: `${(confidence * 100).toFixed(0)}% / ${Math.round(POLICY.minConfidence * 100)}%` },
    { k: 'sustained', ok: streak >= POLICY.sustainedTicks, v: `${streak} / ${POLICY.sustainedTicks} reads` },
    { k: 'dedupe', ok: !(lastAlertAt !== null && now - lastAlertAt < POLICY.dedupeMinutes), v: lastAlertAt === null ? 'no alert yet' : `${Math.round(now - lastAlertAt)} min ago` },
  ];
  const alert = gates.every((g) => g.ok);
  let level = 'clear';
  if (p >= 0.75) level = 'gone';
  else if (p >= 0.45) level = 'risk';
  else if (p >= 0.2) level = 'watch';

  return {
    alert,
    gates,
    level,
    reasons: alert ? ['connection is probably gone, you can still act'] : reasons,
    minutesToDeadline,
    eta, sigma, deadline,
  };
}

// ---------------------------------------------------------------- next services
export function nextServices(leg2Dep, count = 3) {
  return SERVICES
    .filter((s) => s.from === 'KOTA' && mins(s.dep) > leg2Dep)
    .sort((a, b) => mins(a.dep) - mins(b.dep))
    .slice(0, count);
}
