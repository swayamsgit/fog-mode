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
  if (!st) return 10;
  const gap = Math.abs(fromPf - toPf);
  if (gap === 0) return Math.round(st.change * 0.25);
  const crossing = fromPf <= 3 && toPf >= 4 ? 1 : 0; // island block to the far side
  const perPlatform = st.change * 0.18;
  return Math.round(st.change + perPlatform * (gap - 1) + crossing * st.change * 0.35);
}

// ---------------------------------------------------------------- the feed simulator
// A delay process plus a patchy update stream. `gapAt` makes updates stop for a window, which
// is the case the alert policy has to survive.
export function makeFeed(scenario) {
  const base = { delay: 0, trend: 0, lastUpdate: null, updates: [], tick: 0 };
  const cfg = {
    comfortable: { start: 1, drift: 0, noise: 0.15, jump: 0.0, every: [3, 6], gapAt: null },
    tight: { start: 18, drift: 0.05, noise: 1.0, jump: 0.02, every: [3, 6], gapAt: null },
    patchy: { start: 12, drift: 0.06, noise: 1.4, jump: 0.02, every: [4, 8], gapAt: [30, 60] },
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
      state.lastUpdate = { at: state.tick, delay: Math.round(state.delay * 10) / 10 };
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
  const sched = journey.leg1Arr;
  if (!feed.lastUpdate) {
    return { eta: sched + 6, sigma: 26, staleMin: 99, confidence: 0.1, updates: 0 };
  }
  const stale = feed.tick - feed.lastUpdate.at;
  const remaining = clamp((journey.leg1Arr - feed.tick) / 60, 0, 1); // how much of leg one is left
  const minutesLeft = Math.max(0, journey.leg1Arr - feed.tick);
  const projected = clamp(feed.lastUpdate.delay + feed.trend * minutesLeft, 0, feed.lastUpdate.delay + 12);
  const dispersion = feed.updates.length > 1
    ? Math.max(...feed.updates.slice(-5).map((u) => Math.abs(u.delay - feed.lastUpdate.delay)))
    : 2;
  const sigma = clamp(2.5 + stale * 0.85 + dispersion * 0.45, 2.5, 30);
  const confidence = clamp(1 / (1 + stale / 12), 0.05, 1);
  return {
    eta: sched + projected,
    sigma,
    staleMin: stale,
    confidence,
    updates: feed.updates.length,
    projectedDelay: projected,
  };
}

export function pMiss(eta, sigma, deadline) {
  // normal CDF without a stats dependency
  const z = (deadline - eta) / sigma;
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

export function decide({ p, eta, sigma, deadline, now, confidence, streak, lastAlertAt }) {
  const minutesToDeadline = deadline - now;
  const reasons = [];
  // ordered by what a person actually needs to hear first
  if (confidence < POLICY.minConfidence) reasons.push(`data too stale to alarm on: confidence ${(confidence * 100).toFixed(0)}%`);
  if (lastAlertAt !== null && now - lastAlertAt < POLICY.dedupeMinutes) reasons.push(`already alerted ${Math.round(now - lastAlertAt)} min ago`);
  if (p < POLICY.riskThreshold) reasons.push(`risk ${(p * 100).toFixed(0)}% under the ${Math.round(POLICY.riskThreshold * 100)}% threshold`);
  if (minutesToDeadline < POLICY.minActionMinutes) reasons.push(`only ${Math.round(Math.max(0, minutesToDeadline))} min to act`);
  if (streak < POLICY.sustainedTicks) reasons.push('first reading, waiting for the next one');

  const gates = [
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
