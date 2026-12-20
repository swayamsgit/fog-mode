import { riskFactors, band, visibilityM, nightFactor, clamp } from './fog.js';

const TZ = 'Asia/Kolkata';
const $ = (id) => document.getElementById(id);
const hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });

const PRESETS = [
  { label: 'Delhi → Ludhiana', from: [28.6139, 77.209], to: [30.901, 75.8573] },
  { label: 'Delhi → Jaipur', from: [28.6139, 77.209], to: [26.9124, 75.7873] },
  { label: 'Chandigarh → Delhi', from: [30.7333, 76.7794], to: [28.6139, 77.209] },
  { label: 'Lucknow → Kanpur', from: [26.8467, 80.9462], to: [26.4499, 80.3319] },
  { label: 'Amritsar → Delhi', from: [31.634, 74.8723], to: [28.6139, 77.209] },
  { label: 'Delhi → Agra', from: [28.6139, 77.209], to: [27.1767, 78.0081] },
];

const state = { route: null, samples: [], met: [], hours: [], timeline: [], matrix: [], district: [],
  idx: 0, playing: null, map: null, layers: null, shownRisk: 0, tween: null };

const parseLocal = (s, off) => new Date(Date.parse(s + (s.length === 16 ? ':00Z' : 'Z')) - off * 1000);
const kmText = (km) => (km >= 1 ? `${Math.round(km)} km` : `${Math.round(km * 1000)} m`);
const rgba = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`; };

function haversine(a, b) {
  const R = 6371000, r = (d) => (d * Math.PI) / 180;
  const dLat = r(b[0] - a[0]), dLon = r(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function resample(coords, n) {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + haversine(coords[i - 1], coords[i]));
  const total = cum[cum.length - 1] || 1;
  const out = []; let j = 0;
  for (let k = 0; k <= n; k++) {
    const target = (total * k) / n;
    while (j < cum.length - 2 && cum[j + 1] < target) j++;
    const seg = cum[j + 1] - cum[j] || 1;
    const t = clamp((target - cum[j]) / seg, 0, 1);
    out.push({ lat: coords[j][0] + (coords[j + 1][0] - coords[j][0]) * t,
               lng: coords[j][1] + (coords[j + 1][1] - coords[j][1]) * t, frac: k / n, km: target / 1000 });
  }
  return out;
}

async function fetchRoute(a, b) {
  const j = await (await fetch(`https://router.project-osrm.org/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson`)).json();
  if (!j.routes || !j.routes[0]) throw new Error('route unavailable');
  const rt = j.routes[0];
  return { coords: rt.geometry.coordinates.map(([lng, lat]) => [lat, lng]), distance: rt.distance, duration: rt.duration };
}

async function fetchWeather(samples) {
  const out = [];
  for (let i = 0; i < samples.length; i += 10) {
    const chunk = samples.slice(i, i + 10);
    const lat = chunk.map((s) => s.lat.toFixed(4)).join(',');
    const lon = chunk.map((s) => s.lng.toFixed(4)).join(',');
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      '&hourly=temperature_2m,dew_point_2m,relative_humidity_2m,wind_speed_10m,cloud_cover,precipitation' +
      '&daily=sunrise,sunset&forecast_days=2&timezone=Asia%2FKolkata';
    const j = await (await fetch(url)).json();
    out.push(...(Array.isArray(j) ? j : [j]));
  }
  return out;
}

const sunOf = (m) => ({ rises: m.daily.sunrise.map((s) => parseLocal(s, m.utc_offset_seconds)),
                        sets: m.daily.sunset.map((s) => parseLocal(s, m.utc_offset_seconds)) });

function riskAt(i, t) {
  const m = state.met[i];
  const idx = clamp(Math.round((t - state.hours[0]) / 3.6e6), 0, state.hours.length - 1);
  const h = m.hourly;
  const f = riskFactors({ temp: h.temperature_2m[idx], dew: h.dew_point_2m[idx], wind: h.wind_speed_10m[idx],
    cloud: h.cloud_cover[idx], precip: h.precipitation[idx] ?? 0, night: nightFactor(t, m.sun.rises, m.sun.sets) });
  return { ...f, wind: h.wind_speed_10m[idx], cloud: h.cloud_cover[idx], at: t };
}

function corridorAt(departT) {
  const segs = []; let sum = 0, worst = null;
  state.samples.forEach((s, i) => {
    const r = riskAt(i, new Date(departT.getTime() + s.frac * state.route.duration * 1000));
    segs.push(r); sum += r.risk;
    if (!worst || r.risk > worst.risk) worst = { ...r, sample: s };
  });
  return { segs, worst, mean: sum / segs.length, risk: worst.risk };
}

const districtAt = (t) => riskAt(Math.floor(state.samples.length / 2), new Date(t.getTime() + 0.5 * state.route.duration * 1000)).risk;

function buildTimeline() {
  const now = Date.now();
  state.timeline = []; state.matrix = []; state.district = [];
  for (const t of state.hours) {
    const dt = t.getTime();
    if (dt < now - 1.5 * 3.6e6) continue;
    if (dt > now + 18 * 3.6e6) break;
    const c = corridorAt(t);
    state.timeline.push({ t, risk: c.risk, mean: c.mean, corridor: c });
    state.matrix.push(c.segs.map((s) => s.risk));
    state.district.push(districtAt(t));
  }
}

function bestWindow() {
  const tl = state.timeline;
  if (!tl.length) return null;
  const score = tl.map((x) => 0.7 * x.risk + 0.3 * x.mean);
  let bi = 0; score.forEach((s, i) => { if (s < score[bi]) bi = i; });
  const thr = score[bi] + 9;
  let a = bi, b = bi;
  while (a - 1 >= 0 && score[a - 1] <= thr) a--;
  while (b + 1 < score.length && score[b + 1] <= thr) b++;
  return { i: bi, risk: tl[bi].risk, t: tl[a].t, end: new Date(tl[b].t.getTime() + 3.6e6) };
}

/* ---------- map ---------- */
function initMap() {
  if (!window.L) return;
  const map = L.map('map', { zoomControl: false, scrollWheelZoom: true, attributionControl: false, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false }).setView([29.2, 76.6], 7);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', { maxZoom: 16 }).addTo(map);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', { maxZoom: 16, className: 'labels' }).addTo(map);
  state.map = map;
  state.layers = { segs: L.layerGroup().addTo(map), pins: L.layerGroup().addTo(map) };
}

function renderMap(corridor) {
  if (!state.map) return;
  const { segs, pins } = state.layers;
  segs.clearLayers();
  for (let i = 0; i < state.samples.length - 1; i++) {
    const p = state.samples[i], q = state.samples[i + 1];
    const r = (corridor.segs[i].risk + corridor.segs[i + 1].risk) / 2;
    const color = band(r).color;
    const line = [[p.lat, p.lng], [q.lat, q.lng]];
    L.polyline(line, { color, weight: 30, opacity: 0.34, lineCap: 'round', className: 'glow' }).addTo(segs);
    L.polyline(line, { color, weight: 9, opacity: 0.26, lineCap: 'round' }).addTo(segs);
    L.polyline(line, { color, weight: 4, opacity: 1, lineCap: 'round', className: 'seg' }).addTo(segs);
  }
  pins.clearLayers();
  const w = corridor.worst.sample;
  L.marker([w.lat, w.lng], {
    interactive: false,
    icon: L.divIcon({ className: '', html: '<div class="pulse-dot"><i></i></div>', iconSize: [10, 10] }),
  }).addTo(pins);
}

/* ---------- strip ---------- */
function drawStrip() {
  const cv = $('strip');
  if (!cv || !state.matrix.length) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const padL = 44, padR = 6, padT = 4, padB = 14;
  const cols = state.timeline.length, rows = state.samples.length - 1;
  const cw = (W - padL - padR) / cols, ch = (H - padT - padB) / rows;
  for (let j = 0; j < cols; j++) {
    for (let i = 0; i < rows; i++) {
      const r = state.matrix[j][i];
      ctx.fillStyle = '#050d14';
      ctx.fillRect(padL + j * cw, padT + i * ch, Math.max(1, cw - 1.2), Math.max(1, ch - 1.2));
      ctx.fillStyle = rgba(band(r).color, 0.06 + 0.92 * Math.pow(r / 100, 1.05));
      ctx.fillRect(padL + j * cw, padT + i * ch, Math.max(1, cw - 1.2), Math.max(1, ch - 1.2));
    }
  }
  const x = padL + state.idx * cw + cw / 2;
  const grad = ctx.createLinearGradient(0, padT, 0, H - padB);
  grad.addColorStop(0, 'rgba(244,251,255,0)'); grad.addColorStop(.5, 'rgba(244,251,255,.95)'); grad.addColorStop(1, 'rgba(244,251,255,0)');
  ctx.strokeStyle = grad; ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(x, padT - 2); ctx.lineTo(x, H - padB + 2); ctx.stroke();
  ctx.font = '9.5px ui-monospace,monospace';
  const step = W < 560 ? 4 : 2;
  for (let j = 0; j < cols; j++) {
    if (j % step) continue;
    ctx.fillStyle = j === state.idx ? '#eaf4fb' : 'rgba(147,169,186,.8)';
    ctx.textAlign = 'center';
    ctx.fillText(hm.format(state.timeline[j].t), padL + j * cw + cw / 2, H - 3);
  }
  ctx.textAlign = 'right'; ctx.fillStyle = 'rgba(147,169,186,.7)';
  const total = state.route.distance / 1000;
  ctx.fillText(`${Math.round(total)} km`, padL - 6, H - padB - 1);
  ctx.fillText('0 km', padL - 6, padT + 8);
}

/* ---------- render ---------- */
function tweenRisk(target, animate = true) {
  const el = $('riskNum');
  cancelAnimationFrame(state.tween);
  if (!animate) { state.shownRisk = target; el.textContent = Math.round(target); return; }
  const from = state.shownRisk, start = performance.now(), dur = 420;
  const step = (now) => {
    const k = clamp((now - start) / dur, 0, 1);
    const eased = 1 - Math.pow(1 - k, 3);
    state.shownRisk = from + (target - from) * eased;
    el.textContent = Math.round(state.shownRisk);
    if (k < 1) state.tween = requestAnimationFrame(step);
  };
  state.tween = requestAnimationFrame(step);
}

function render(animate = true) {
  const entry = state.timeline[state.idx];
  if (!entry) return;
  const c = entry.corridor, b = band(c.risk), w = bestWindow();

  const heroEl = $('heroTime');
  if (animate) {
    heroEl.classList.add('swap');
    setTimeout(() => { heroEl.textContent = hm.format(w.t); heroEl.classList.remove('swap'); }, 180);
  } else heroEl.textContent = hm.format(w.t);

  tweenRisk(c.risk, animate);
  $('riskBand').textContent = b.label;
  $('riskBand').style.color = b.color;
  $('riskNum').style.color = b.color;

  const delta = Math.round(c.risk - w.risk);
  $('heroSub').innerHTML = delta > 4
    ? `Fog closes at km ${Math.round(c.worst.sample.km)} from ${hm.format(c.worst.at)}. Leaving at ${hm.format(entry.t)} puts you in <b>${Math.round(c.risk)}%</b> risk there; at ${hm.format(w.t)} the worst point is <b>${Math.round(w.risk)}%</b>.`
    : `Leaving at ${hm.format(entry.t)} is already the floor tonight: <b>${Math.round(w.risk)}%</b> at the worst point, km ${Math.round(c.worst.sample.km)}.`;

  $('riskNote').textContent = `km ${Math.round(c.worst.sample.km)} · crossed ${hm.format(c.worst.at)} · clear ${hm.format(w.t)}–${hm.format(w.end)}`;
  $('dSpread').textContent = `${c.worst.spread.toFixed(1)} °C`;
  $('dWind').textContent = `${Math.round(c.worst.wind)} km/h`;
  $('dCloud').textContent = `${Math.round(c.worst.cloud)}%`;
  $('dVis').textContent = kmText(visibilityM(c.risk) / 1000);

  const dist = state.district[state.idx], gap = Math.round(c.risk - dist);
  $('gap').textContent = gap > 15
    ? `District bulletin reads ${Math.round(dist)}% for the whole district. The corridor is ${gap} points worse at km ${Math.round(c.worst.sample.km)}.`
    : `District and corridor agree within ${Math.abs(gap)} points tonight.`;

  $('date').textContent = `${dayFmt.format(entry.t)} · depart ${hm.format(entry.t)}`;
  $('departLabel').textContent = `${hm.format(entry.t)} · ${Math.round(c.risk)}%`;
  $('stripCap').textContent = `${hm.format(entry.t)} departure · worst ${Math.round(c.risk)}% at km ${Math.round(c.worst.sample.km)}`;
  $('fog').style.opacity = (0.16 + (c.risk / 100) * 0.42).toFixed(2);

  renderMap(c);
  drawStrip();
}

function setIndex(i, animate = true) {
  state.idx = clamp(i, 0, state.timeline.length - 1);
  $('depart').value = state.idx;
  render(animate);
}

/* ---------- share card ---------- */
function shareCard() {
  const entry = state.timeline[state.idx];
  if (!entry) return;
  const c = entry.corridor, b = band(c.risk), w = bestWindow();
  const W = 1080, H = 1350;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, '#061019'); g.addColorStop(.55, '#010306'); g.addColorStop(1, '#05141d');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W * .75, H * .12, 0, W * .75, H * .12, W * .9);
  glow.addColorStop(0, 'rgba(142,230,255,.16)'); glow.addColorStop(1, 'rgba(1,3,6,0)');
  ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = '#8ee6ff'; ctx.font = '500 24px ui-monospace,monospace';
  ctx.fillText('F O G   M O D E', 72, 104);
  ctx.fillStyle = '#eaf4fb'; ctx.font = '600 58px Inter,system-ui,sans-serif';
  ctx.fillText(PRESETS[+$('routeSelect').value].label, 72, 200);
  ctx.fillStyle = 'rgba(147,169,186,.95)'; ctx.font = '400 28px Inter,system-ui,sans-serif';
  ctx.fillText(`${dayFmt.format(entry.t)} · depart ${hm.format(entry.t)} · ${Math.round(state.route.distance / 1000)} km`, 72, 250);
  ctx.fillStyle = 'rgba(142,230,255,.85)'; ctx.font = '500 20px ui-monospace,monospace';
  ctx.fillText('LEAVE BY', 72, 392);
  ctx.fillStyle = '#f4fbff'; ctx.font = '300 140px ui-monospace,monospace';
  ctx.fillText(hm.format(w.t), 64, 520);
  ctx.fillStyle = b.color; ctx.font = '600 42px Inter,system-ui,sans-serif';
  ctx.fillText(`${Math.round(c.risk)}% ${b.label.toLowerCase()} at km ${Math.round(c.worst.sample.km)}`, 72, 600);
  ctx.fillStyle = 'rgba(147,169,186,.9)'; ctx.font = '400 26px Inter,system-ui,sans-serif';
  ctx.fillText(`spread ${c.worst.spread.toFixed(1)} °C · wind ${Math.round(c.worst.wind)} km/h · cloud ${Math.round(c.worst.cloud)}%`, 72, 650);

  const sx = 72, sy = 730, sw = W - 144, sh = 380;
  const cols = state.timeline.length, rows = state.samples.length - 1;
  const cw = sw / cols, ch = sh / rows;
  for (let j = 0; j < cols; j++) {
    for (let i = 0; i < rows; i++) {
      const r = state.matrix[j][i];
      ctx.fillStyle = rgba(band(r).color, 0.06 + 0.92 * Math.pow(r / 100, 1.05));
      ctx.fillRect(sx + j * cw, sy + i * ch, Math.max(1, cw - 1.2), Math.max(1, ch - 1.2));
    }
  }
  ctx.strokeStyle = 'rgba(244,251,255,.92)'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(sx + state.idx * cw + cw / 2, sy - 8); ctx.lineTo(sx + state.idx * cw + cw / 2, sy + sh + 8); ctx.stroke();
  ctx.fillStyle = 'rgba(147,169,186,.85)'; ctx.font = '400 24px ui-monospace,monospace';
  ctx.fillText(hm.format(state.timeline[0].t), sx, sy + sh + 46);
  ctx.textAlign = 'right';
  ctx.fillText(hm.format(new Date(state.timeline[cols - 1].t.getTime() + 3.6e6)), sx + sw, sy + sh + 46);
  ctx.textAlign = 'left';
  ctx.fillStyle = 'rgba(147,169,186,.75)'; ctx.font = '400 24px Inter,system-ui,sans-serif';
  ctx.fillText('radiation fog risk, kilometre by hour · open-meteo forecast', 72, H - 84);
  ctx.fillStyle = '#8ee6ff'; ctx.font = '500 26px ui-monospace,monospace';
  ctx.fillText('fog-mode.pages.dev', 72, H - 44);

  cv.toBlob(async (blob) => {
    const url = URL.createObjectURL(blob);
    if (location.hash === '#card') {
      document.querySelectorAll('.top,.hero,.readout,.controls,.stripwrap').forEach((el) => (el.style.display = 'none'));
      const img = new Image();
      img.src = url;
      img.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#010306;z-index:99';
      document.body.appendChild(img);
      return;
    }
    const a = document.createElement('a');
    a.href = url; a.download = `fog-mode-${hm.format(entry.t).replace(':', '')}.png`; a.click();
    try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); $('share').textContent = 'card copied'; }
    catch { $('share').textContent = 'card saved'; }
    setTimeout(() => ($('share').textContent = 'share this night'), 2600);
  }, 'image/png');
}

/* ---------- load ---------- */
async function load(presetIdx) {
  const p = PRESETS[presetIdx];
  $('feedText').textContent = 'loading corridor';
  try {
    const route = await fetchRoute(p.from, p.to);
    state.route = route;
    state.samples = resample(route.coords, 22);
    const met = await fetchWeather(state.samples);
    const off = met[0].utc_offset_seconds;
    state.met = met.map((m) => ({ ...m, sun: sunOf(m) }));
    state.hours = met[0].hourly.time.map((t) => parseLocal(t, off));
    buildTimeline();
    state.idx = 0;
    $('depart').max = state.timeline.length - 1;
    if (state.map) { state.map.invalidateSize(); state.map.fitBounds(route.coords, { padding: [70, 70] }); }
    render(false);
    $('feedText').textContent = `synced ${hm.format(new Date())} IST · open-meteo`;
    if (location.hash === '#card') shareCard();
  } catch (e) {
    $('feedText').textContent = 'feed unreachable';
    console.error(e);
  }
}

function boot() {
  const sel = $('routeSelect');
  PRESETS.forEach((p, i) => sel.add(new Option(p.label, i)));
  initMap();
  sel.addEventListener('change', () => load(+sel.value));
  $('depart').addEventListener('input', (e) => setIndex(+e.target.value));
  $('strip').addEventListener('click', (e) => {
    const rect = $('strip').getBoundingClientRect();
    const padL = 44, padR = 6;
    const cw = (rect.width - padL - padR) / state.timeline.length;
    setIndex(Math.floor((e.clientX - rect.left - padL) / cw));
  });
  $('share').addEventListener('click', shareCard);
  $('play').addEventListener('click', () => {
    if (state.playing) { clearInterval(state.playing); state.playing = null; $('play').classList.remove('on'); $('play').textContent = '▶'; return; }
    $('play').classList.add('on'); $('play').textContent = '❚❚';
    state.playing = setInterval(() => setIndex(state.idx + 1 >= state.timeline.length ? 0 : state.idx + 1), 1100);
  });
  window.addEventListener('resize', drawStrip);
  load(0);
}

boot();
