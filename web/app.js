import {
  SERVICES, STATIONS, POLICY, hhmm, mins, changeTime, makeFeed, estimate, pMiss, decide, nextServices,
} from './engine.js';

const $ = (id) => document.getElementById(id);

// Times run past midnight, so everything is minutes from 12:00 and the clock wraps for display.
const T = (s) => { const v = mins(s); return v < 12 * 60 ? v + 1440 : v; };

const JOURNEY = {
  leg1: 'RAJ', leg2: 'GTM', station: 'KOTA',
  leg1Arr: T('01:05'), leg2Dep: T('01:35'),
  pf1: 3, pf2: 1,
};

const state = {
  scenario: 'tight', feed: null, now: 0, timer: null, running: false,
  lastAlertAt: null, streak: 0, log: [], alertShown: null, lastLevel: null, walking: null,
};

let changeMin = changeTime(JOURNEY.station, JOURNEY.pf1, JOURNEY.pf2);
let deadlineAt = JOURNEY.leg2Dep - changeMin;

const leg2 = () => SERVICES.find((x) => x.id === JOURNEY.leg2);
const run = () => SERVICES[0];
const fmtGap = (m) => {
  const h = Math.floor(m / 60), mm = Math.round(m % 60);
  return h ? `${h}h${mm ? ` ${mm}m` : ''}` : `${mm}m`;
};

/* ---------------------------------------------------------------- route geometry */
const runStart = T(run().dep);
const runEnd = T(run().stops.NDLS);
const runFrac = (t) => (Math.min(runEnd, Math.max(runStart, t)) - runStart) / (runEnd - runStart);

function buildRoute() {
  const ticks = $('ticks');
  ticks.innerHTML = '';
  const first = document.createElement('div');
  first.className = 'tick';
  first.style.left = '0%';
  first.innerHTML = `<span><i class="nm">${STATIONS[run().from].name}</i><i class="cd">${run().from}</i><b>${run().dep}</b></span>`;
  ticks.appendChild(first);
  Object.entries(run().stops).forEach(([code, time]) => {
    const el = document.createElement('div');
    el.className = 'tick' + (code === JOURNEY.station ? ' here' : '');
    el.style.left = `${runFrac(T(time)) * 100}%`;
    const nm = STATIONS[code] ? STATIONS[code].name : code;
    el.innerHTML = `<span><i class="nm">${nm}</i><i class="cd">${code}</i><b>${time}</b></span>`;
    ticks.appendChild(el);
  });
  $('train').innerHTML = '<span class="now">now</span>';
}

/* ---------------------------------------------------------------- clock */
function reset(scenario = state.scenario) {
  stop();
  state.scenario = scenario;
  state.feed = makeFeed(scenario);
  state.now = JOURNEY.leg1Arr - 55;
  state.lastAlertAt = null;
  state.streak = 0;
  state.log = [];
  state.alertShown = null;
  state.lastLevel = null;
  state.walking = null;
  $('alertTag').hidden = true;
  $('walk').classList.remove('on');
  $('walk').textContent = 'Start the walk';
  document.querySelectorAll('#scenarios button').forEach((b) => b.classList.toggle('on', b.dataset.sc === scenario));
  tick(true);
  start();
}

function replan() {
  JOURNEY.leg2 = $('fLeg2').value;
  JOURNEY.leg2Dep = T(leg2().dep);
  JOURNEY.pf1 = +$('fPf1').value;
  JOURNEY.pf2 = +$('fPf2').value;
  changeMin = changeTime(JOURNEY.station, JOURNEY.pf1, JOURNEY.pf2);
  deadlineAt = JOURNEY.leg2Dep - changeMin;
  reset(state.scenario);
}

function tick(silent = false) {
  const feed = state.feed.step();
  state.now += 1;

  let est = estimate(feed, JOURNEY);
  if (state.walking) {
    // off the train: the forecast is over, what is left is the walk you are doing
    const arrived = state.walking.startedAt + changeMin;
    const left = arrived - state.now;
    est = { eta: arrived, sigma: left > 0 ? 1.2 : 0.4, staleMin: 0, confidence: 1, updates: est.updates, walking: true, left };
  }
  const p = pMiss(est.eta, est.sigma, deadlineAt);
  state.streak = p >= POLICY.riskThreshold ? state.streak + 1 : 0;
  const d = decide({
    p, eta: est.eta, sigma: est.sigma, deadline: deadlineAt, now: state.now,
    confidence: est.confidence, streak: state.streak, lastAlertAt: state.lastAlertAt,
  });

  if (d.alert) {
    state.lastAlertAt = state.now;
    state.alertShown = { at: state.now, p, est, next: nextServices(mins(leg2().dep)) };
  }

  if (!silent) {
    const upd = feed.lastUpdate && feed.lastUpdate.at === feed.tick ? `+${feed.lastUpdate.delay.toFixed(0)}m` : 'no update';
    state.log.unshift({
      t: hhmm(state.now), upd, p, alert: d.alert,
      note: d.alert ? `alert · ${Math.round(d.minutesToDeadline)} min to act` : `${d.reasons[0]} · stale ${est.staleMin}m · conf ${Math.round(est.confidence * 100)}%`,
    });
    if (state.log.length > 60) state.log.pop();
  }

  render(est, p, d);
  if (state.now > JOURNEY.leg2Dep + 40) stop();
}

/* ---------------------------------------------------------------- render */
const LEVEL_COPY = {
  clear: 'You have time.',
  watch: 'Watch this one.',
  risk: 'Walk now, or sleep on the platform.',
  gone: 'The connection is gone. Here is what is left.',
};
const GATE_NAMES = { risk: 'Risk', 'time to act': 'Time to act', confidence: 'Confidence', sustained: 'Sustained', dedupe: 'Dedupe' };

function render(est, p, d) {
  const level = d.level;
  $('clock').textContent = hhmm(state.now);
  $('routeMeta').textContent = `${run().name} · ${STATIONS[JOURNEY.station].name}`;

  const arr = hhmm(est.eta);
  $('arrHH').textContent = arr.slice(0, 2);
  $('arrMM').textContent = `:${arr.slice(3)}`;
  $('big').classList.toggle('risk', level === 'risk' || level === 'gone');

  $('headline').textContent = state.walking
    ? (state.walking.startedAt + changeMin - state.now > 0 ? 'You are walking. Keep going.' : 'You are on the platform.')
    : LEVEL_COPY[level];

  const nxt = nextServices(mins(leg2().dep), 1);
  const consequence = nxt.length && (level === 'risk' || level === 'gone' || p >= POLICY.riskThreshold)
    ? ` If you miss it, <b>${nxt[0].name} ${nxt[0].dep}</b> gets you to Delhi at <b>${nxt[0].stops.NDLS}</b>.`
    : '';
  $('msg').innerHTML =
    `${run().name} reaches ${STATIONS[JOURNEY.station].name} at <b>${arr}</b> ± ${est.sigma.toFixed(0)} min. ` +
    `The change from platform ${JOURNEY.pf1} to ${JOURNEY.pf2} takes <b>${changeMin} min</b>, so you have to be on ${JOURNEY.pf2} by <b>${hhmm(deadlineAt)}</b>. ` +
    `${leg2().name} leaves at <b>${hhmm(JOURNEY.leg2Dep)}</b>.${consequence}`;

  $('whyLine').textContent = d.alert
    ? `alert sent at ${hhmm(state.lastAlertAt)} · ${Math.round(p * 100)}% miss · ${Math.round(d.minutesToDeadline)} min to act · confidence ${Math.round(est.confidence * 100)}%`
    : d.reasons.slice(0, 2).join(' · ');

  const running = d.gates.find((g) => g.k === 'service running');
  const delay = Number.isFinite(est.projectedDelay) ? Math.round(est.projectedDelay) : null;
  $('leg1').innerHTML = `<b>${run().name}</b> ` +
    (running && !running.ok ? '<span class="cancel">cancelled</span>'
      : delay === null ? '<span class="run">no update</span>' : `<span class="run">running +${delay} min</span>`) +
    ` · <span class="to">${leftLabel}</span>`;
  $('leg2').innerHTML = `<b>${leg2().name}</b> departs ${hhmm(JOURNEY.leg2Dep)}`;
  $('change').innerHTML = `change at <b>${STATIONS[JOURNEY.station].name}</b>, platform ${JOURNEY.pf1} → ${JOURNEY.pf2}, ${changeMin} min`;

  // where the train is: the clock minus how late it is. When the estimate shifts, the
  // position shifts with it, because both come out of the same number.
  const behind = Number.isFinite(est.projectedDelay) ? est.projectedDelay : 0;
  const posTime = state.now - behind;
  $('train').style.left = `${runFrac(posTime) * 100}%`;
  const toGo = Math.round(est.eta - state.now);
  const leftLabel = est.blind ? 'no position yet' : toGo > 0 ? `${toGo} min to ${STATIONS[JOURNEY.station].name}` : `at ${STATIONS[JOURNEY.station].name}`;

  $('gatesRow').innerHTML = d.gates
    .filter((g) => g.k !== 'service running')
    .map((g) => {
      const parts = String(g.v).split(' / ');
      const val = parts[0], thr = parts[1];
      const note = g.k === 'dedupe' ? `window ${POLICY.dedupeMinutes} min` : thr ? `gate ${thr}` : '';
      return `<div class="gate ${g.ok ? 'on' : ''}"><div class="n">${GATE_NAMES[g.k] || g.k}</div>` +
        `<div class="v">${val}</div><div class="t">${note}</div></div>`;
    }).join('');

  const t0 = JOURNEY.leg1Arr - 25, t1 = JOURNEY.leg2Dep + 35;
  const pos = (t) => Math.max(0, Math.min(100, ((t - t0) / (t1 - t0)) * 100));
  const lo = pos(est.eta - 3 * est.sigma), hi = pos(est.eta + 3 * est.sigma);
  const band = $('band');
  band.style.left = `${lo}%`;
  band.style.width = `${Math.max(0.6, hi - lo)}%`;
  band.style.opacity = level === 'clear' ? '0.45' : '1';
  $('nowMark').style.left = `${pos(state.now)}%`;
  $('depMark').style.left = `${pos(JOURNEY.leg2Dep)}%`;
  $('stripNote').textContent = `${Math.round(p * 100)}% of the arrival lands after the departure`;

  const hours = [];
  for (let i = 0; i <= 5; i++) hours.push(`<span>${hhmm(t0 + ((t1 - t0) * i) / 5)}</span>`);
  $('hours').innerHTML = hours.join('');

  const delhi = mins(leg2().stops.NDLS);
  const alts = nextServices(mins(leg2().dep), 3);
  $('footNext').innerHTML =
    `<span class="miss"><b>${leg2().name} ${hhmm(JOURNEY.leg2Dep)}</b></span>` +
    alts.map((s) => `<span><b>${s.name} ${s.dep}</b><i class="delta">Delhi ${s.stops.NDLS} · +${fmtGap(mins(s.stops.NDLS) - delhi)}</i></span>`).join('');

  if (state.alertShown) {
    $('alertTag').hidden = false;
    $('alertAt').textContent = hhmm(state.alertShown.at);
  } else {
    $('alertTag').hidden = true;
  }

  const quiet = est.staleMin >= 12 && !state.walking;
  $('banner').hidden = !quiet;
  if (quiet) {
    $('bannerText').textContent = est.staleMin >= 90
      ? 'nothing has come through for this train at all. The reading is a guess from the timetable, and the gates will not fire on it.'
      : `for ${est.staleMin} min. The reading below is provisional, and confidence is down to ${Math.round(est.confidence * 100)}%.`;
  }

  if (state.walking) {
    const left = Math.round(state.walking.startedAt + changeMin - state.now);
    $('walk').classList.add('on');
    $('walk').textContent = left > 0 ? (state.now > deadlineAt ? `Too late · ${left} min left` : `Walking · ${left} min left`) : 'On the platform';
  }

  $('log').innerHTML = state.log.slice(0, 26).map((l) =>
    `<li class="${l.alert ? 'alert' : ''}"><b>${l.t}</b><span class="u">${l.upd}</span>` +
    `<span>${Math.round(l.p * 100)}% · ${l.note}</span></li>`
  ).join('');
  $('logCount').textContent = `${state.log.length}`;

  if (state.lastLevel && state.lastLevel !== level) {
    const h = $('headline');
    if (h.animate) h.animate([{ opacity: .2, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 480, easing: 'cubic-bezier(.2,.7,.2,1)' });
  }
  state.lastLevel = level;
}

/* ---------------------------------------------------------------- controls */
function start() {
  if (state.timer) return;
  state.running = true;
  $('play').classList.add('on');
  $('play').textContent = 'Pause';
  state.timer = setInterval(() => tick(), 700);
}
function stop() {
  clearInterval(state.timer);
  state.timer = null;
  state.running = false;
  $('play').classList.remove('on');
  $('play').textContent = 'Run the clock';
}

document.querySelectorAll('#scenarios button').forEach((b) => b.addEventListener('click', () => reset(b.dataset.sc)));
$('play').addEventListener('click', () => (state.running ? stop() : start()));
$('step').addEventListener('click', () => { for (let i = 0; i < 5; i++) tick(); });
$('cut').addEventListener('click', () => { state.feed.cut(15); });
$('walk').addEventListener('click', () => {
  if (state.walking) { state.walking = null; $('walk').classList.remove('on'); $('walk').textContent = 'Start the walk'; }
  else state.walking = { startedAt: state.now };
  tick();
});
$('fApply').addEventListener('click', replan);

const leg2Sel = $('fLeg2');
SERVICES.filter((x) => x.from === JOURNEY.station).forEach((x) => leg2Sel.add(new Option(`${x.name} · ${x.dep}`, x.id)));
leg2Sel.value = JOURNEY.leg2;
const pf1 = $('fPf1'), pf2 = $('fPf2');
for (let i = 1; i <= STATIONS[JOURNEY.station].platforms; i++) { pf1.add(new Option(`${i}`, i)); pf2.add(new Option(`${i}`, i)); }
pf1.value = JOURNEY.pf1; pf2.value = JOURNEY.pf2;

buildRoute();
reset('tight');
