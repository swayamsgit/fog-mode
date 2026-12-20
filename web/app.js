import {
  SERVICES, STATIONS, POLICY, hhmm, mins, changeTime, makeFeed, estimate, pMiss, decide, nextServices, clamp,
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
  lastAlertAt: null, streak: 0, log: [], alertShown: null, tickCount: 0,
};

// recomputed whenever the journey is re-planned
let changeMin = changeTime(JOURNEY.station, JOURNEY.pf1, JOURNEY.pf2);
let deadlineAt = JOURNEY.leg2Dep - changeMin;

function replan() {
  JOURNEY.leg2 = $('fLeg2').value;
  JOURNEY.leg2Dep = T(SERVICES.find((x) => x.id === JOURNEY.leg2).dep);
  JOURNEY.pf1 = +$('fPf1').value;
  JOURNEY.pf2 = +$('fPf2').value;
  changeMin = changeTime(JOURNEY.station, JOURNEY.pf1, JOURNEY.pf2);
  deadlineAt = JOURNEY.leg2Dep - changeMin;
  $('journeyLine').textContent = `${SERVICES[0].name} → ${SERVICES.find((x) => x.id === JOURNEY.leg2).name} · change at ${STATIONS[JOURNEY.station].name}`;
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
  $('alertCard').hidden = true;
  document.querySelectorAll('#scenarios button').forEach((b) => b.classList.toggle('on', b.dataset.sc === scenario));
  tick(true);
  start();
}

function tick(silent = false) {
  const feed = state.feed.step();
  state.now += 1;
  state.tickCount += 1;

  const est = estimate(feed, JOURNEY);
  const p = pMiss(est.eta, est.sigma, deadlineAt);
  state.streak = p >= POLICY.riskThreshold ? state.streak + 1 : 0;
  const d = decide({
    p, eta: est.eta, sigma: est.sigma, deadline: deadlineAt, now: state.now,
    confidence: est.confidence, streak: state.streak, lastAlertAt: state.lastAlertAt,
  });

  if (d.alert) {
    state.lastAlertAt = state.now;
    state.alertShown = { at: state.now, p, est, next: nextServices(JOURNEY.leg2Dep) };
  }

  if (!silent) {
    const upd = feed.lastUpdate && feed.lastUpdate.at === feed.tick ? `+${feed.lastUpdate.delay.toFixed(0)} min` : 'no update';
    state.log.unshift({
      t: hhmm(state.now), upd, p, alert: d.alert,
      note: d.alert
        ? `alert sent · ${Math.round(d.minutesToDeadline)} min to act`
        : `${d.reasons[0]} · stale ${est.staleMin}m · σ${est.sigma.toFixed(0)} · conf ${Math.round(est.confidence * 100)}%`,
    });
    if (state.log.length > 60) state.log.pop();
  }

  render(est, p, d);
  if (state.now > JOURNEY.leg2Dep + 40) stop();
}

/* ---------------- render ---------------- */
function render(est, p, d) {
  const level = d.level;
  const colors = { clear: '#5eead4', watch: '#fcd34d', risk: '#fb7185', gone: '#ef4444' };
  const labels = { clear: 'On time', watch: 'Watch', risk: 'At risk', gone: 'Connection gone' };

  $('clock').textContent = hhmm(state.now);
  $('feedText').textContent = state.scenario === 'patchy' ? 'simulated feed · gaps' : 'simulated feed';

  if (state.lastLevel && state.lastLevel !== level) {
    const hero = document.querySelector('.hero');
    hero.classList.remove('flip');
    void hero.offsetWidth;
    hero.classList.add('flip');
  }
  state.lastLevel = level;
  const verdict = p >= 0.75 ? `${Math.round(p * 100)}%` : labels[level];
  $('verdict').textContent = verdict;
  $('verdict').style.color = colors[level];
  $('verdictK').textContent = level === 'clear' ? 'Connection looks fine' : 'Connection risk';

  const arr = est.eta;
  $('verdictSub').innerHTML =
    `Rajdhani reaches Kota at <b>${hhmm(arr)}</b> ± ${est.sigma.toFixed(0)} min. ` +
    `Changing platforms ${JOURNEY.pf1} to ${JOURNEY.pf2} there takes <b>${changeMin} min</b>, so you have to be on the platform by <b>${hhmm(deadlineAt)}</b>. ` +
    `Golden Temple Mail leaves at <b>${hhmm(JOURNEY.leg2Dep)}</b>. Chance you miss it: <b>${Math.round(p * 100)}%</b>.`;

  $('mEta').textContent = hhmm(arr);
  $('mSigma').textContent = `±${est.sigma.toFixed(0)}`;
  $('mStale').textContent = est.staleMin >= 90 ? 'none' : `${est.staleMin} min`;
  $('mConf').textContent = `${Math.round(est.confidence * 100)}%`;
  $('mAct').textContent = `${Math.round(Math.max(0, d.minutesToDeadline))}`;
  $('mStreak').textContent = `${state.streak}`;

  $('gatesRow').innerHTML = d.gates.map((g) =>
    `<div class="gchip ${g.ok ? 'ok' : 'no'}"><b>${g.ok ? '✓' : '✕'}</b>${g.k}<i>${g.v}</i></div>`
  ).join('');

  const why = $('why');
  why.innerHTML = d.alert
    ? `<li class="ok">Alert sent: connection is probably gone and you can still act on it.</li>` +
      `<li>${Math.round(p * 100)}% miss chance, ${Math.round(d.minutesToDeadline)} min left before you must be on the platform.</li>`
    : d.reasons.map((r) => `<li>${r}</li>`).join('');

  const logEl = $('log');
  logEl.innerHTML = state.log.slice(0, 22).map((l) =>
    `<li class="${l.alert ? 'alert' : ''}"><b>${l.t}</b><span>${l.upd}</span><span class="r">${Math.round(l.p * 100)}% · ${l.note}</span></li>`
  ).join('');
  $('logCount').textContent = `${state.log.length}`;

  if (state.alertShown) {
    const a = state.alertShown;
    $('alertCard').hidden = false;
    $('alertText').innerHTML =
      `At <b>${hhmm(a.at)}</b> the connection was ${Math.round(a.p * 100)}% gone. ` +
      `You are still on the platform at Kota, so switch now.`;
    $('alertNext').innerHTML = 'Next services from Kota:<br>' + a.next
      .map((s) => `<b>${s.dep}</b> ${s.name} → ${STATIONS[s.to].name}`).join('<br>');
  }

  drawTimeline(est, p, level);
}

/* ---------------- timeline canvas ---------------- */
function drawTimeline(est, p, level) {
  const cv = $('canvas');
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const t0 = JOURNEY.leg1Arr - 45, t1 = JOURNEY.leg2Dep + 130;
  const x = (t) => 40 + ((t - t0) / (t1 - t0)) * (W - 70);
  const baseY = H - 34;

  // grid
  ctx.font = '9.5px ui-monospace,monospace';
  ctx.textAlign = 'center';
  const stepMin = W < 560 ? 45 : 15;
  for (let t = Math.ceil(t0 / stepMin) * stepMin; t <= t1; t += stepMin) {
    const px = x(t);
    ctx.strokeStyle = 'rgba(20,40,56,.9)';
    ctx.beginPath(); ctx.moveTo(px, 12); ctx.lineTo(px, baseY); ctx.stroke();
    ctx.fillStyle = 'rgba(87,112,138,.85)';
    ctx.fillText(hhmm(t), px, H - 12);
  }

  // arrival distribution
  const sigma = Math.max(1.5, est.sigma);
  const peak = 1 / (sigma * Math.sqrt(2 * Math.PI));
  const scale = (baseY - 26) / (peak || 1);
  const density = (t) => Math.exp(-((t - est.eta) ** 2) / (2 * sigma * sigma)) / (sigma * Math.sqrt(2 * Math.PI));

  ctx.beginPath();
  ctx.moveTo(x(t0), baseY);
  for (let t = t0; t <= t1; t += 1) ctx.lineTo(x(t), baseY - density(t) * scale);
  ctx.lineTo(x(t1), baseY);
  ctx.closePath();
  const g = ctx.createLinearGradient(0, 0, 0, baseY);
  g.addColorStop(0, 'rgba(142,230,255,.42)');
  g.addColorStop(1, 'rgba(142,230,255,.04)');
  ctx.fillStyle = g; ctx.fill();
  ctx.strokeStyle = 'rgba(142,230,255,.75)'; ctx.lineWidth = 1.2;
  ctx.beginPath();
  for (let t = t0; t <= t1; t += 1) {
    const px = x(t), py = baseY - density(t) * scale;
    t === t0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
  }
  ctx.stroke();

  // miss zone: everything the arrival could land after the deadline
  const zoneStart = Math.max(t0, deadlineAt);
  const mg = ctx.createLinearGradient(x(zoneStart), 0, x(t1), 0);
  mg.addColorStop(0, 'rgba(239,68,68,.16)');
  mg.addColorStop(1, 'rgba(239,68,68,0)');
  ctx.fillStyle = mg;
  ctx.fillRect(x(zoneStart), 12, x(t1) - x(zoneStart), baseY - 12);
  ctx.fillStyle = 'rgba(251,113,133,.55)';
  ctx.textAlign = 'left';
  ctx.fillText('you miss the connection in here', x(zoneStart) + 8, 64);

  // lines: now, deadline, departure
  const line = (t, color, label, dash = [], y = 22) => {
    ctx.save();
    ctx.setLineDash(dash);
    ctx.strokeStyle = color; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(x(t), 14); ctx.lineTo(x(t), baseY); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = color; ctx.textAlign = 'left';
    ctx.fillText(label, x(t) + 5, y);
  };
  line(state.now, 'rgba(233,242,250,.55)', 'now', [3, 3], 22);
  const narrow = W < 700;
  line(deadlineAt, 'rgba(252,211,77,.9)', narrow ? `platform ${hhmm(deadlineAt)}` : `on platform by ${hhmm(deadlineAt)}`, [], 22);
  line(JOURNEY.leg2Dep, 'rgba(251,113,133,.95)', narrow ? `train ${hhmm(JOURNEY.leg2Dep)}` : `Golden Temple Mail ${hhmm(JOURNEY.leg2Dep)}`, [], 34);

  // change block
  ctx.fillStyle = 'rgba(252,211,77,.12)';
  ctx.fillRect(x(deadlineAt), baseY - 6, x(JOURNEY.leg2Dep) - x(deadlineAt), 6);

  // expected arrival marker
  ctx.fillStyle = '#eaf7ff';
  ctx.beginPath(); ctx.arc(x(est.eta), baseY - density(est.eta) * scale, 3.5, 0, Math.PI * 2); ctx.fill();
  ctx.textAlign = 'center'; ctx.fillStyle = '#eaf7ff';
  ctx.fillText(hhmm(est.eta), x(est.eta), baseY - density(est.eta) * scale - 9);

  // stations along the top, on the same time axis as the distribution
  ctx.textAlign = 'center';
  Object.entries(SERVICES[0].stops).forEach(([code, t]) => {
    const px = x(T(t));
    if (px < 30 || px > W - 20) return;
    ctx.strokeStyle = 'rgba(142,230,255,.18)';
    ctx.beginPath(); ctx.moveTo(px, 10); ctx.lineTo(px, baseY); ctx.stroke();
    ctx.fillStyle = 'rgba(142,230,255,.55)';
    ctx.fillText(code, px, 9);
  });

  // the train, on the same axis
  const trainX = x(state.now);
  ctx.strokeStyle = 'rgba(142,230,255,.35)';
  ctx.beginPath(); ctx.moveTo(trainX, baseY); ctx.lineTo(trainX, baseY - 16); ctx.stroke();
  ctx.fillStyle = '#8ee6ff';
  ctx.beginPath(); ctx.arc(trainX, baseY - 16, 4, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = 'rgba(142,230,255,.55)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.arc(trainX, baseY - 16, 9, 0, Math.PI * 2); ctx.stroke();

  // the number the decision turns on
  ctx.textAlign = 'left';
  ctx.fillStyle = level === 'clear' ? 'rgba(94,234,212,.95)' : 'rgba(251,113,133,.95)';
  ctx.font = '600 15px ui-monospace,monospace';
  ctx.fillText(`P(miss) ${(p * 100).toFixed(0)}%`, x(deadlineAt) + 6, baseY - 44);
  ctx.font = '9.5px ui-monospace,monospace';

  // alternatives
  ctx.textAlign = 'center';
  nextServices(JOURNEY.leg2Dep, 3).forEach((s, i) => {
    const t = mins(s.dep);
    if (t > t1) return;
    ctx.fillStyle = 'rgba(142,230,255,.5)';
    ctx.beginPath(); ctx.arc(x(t), baseY + 8, 2.5, 0, Math.PI * 2); ctx.fill();
  });
}

/* ---------------- route ribbon ---------------- */
function drawRibbon(est) {
  const track = $('rbTrack');
  const stops = Object.entries(SERVICES[0].stops).map(([code, t]) => ({ code, t: T(t) }));
  const first = T(SERVICES[0].dep), last = T(SERVICES[0].stops.NDLS);
  track.innerHTML = '<div class="rb-line"></div>';
  stops.forEach((s) => {
    const left = ((s.t - first) / (last - first)) * 100;
    const el = document.createElement('div');
    el.className = 'rb-st';
    el.style.left = `${left}%`;
    el.innerHTML = `<b>${s.code}</b>`;
    track.appendChild(el);
  });
  const frac = clamp((state.now - first) / (last - first), 0, 1);
  const train = document.createElement('div');
  train.className = 'rb-train';
  train.style.left = `${frac * 100}%`;
  track.appendChild(train);
  $('rbMeta').textContent = `${SERVICES[0].name} · ${hhmm(state.now)} · ${Math.round(frac * 100)}% of the run`;
}

/* ---------------- clock ---------------- */
function start() {
  if (state.timer) return;
  state.running = true;
  $('play').classList.add('on');
  $('play').textContent = '❚❚ Pause';
  state.timer = setInterval(() => tick(), 700);
}
function stop() {
  clearInterval(state.timer);
  state.timer = null;
  state.running = false;
  $('play').classList.remove('on');
  $('play').textContent = '▶ Run the clock';
}

/* ---------------- boot ---------------- */
document.querySelectorAll('#scenarios button').forEach((b) => {
  b.addEventListener('click', () => reset(b.dataset.sc));
});
$('play').addEventListener('click', () => (state.running ? stop() : start()));
$('step').addEventListener('click', () => { for (let i = 0; i < 5; i++) tick(); });
$('cut').addEventListener('click', () => { state.feed.cut(15); });

$('pRisk').textContent = `${Math.round(POLICY.riskThreshold * 100)}%`;
$('pAct').textContent = `${POLICY.minActionMinutes}`;
$('pConf').textContent = `${Math.round(POLICY.minConfidence * 100)}%`;
$('journeyLine').textContent = `${SERVICES[0].name} → ${SERVICES.find((x) => x.id === JOURNEY.leg2).name} · change at ${STATIONS[JOURNEY.station].name}`;
$('footRight').textContent = `change ${JOURNEY.pf1}→${JOURNEY.pf2} at Kota = ${changeMin} min`;

window.addEventListener('resize', () => {
  const feed = state.feed;
  const est = estimate(feed, JOURNEY);
  const p = pMiss(est.eta, est.sigma, deadlineAt);
  drawTimeline(est, p, 'clear');
});

const leg2Sel = $('fLeg2');
SERVICES.filter((x) => x.from === JOURNEY.station).forEach((x) => leg2Sel.add(new Option(`${x.name} · ${x.dep}`, x.id)));
leg2Sel.value = JOURNEY.leg2;
const pf1 = $('fPf1'), pf2 = $('fPf2');
for (let i = 1; i <= STATIONS[JOURNEY.station].platforms; i++) { pf1.add(new Option(`${i}`, i)); pf2.add(new Option(`${i}`, i)); }
pf1.value = JOURNEY.pf1; pf2.value = JOURNEY.pf2;
$('fApply').addEventListener('click', replan);

reset('tight');
