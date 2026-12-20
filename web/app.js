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
  state.lastPosTime = 0;
  $('alertTag').hidden = true;
  $('walk').classList.remove('on');
  $('walk').textContent = 'Start the walk';
  document.querySelectorAll('#scenarios button').forEach((b) => b.classList.toggle('on', b.dataset.sc === scenario));
  tick(true);
  start();
}

// the journey lives in the URL, so a specific case can be opened directly or shared
function writeHash() {
  const h = `#${JOURNEY.leg2}-${JOURNEY.pf1}-${JOURNEY.pf2}`;
  if (location.hash !== h) history.replaceState(null, '', h);
}
function readHash() {
  const m = /^#([A-Z]{3})-(\d+)-(\d+)$/.exec(location.hash || '');
  if (!m) return false;
  const svc = SERVICES.find((x) => x.id === m[1] && x.from === JOURNEY.station);
  const a1 = +m[2], a2 = +m[3];
  const max = STATIONS[JOURNEY.station].platforms;
  if (!svc || !(a1 >= 1 && a1 <= max) || !(a2 >= 1 && a2 <= max)) return false;
  $('fLeg2').value = svc.id;
  $('fPf1').value = String(a1);
  $('fPf2').value = String(a2);
  return true;
}

function replan() {
  JOURNEY.leg2 = $('fLeg2').value;
  JOURNEY.leg2Dep = T(leg2().dep);
  JOURNEY.pf1 = +$('fPf1').value;
  JOURNEY.pf2 = +$('fPf2').value;
  changeMin = changeTime(JOURNEY.station, JOURNEY.pf1, JOURNEY.pf2);
  deadlineAt = JOURNEY.leg2Dep - changeMin;
  writeHash();
  reset(state.scenario);
}

function tick(silent = false) {
  if (state.now > JOURNEY.leg2Dep + 40) { stop(); return; }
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
    state.alertShown = { at: state.now, p, est, deadline: deadlineAt, next: nextServices(mins(leg2().dep)) };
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
function swap(el) {
  el.classList.remove('swap');
  void el.offsetWidth;
  el.classList.add('swap');
}

const GATE_NAMES = { risk: 'Risk', 'time to act': 'Time to act', confidence: 'Confidence', sustained: 'Sustained', dedupe: 'Dedupe' };

function render(est, p, d) {
  const level = d.level;
  $('clock').textContent = hhmm(state.now);
  $('routeMeta').textContent = `${run().name} · ${STATIONS[JOURNEY.station].name}`;

  const arr = hhmm(est.eta);
  const hh = arr.slice(0, 2), mm = `:${arr.slice(3)}`;
  if ($('arrHH').textContent !== hh) { $('arrHH').textContent = hh; swap($('arrHH')); }
  if ($('arrMM').textContent !== mm) { $('arrMM').textContent = mm; swap($('arrMM')); }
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
  // where the train is: the clock minus how late it is. When the estimate shifts, the position
  // and the remaining time shift with it, because all three come out of the same number.
  const behind = Number.isFinite(est.projectedDelay) ? est.projectedDelay : 0;
  const posTime = Math.max(state.lastPosTime || 0, state.now - behind);
  state.lastPosTime = posTime;
  const toGo = Math.round(est.eta - state.now);
  const leftLabel = est.blind ? 'no position yet'
    : toGo > 0 ? `${toGo} min to ${STATIONS[JOURNEY.station].name}` : `at ${STATIONS[JOURNEY.station].name}`;
  $('leg1').innerHTML = `<b>${run().name}</b> ` +
    (running && !running.ok ? '<span class="cancel">cancelled</span>'
      : delay === null ? '<span class="run">no update</span>' : `<span class="run">running +${delay} min</span>`) +
    ` · <span class="to">${leftLabel}</span>`;
  $('leg2').innerHTML = `<b>${leg2().name}</b> departs ${hhmm(JOURNEY.leg2Dep)}`;
  $('change').innerHTML = `change at <b>${STATIONS[JOURNEY.station].name}</b>, platform ${JOURNEY.pf1} → ${JOURNEY.pf2}, ${changeMin} min`;

  $('train').style.left = `${runFrac(posTime) * 100}%`;
  // the fog is the data: it thickens as the connection gets worse
  document.documentElement.style.setProperty('--fog', (Math.max(0, Math.min(1, p))).toFixed(3));

  d.gates.filter((g) => g.k !== 'service running').forEach((g) => {
    const el = document.querySelector(`.gate[data-k="${g.k}"]`);
    if (!el) return;
    const parts = String(g.v).split(' / ');
    const note = g.k === 'dedupe' ? `window ${POLICY.dedupeMinutes} min` : parts[1] ? `gate ${parts[1]}` : '';
    // the tick that sends the alert has not yet recorded it, so say so on that tick
    const justSent = g.k === 'dedupe' && state.lastAlertAt === state.now;
    if (justSent) parts[0] = 'just sent';
    const v = el.querySelector('.v'), t = el.querySelector('.t');
    if (v.textContent !== parts[0]) v.textContent = parts[0];
    if (t.textContent !== note) t.textContent = note;
    const was = el.classList.contains('on');
    el.classList.toggle('on', justSent ? false : g.ok);
    if (was !== (justSent ? false : g.ok)) {
      el.classList.remove('bump');
      void el.offsetWidth;
      el.classList.add('bump');
      setTimeout(() => el.classList.remove('bump'), 650);
    }
  });

  const t0 = JOURNEY.leg1Arr - 25, t1 = JOURNEY.leg2Dep + 35;
  const pos = (t) => Math.max(0, Math.min(100, ((t - t0) / (t1 - t0)) * 100));
  const lo = pos(est.eta - 3 * est.sigma), hi = pos(est.eta + 3 * est.sigma);
  const band = $('band');
  band.style.left = `${lo}%`;
  band.style.width = `${Math.max(0.6, hi - lo)}%`;
  band.style.opacity = level === 'clear' ? '0.45' : '1';
  $('nowMark').style.left = `${pos(state.now)}%`;
  const am = $('alertMark');
  if (state.alertShown) { am.hidden = false; am.style.left = `${pos(state.alertShown.at)}%`; } else { am.hidden = true; }
  $('depMark').style.left = `${pos(JOURNEY.leg2Dep)}%`;
  $('stripNote').textContent = `${Math.round(p * 100)}% of the arrival lands after the departure`;

  const hours = [];
  for (let i = 0; i <= 5; i++) hours.push(`<span>${hhmm(t0 + ((t1 - t0) * i) / 5)}</span>`);
  $('hours').innerHTML = hours.join('');

  const delhi = mins(leg2().stops.NDLS);
  const alts = nextServices(mins(leg2().dep), 3);
  $('footNext').innerHTML =
    `<span class="miss"><b>${leg2().name} ${hhmm(JOURNEY.leg2Dep)}</b></span>` +
    (alts.length
      ? alts.map((s) => `<span><b>${s.name} ${s.dep}</b><i class="delta">Delhi ${s.stops.NDLS} · +${fmtGap(mins(s.stops.NDLS) - delhi)}</i></span>`).join('')
      : '<span class="delta">no later service from Kota tonight</span>');

  if (state.alertShown) {
    $('alertTag').hidden = false;
    $('alertAt').textContent = hhmm(state.alertShown.at);
    // the same words services/connection/watcher.py hands to SNS, built from the same fields
    const s = state.alertShown;
    const nxt = s.next.slice(0, 3).map((x) => `${x.name} ${x.dep}`).join(', ');
    $('push').hidden = false;
    $('pushWhen').textContent = `${hhmm(s.at)} · now`;
    $('pushSub').lastElementChild.textContent = `Fog Mode: connection at risk (${STATIONS[JOURNEY.station].name})`;
    $('pushBody').textContent =
      `Connection at risk: ${run().name} arrives ${hhmm(s.est.eta)}, you need to be on the platform by ` +
      `${hhmm(s.deadline)} for the ${leg2().name}. Chance you miss it: ${Math.round(s.p * 100)}%. ` +
      `Next services from ${STATIONS[JOURNEY.station].name}: ${nxt}`;
  } else {
    $('alertTag').hidden = true;
    $('push').hidden = true;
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

  lastFacts = facts(est, p, d);
  window.fogFacts = () => lastFacts;
  window.fogAnswer = (q) => answer(q, lastFacts);

  if (state.lastLevel && state.lastLevel !== level) {
    const h = $('headline');
    if (h.animate) h.animate([{ opacity: .2, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 480, easing: 'cubic-bezier(.2,.7,.2,1)' });
  }
  state.lastLevel = level;
}

/* ---------------------------------------------------------------- the assistant
   Answers are composed from the live journey state, not from a prompt: the same estimate,
   the same gates, the same next-services list the page is showing. Every number in an answer
   is a number already on the screen. A language model can sit in front of this later by
   choosing the intent; it must not invent the facts, which is why facts() is the only input. */
function facts(est, p, d) {
  const alts = nextServices(mins(leg2().dep), 3).map((s) => ({
    name: s.name, dep: s.dep, delhi: s.stops.NDLS,
    gap: fmtGap(mins(s.stops.NDLS) - mins(leg2().stops.NDLS)),
  }));
  return {
    station: STATIONS[JOURNEY.station].name,
    arrival: hhmm(est.eta), spread: Math.round(est.sigma), confidence: Math.round(est.confidence * 100),
    deadline: hhmm(deadlineAt), departure: hhmm(JOURNEY.leg2Dep), leg2: leg2().name,
    platformFrom: JOURNEY.pf1, platformTo: JOURNEY.pf2, walk: changeMin,
    minutesToAct: Math.round(Math.max(0, d.minutesToDeadline)), miss: Math.round(p * 100),
    level: d.level, heldBy: d.gates.filter((g) => !g.ok).map((g) => `${g.k} ${g.v}`),
    stale: est.staleMin, blind: !!est.blind, walking: !!state.walking,
    next: alts, missed: `${leg2().name} ${hhmm(JOURNEY.leg2Dep)}`,
  };
}

function answer(q, f) {
  const t = String(q || '').toLowerCase();
  const yes = f.miss < 50;
  const n0 = f.next[0];
  const none = 'There is no later service from this station tonight, so missing this one means tomorrow.';
  if (!n0 && /miss|next|after|later|instead|what do i do|now/.test(t)) {
    return `This is the last connection tonight: ${f.missed}. ${none} What I can still tell you: the platform walk is <b>${f.walk} min</b> and the deadline is <b>${f.deadline}</b>.`;
  }
  if (/real|live|simulat|actual|api|source|where.*(data|number)|true|fake/.test(t)) {
    return `Simulated, and labelled as simulated on the page. The delays come from a scripted feed over the real Konkan and Golden Temple timetables, not from Indian Railways, because there is no free live running-status API. The estimator takes <code>{lastUpdate, updates[]}</code> and does not care where that comes from, so the feed is the one piece a real source would replace. The policy, the gates, the confidence and the alert are the real thing.`;
  }
  if (/fly|flight|plane|air|bus|coach/.test(t)) {
    const tail = n0 ? `the next is <b>${n0.name} ${n0.dep}</b> reaching New Delhi <b>${n0.delhi}</b>` : 'and there is no later service tonight';
    return `No flight or road data in this build, so I will not pretend to compare them. In the data I do have: ${f.leg2} leaves ${f.station} at <b>${f.departure}</b>, ${tail}.`;
  }
  if (/cab|taxi|uber|ola|drive|road/.test(t)) {
    return `No road or taxi data in this build, so I will not guess at one. What I can tell you: the platform walk is <b>${f.walk} min</b>, you have to be on platform ${f.platformTo} by <b>${f.deadline}</b>, and you have <b>${f.minutesToAct} min</b> to act.`;
  }
  if (/miss|next|after|later|instead/.test(t)) {
    const after = f.next.slice(1).map((s) => `${s.name} ${s.dep} · Delhi ${s.delhi} (${s.gap})`).join(', ');
    return `If you miss ${f.missed}, the next from ${f.station} is <b>${n0.name} ${n0.dep}</b>, New Delhi <b>${n0.delhi}</b>, ${n0.gap} later than ${f.leg2}.` + (after ? ` After that: ${after}.` : ' Nothing after that tonight.');
  }
  if (/make|catch|still|will i/.test(t)) {
    return yes
      ? `Yes, on this reading: <b>${f.miss}%</b> chance you miss it. The train is due <b>${f.arrival}</b> ± ${f.spread} min, the walk is <b>${f.walk} min</b>, so be on platform ${f.platformTo} by <b>${f.deadline}</b>. You have <b>${f.minutesToAct} min</b> to act.`
      : `Probably not: <b>${f.miss}%</b> of the arrival lands after the deadline. Due <b>${f.arrival}</b> ± ${f.spread}, walk <b>${f.walk} min</b>, on platform ${f.platformTo} by <b>${f.deadline}</b>. You have <b>${f.minutesToAct} min</b> to act.` + (n0 ? ` Next service: <b>${n0.name} ${n0.dep}</b>.` : ` ${none}`);
  }
  if (/how long|time left|minutes/.test(t)) {
    return `You have <b>${f.minutesToAct} min</b> before you have to be on platform ${f.platformTo}, and the train leaves at <b>${f.departure}</b>.`;
  }
  if (/platform|station|change|walk/.test(t)) {
    return `You change at <b>${f.station}</b>, platform ${f.platformFrom} to ${f.platformTo}, which takes <b>${f.walk} min</b> here. Be on ${f.platformTo} by <b>${f.deadline}</b>.`;
  }
  if (/why|risk|confiden|stale|sure/.test(t)) {
    const held = f.heldBy.length
      ? `What is holding it: ${f.heldBy.map((h) => h.replace(' / ', ' against ')).join('; ')}.`
      : 'Nothing is holding it back.';
    return `<b>${f.miss}%</b> miss, confidence <b>${f.confidence}%</b>, last update ${f.blind ? 'never' : `${f.stale} min ago`}. ${held}`;
  }
  if (/what do i do|now|help/.test(t)) {
    if (f.minutesToAct <= 0) {
      return `Too late for the platform: ${f.leg2} went at <b>${f.departure}</b> and the deadline was ${f.deadline}. ` +
        (n0 ? `Next is <b>${n0.name} ${n0.dep}</b>, New Delhi <b>${n0.delhi}</b>, ${n0.gap} later.` : none);
    }
    return f.miss >= POLICY.riskThreshold
      ? `Move: <b>${f.minutesToAct} min</b> to be on platform ${f.platformTo} by ${f.deadline}. ` + (n0 ? `If you miss it, ${n0.name} at ${n0.dep} gets you to Delhi at ${n0.delhi}.` : none)
      : `Stay put for now: <b>${f.minutesToAct} min</b> of slack, and the reading is ${f.miss}% miss. Re-check at ${hhmm(state.now + Math.max(1, Math.round(f.minutesToAct / 3)))}.`;
  }
  return `I can answer four things about this connection: whether you still make it, what is next if you miss it, the platform change here, and how long you have. I cannot see roads, taxis or other stations in this build, so I will not invent them.`;
}

let lastFacts = null;
function ask(q) {
  if (!lastFacts) return;
  const out = $('answer');
  out.hidden = false;
  out.innerHTML = `${answer(q, lastFacts)}<span class="src">answered from the current state · simulated feed</span>`;
}
$('askBtn').addEventListener('click', () => ask($('askIn').value));
$('askIn').addEventListener('keydown', (e) => { if (e.key === 'Enter') ask($('askIn').value); });
document.querySelectorAll('.ask .q').forEach((b) => b.addEventListener('click', () => { $('askIn').value = b.dataset.q; ask(b.dataset.q); }));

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
if (readHash()) replan();
$('gatesRow').innerHTML = ['risk', 'time to act', 'confidence', 'sustained', 'dedupe']
  .map((k) => `<div class="gate" data-k="${k}"><div class="n">${GATE_NAMES[k]}</div><div class="v">—</div><div class="t"></div></div>`)
  .join('');
reset('tight');
