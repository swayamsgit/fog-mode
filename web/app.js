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
  lastAlertAt: null, streak: 0, log: [], alertShown: null, tickCount: 0, lastLevel: null, walking: null,
};

// recomputed whenever the journey is re-planned
let changeMin = changeTime(JOURNEY.station, JOURNEY.pf1, JOURNEY.pf2);
let deadlineAt = JOURNEY.leg2Dep - changeMin;

const leg2 = () => SERVICES.find((x) => x.id === JOURNEY.leg2);

function replan() {
  JOURNEY.leg2 = $('fLeg2').value;
  JOURNEY.leg2Dep = T(leg2().dep);
  JOURNEY.pf1 = +$('fPf1').value;
  JOURNEY.pf2 = +$('fPf2').value;
  changeMin = changeTime(JOURNEY.station, JOURNEY.pf1, JOURNEY.pf2);
  deadlineAt = JOURNEY.leg2Dep - changeMin;
  $('journeyLine').textContent = `${SERVICES[0].name} → ${leg2().name} · change at ${STATIONS[JOURNEY.station].name}`;
  $('footRight').textContent = `change ${JOURNEY.pf1}→${JOURNEY.pf2} at Kota = ${changeMin} min`;
  reset(state.scenario);
}

function reset(scenario = state.scenario) {
  stop();
  state.scenario = scenario;
  state.feed = makeFeed(scenario);
  state.now = JOURNEY.leg1Arr - 55;
  state.lastAlertAt = null;
  state.streak = 0;
  state.log = [];
  state.alertShown = null;
  state.tickCount = 0;
  state.lastLevel = null;
  state.walking = null;
  $('walk').classList.remove('on');
  $('walk').textContent = 'Start the walk';
  view.tx = null;
  $('alertCard').hidden = true;
  document.querySelectorAll('#scenarios button').forEach((b) => b.classList.toggle('on', b.dataset.sc === scenario));
  tick(true);
  start();
}

function tick(silent = false) {
  const feed = state.feed.step();
  state.now += 1;
  state.tickCount += 1;

  let est = estimate(feed, JOURNEY);
  if (state.walking) {
    // off the train: the forecast is over, what is left is the walk you are doing
    const arrived = state.walking.startedAt + changeMin;
    const left = arrived - state.now;
    est = {
      eta: arrived,
      sigma: left > 0 ? 1.2 : 0.4,
      staleMin: 0,
      confidence: 1,
      updates: est.updates,
      walking: true,
      left,
    };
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
      note: d.alert
        ? `alert · ${Math.round(d.minutesToDeadline)} min to act`
        : `${d.reasons[0]} · stale ${est.staleMin}m · conf ${Math.round(est.confidence * 100)}%`,
    });
    if (state.log.length > 60) state.log.pop();
  }

  render(est, p, d);
  if (state.now > JOURNEY.leg2Dep + 40) stop();
}

/* ---------------------------------------------------------------- render */
const fmtGap = (m) => {
  const h = Math.floor(m / 60), mm = Math.round(m % 60);
  return h ? `${h}h${mm ? ` ${mm}m` : ''}` : `${mm}m`;
};

const LEVEL_COLOR = { clear: '#dcecf4', watch: '#f2c092', risk: '#e2a05e', gone: '#d9584f' };
const LEVEL_WORD = { clear: 'On time', watch: 'Watch', risk: 'At risk', gone: 'Connection gone' };

function render(est, p, d) {
  const level = d.level;

  $('clock').textContent = hhmm(state.now);
  $('feedText').textContent = state.scenario === 'patchy' ? 'simulated feed · gaps' : 'simulated feed';

  const v = $('verdict');
  if (state.lastLevel && state.lastLevel !== level) {
    v.classList.remove('flip');
    void v.offsetWidth;
    v.classList.add('flip');
  }
  state.lastLevel = level;
  v.textContent = LEVEL_WORD[level];
  v.style.color = LEVEL_COLOR[level];
  $('verdictK').textContent = `${STATIONS[JOURNEY.station].name} · ${hhmm(state.now)}`;

  const pm = $('pMiss');
  pm.textContent = `${Math.round(p * 100)}%`;
  pm.style.color = p >= POLICY.riskThreshold ? '#f2c092' : '#a8cddd';
  $('deadlineTxt').textContent = hhmm(deadlineAt);
  $('depTxt').textContent = hhmm(JOURNEY.leg2Dep);

  $('verdictSub').innerHTML =
    `${SERVICES[0].name} reaches ${STATIONS[JOURNEY.station].name} at <b>${hhmm(est.eta)}</b> ± ${est.sigma.toFixed(0)} min. ` +
    `The change from platform ${JOURNEY.pf1} to ${JOURNEY.pf2} takes <b>${changeMin} min</b>, so you have to be on ${JOURNEY.pf2} by <b>${hhmm(deadlineAt)}</b>. ` +
    `${leg2().name} leaves at <b>${hhmm(JOURNEY.leg2Dep)}</b>.`;

  const staleCut = 12;
  const quiet = est.staleMin >= staleCut && !state.walking;
  $('banner').hidden = !quiet;
  if (quiet) {
    $('bannerText').textContent = est.staleMin >= 90
      ? `nothing has come through for this train at all. The reading is a guess from the timetable, and the gates will not fire on it.`
      : `for ${est.staleMin} min. The reading below is provisional, and confidence is down to ${Math.round(est.confidence * 100)}%.`;
  }
  if (state.walking) {
    const left = Math.round(state.walking.startedAt + changeMin - state.now);
    $('walk').classList.add('on');
    $('walk').textContent = left > 0
      ? (state.now > deadlineAt ? `Too late · ${left} min left` : `Walking · ${left} min left`)
      : 'On the platform';
  }

  $('mEta').textContent = hhmm(est.eta);
  $('mSigma').textContent = `±${est.sigma.toFixed(0)}`;
  $('mStale').textContent = est.staleMin >= 90 ? 'none' : `${est.staleMin} min`;
  $('mConf').textContent = `${Math.round(est.confidence * 100)}%`;
  $('mAct').textContent = `${Math.round(Math.max(0, d.minutesToDeadline))}`;
  $('mStreak').textContent = `${state.streak}`;

  $('gatesRow').innerHTML = d.gates.map((g) =>
    `<div class="gate ${g.ok ? 'ok' : 'no'}">` +
    `<div class="g-top"><b class="lamp"></b><span class="g-name">${g.k}</span></div>` +
    `<div class="g-val">${g.v}</div></div>`
  ).join('');

  $('why').innerHTML = d.alert
    ? `<li class="ok">Alert sent: the connection is probably gone and you can still act on it.</li>` +
      `<li>${Math.round(p * 100)}% miss chance, ${Math.round(d.minutesToDeadline)} min left before you must be on the platform.</li>`
    : d.reasons.map((r) => `<li>${r}</li>`).join('');

  $('log').innerHTML = state.log.slice(0, 24).map((l) =>
    `<li class="${l.alert ? 'alert' : ''}"><b>${l.t}</b><span class="u">${l.upd}</span>` +
    `<span class="r">${Math.round(l.p * 100)}% · ${l.note}</span></li>`
  ).join('');
  $('logCount').textContent = `${state.log.length}`;

  if (state.alertShown) {
    const a = state.alertShown;
    $('alertCard').hidden = false;
    $('alertText').innerHTML =
      `At <b>${hhmm(a.at)}</b> the connection was <b>${Math.round(a.p * 100)}%</b> gone. ` +
      `You are still on the platform at ${STATIONS[JOURNEY.station].name}. Move now.`;
    const delhiNow = mins(leg2().stops.NDLS);
    const first = a.next[0];
    const cost = first ? mins(first.stops.NDLS) - delhiNow : 0;
    $('alertNext').innerHTML =
      (first ? `If you miss it you reach New Delhi at <b>${first.stops.NDLS}</b>, ${fmtGap(cost)} later than ${leg2().stops.NDLS}.<br>` : '') +
      'Next services from Kota:<br>' + a.next
        .map((s) => `<b>${s.dep}</b> ${s.name} · Delhi ${s.stops.NDLS} <i>+${fmtGap(mins(s.stops.NDLS) - delhiNow)}</i>`).join('<br>');
  }

  view.est = est; view.p = p; view.level = level;
}

/* ---------------------------------------------------------------- the night line */
const view = { est: null, p: 0, level: 'clear', tx: null, t0: 0, t1: 0 };

function scene() {
  const cv = $('canvas');
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (!W || !H) { requestAnimationFrame(scene); return; }
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (view.est) drawLine(ctx, W, H);
  requestAnimationFrame(scene);
}

function drawLine(ctx, W, H) {
  const est = view.est, p = view.p;
  const narrow = W < 720;
  const padL = narrow ? 18 : 34, padR = narrow ? 18 : 34;
  const mono = (s) => `${s}px ui-monospace,monospace`;

  /* ---- the run: the whole night, Mumbai Central to New Delhi, with the train on it ---- */
  const run = SERVICES[0];
  const sy = narrow ? 14 : 18;
  const runStart = T(run.dep), runEnd = T(run.stops.NDLS);
  const rx = (t) => padL + ((t - runStart) / (runEnd - runStart)) * (W - padL - padR);

  ctx.strokeStyle = 'rgba(150,180,195,.26)';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(rx(runStart), sy); ctx.lineTo(rx(runEnd), sy); ctx.stroke();

  ctx.textAlign = 'center';
  ctx.font = mono(narrow ? 7 : 8);
  Object.entries(run.stops).forEach(([code, t]) => {
    const px = rx(T(t));
    const here = code === JOURNEY.station;
    ctx.strokeStyle = here ? 'rgba(220,236,244,.75)' : 'rgba(150,180,195,.28)';
    ctx.beginPath(); ctx.moveTo(px, sy - 3); ctx.lineTo(px, sy + 3); ctx.stroke();
    ctx.fillStyle = here ? 'rgba(220,236,244,.9)' : 'rgba(140,170,185,.5)';
    ctx.fillText(code, Math.min(W - padR - 8, Math.max(padL + 8, px)), sy + 14);
  });

  const rt = Math.min(runEnd, Math.max(runStart, state.now));
  ctx.fillStyle = '#dcecf4';
  ctx.beginPath(); ctx.arc(rx(rt), sy, 2.4, 0, Math.PI * 2); ctx.fill();
  ctx.font = mono(narrow ? 7.5 : 8.5);
  ctx.textAlign = 'left';
  ctx.fillStyle = 'rgba(140,170,185,.65)';
  ctx.fillText(`${narrow ? run.name.split(' ')[0] : run.name} · ${Math.round(((rt - runStart) / (runEnd - runStart)) * 100)}% of the run`, padL, sy - 8);

  /* ---- the hour at the interchange: arrival against the platform deadline ---- */
  const baseY = H - (narrow ? 34 : 46);
  const plotTop = sy + (narrow ? 30 : 40);
  const t0 = JOURNEY.leg1Arr - 30, t1 = JOURNEY.leg2Dep + 50;
  const x = (t) => padL + ((t - t0) / (t1 - t0)) * (W - padL - padR);
  view.t0 = t0; view.t1 = t1;

  const sky = ctx.createLinearGradient(0, plotTop - 20, 0, baseY);
  sky.addColorStop(0, 'rgba(30,46,57,.45)');
  sky.addColorStop(1, 'rgba(8,13,17,0)');
  ctx.fillStyle = sky;
  ctx.fillRect(0, plotTop - 20, W, baseY - plotTop + 20);

  const sigma = Math.max(1.5, est.sigma);
  const peak = 1 / (sigma * Math.sqrt(2 * Math.PI));
  const scale = (baseY - plotTop - 34) / (peak || 1);
  const density = (t) => Math.exp(-((t - est.eta) ** 2) / (2 * sigma * sigma)) / (sigma * Math.sqrt(2 * Math.PI));
  const curveY = (t) => baseY - density(t) * scale;

  // the line at the station: behind the train is behind you
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(150,180,195,.40)';
  ctx.beginPath(); ctx.moveTo(x(state.now), baseY); ctx.lineTo(x(t1), baseY); ctx.stroke();
  ctx.strokeStyle = 'rgba(190,220,235,.6)';
  ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(x(t0), baseY); ctx.lineTo(x(state.now), baseY); ctx.stroke();

  // where the arrival could land
  const path = new Path2D();
  path.moveTo(x(t0), baseY);
  for (let t = t0; t <= t1; t += 0.5) path.lineTo(x(t), curveY(t));
  path.lineTo(x(t1), baseY);
  path.closePath();
  const fill = ctx.createLinearGradient(0, baseY - (baseY - plotTop), 0, baseY);
  fill.addColorStop(0, 'rgba(168,205,221,.22)');
  fill.addColorStop(1, 'rgba(168,205,221,.02)');
  ctx.fillStyle = fill;
  ctx.fill(path);

  ctx.strokeStyle = 'rgba(200,228,240,.55)';
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  for (let t = t0; t <= t1; t += 0.5) {
    const px = x(t), py = curveY(t);
    t === t0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
  }
  ctx.stroke();

  // the share of the curve that lands after the deadline is the probability, in lamp amber
  const zx = x(Math.max(t0, deadlineAt));
  const zone = new Path2D();
  zone.moveTo(zx, baseY);
  for (let t = Math.max(t0, deadlineAt); t <= t1; t += 0.5) zone.lineTo(x(t), curveY(t));
  zone.lineTo(x(t1), baseY);
  zone.closePath();
  const amber = ctx.createLinearGradient(0, baseY - (baseY - plotTop), 0, baseY);
  amber.addColorStop(0, 'rgba(226,160,94,.34)');
  amber.addColorStop(1, 'rgba(226,160,94,.04)');
  ctx.fillStyle = amber;
  ctx.fill(zone);

  ctx.save();
  ctx.beginPath();
  ctx.rect(zx, plotTop - 20, Math.max(0, x(t1) - zx), baseY);
  ctx.clip();
  ctx.strokeStyle = 'rgba(226,160,94,.9)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  for (let t = t0; t <= t1; t += 0.5) {
    const px = x(t), py = curveY(t);
    t === t0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
  }
  ctx.stroke();
  ctx.restore();

  // the walk you have to do, on the line
  ctx.fillStyle = 'rgba(226,160,94,.18)';
  ctx.fillRect(x(deadlineAt), baseY - 2, Math.max(1, x(JOURNEY.leg2Dep) - x(deadlineAt)), 4);

  // gates: the hour you must be on the platform, and the train
  const gate = (t, color, label, align) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x(t), baseY - 26); ctx.lineTo(x(t), baseY + 6); ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(x(t), baseY - 26, 2.2, 0, Math.PI * 2); ctx.fill();
    ctx.font = mono(narrow ? 8.5 : 9.5);
    ctx.textAlign = align;
    ctx.fillText(label, x(t) + (align === 'right' ? -7 : 7), baseY - 33);
  };
  gate(deadlineAt, 'rgba(226,160,94,.9)', narrow ? `on platform ${hhmm(deadlineAt)}` : `on platform by ${hhmm(deadlineAt)}`, 'right');
  gate(JOURNEY.leg2Dep, 'rgba(190,220,235,.8)', narrow ? `${hhmm(JOURNEY.leg2Dep)}` : `${leg2().name} ${hhmm(JOURNEY.leg2Dep)}`, 'left');

  // now
  const nowX = Math.min(W - padR, Math.max(padL, x(state.now)));
  ctx.setLineDash([3, 4]);
  ctx.strokeStyle = 'rgba(226,236,241,.26)';
  ctx.beginPath(); ctx.moveTo(nowX, plotTop - 6); ctx.lineTo(nowX, baseY); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = 'rgba(226,236,241,.55)';
  ctx.font = mono(9);
  ctx.textAlign = 'left';
  ctx.fillText('now', Math.min(W - padR - 24, nowX + 5), plotTop - 10);

  // the station you change at
  ctx.textAlign = 'center';
  ctx.font = mono(narrow ? 8 : 8.5);
  ctx.strokeStyle = 'rgba(220,236,244,.55)';
  ctx.beginPath(); ctx.moveTo(x(JOURNEY.leg1Arr), baseY); ctx.lineTo(x(JOURNEY.leg1Arr), baseY + 6); ctx.stroke();
  ctx.fillStyle = 'rgba(220,236,244,.8)';
  ctx.fillText(JOURNEY.station, x(JOURNEY.leg1Arr), baseY + 18);

  // the train: a lit carriage on the line, easing toward its tick
  const target = x(state.now);
  view.tx = view.tx == null ? target : view.tx + (target - view.tx) * 0.09;
  const tx = view.tx;

  const halo = ctx.createRadialGradient(tx, baseY, 0, tx, baseY, 28);
  halo.addColorStop(0, 'rgba(220,240,250,.32)');
  halo.addColorStop(1, 'rgba(220,240,250,0)');
  ctx.fillStyle = halo;
  ctx.beginPath(); ctx.arc(tx, baseY, 28, 0, Math.PI * 2); ctx.fill();

  const beam = ctx.createLinearGradient(tx, 0, tx + 120, 0);
  beam.addColorStop(0, 'rgba(210,236,248,.09)');
  beam.addColorStop(1, 'rgba(210,236,248,0)');
  ctx.fillStyle = beam;
  ctx.beginPath();
  ctx.moveTo(tx, baseY - 3); ctx.lineTo(tx + 120, baseY - 15); ctx.lineTo(tx + 120, baseY + 5);
  ctx.closePath(); ctx.fill();

  ctx.fillStyle = '#eaf6fb';
  ctx.beginPath();
  ctx.roundRect(tx - 9, baseY - 2.2, 18, 4.4, 2);
  ctx.fill();

  // what the amber area is
  ctx.textAlign = 'right';
  ctx.font = mono(9);
  ctx.fillStyle = 'rgba(242,192,146,.85)';
  ctx.fillText(narrow ? 'amber = you miss it' : 'the amber part of the curve is the chance you miss it', W - padR, baseY - 14);
}

/* ---------------------------------------------------------------- fog */
const fog = (() => {
  const cv = $('fog');
  const ctx = cv.getContext('2d');
  let blobs = [], W = 0, H = 0, last = 0, dpr = 1;
  const quiet = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function size() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    W = cv.clientWidth; H = cv.clientHeight;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    blobs = Array.from({ length: 7 }, (_, i) => ({
      x: Math.random(), y: 0.08 + Math.random() * 0.8,
      r: 0.18 + Math.random() * 0.34,
      v: (0.0006 + Math.random() * 0.0016) * (i % 2 ? 1 : -1),
      a: 0.018 + Math.random() * 0.03,
    }));
  }

  function draw(ts) {
    requestAnimationFrame(draw);
    if (!W || ts - last < 40) return;
    const dt = last ? Math.min(120, ts - last) : 40;
    last = ts;
    ctx.clearRect(0, 0, W, H);
    for (const b of blobs) {
      if (!quiet) { b.x += b.v * dt; if (b.x > 1.35) b.x = -0.35; if (b.x < -0.35) b.x = 1.35; }
      const r = Math.max(W, H) * b.r;
      const g = ctx.createRadialGradient(b.x * W, b.y * H, 0, b.x * W, b.y * H, r);
      g.addColorStop(0, `rgba(150,190,210,${b.a})`);
      g.addColorStop(1, 'rgba(150,190,210,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(b.x * W, b.y * H, r, 0, Math.PI * 2); ctx.fill();
    }
  }

  window.addEventListener('resize', size);
  size();
  requestAnimationFrame(draw);
  return { size };
})();

/* ---------------------------------------------------------------- clock */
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

/* ---------------------------------------------------------------- boot */
document.querySelectorAll('#scenarios button').forEach((b) => {
  b.addEventListener('click', () => reset(b.dataset.sc));
});
$('play').addEventListener('click', () => (state.running ? stop() : start()));
$('step').addEventListener('click', () => { for (let i = 0; i < 5; i++) tick(); });
$('cut').addEventListener('click', () => { state.feed.cut(15); });
$('walk').addEventListener('click', () => {
  if (state.walking) { state.walking = null; $('walk').classList.remove('on'); $('walk').textContent = 'Start the walk'; }
  else state.walking = { startedAt: state.now };
  tick();
});

$('pRisk').textContent = `${Math.round(POLICY.riskThreshold * 100)}%`;
$('pAct').textContent = `${POLICY.minActionMinutes}`;
$('pConf').textContent = `${Math.round(POLICY.minConfidence * 100)}%`;
$('journeyLine').textContent = `${SERVICES[0].name} → ${leg2().name} · change at ${STATIONS[JOURNEY.station].name}`;
$('footRight').textContent = `change ${JOURNEY.pf1}→${JOURNEY.pf2} at Kota = ${changeMin} min`;

const leg2Sel = $('fLeg2');
SERVICES.filter((x) => x.from === JOURNEY.station).forEach((x) => leg2Sel.add(new Option(`${x.name} · ${x.dep}`, x.id)));
leg2Sel.value = JOURNEY.leg2;
const pf1 = $('fPf1'), pf2 = $('fPf2');
for (let i = 1; i <= STATIONS[JOURNEY.station].platforms; i++) { pf1.add(new Option(`${i}`, i)); pf2.add(new Option(`${i}`, i)); }
pf1.value = JOURNEY.pf1; pf2.value = JOURNEY.pf2;
$('fApply').addEventListener('click', replan);

requestAnimationFrame(scene);
reset('tight');
