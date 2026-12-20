import { riskFactors, band, visibilityM, nightFactor, clamp } from './fog.js';

const TZ = 'Asia/Kolkata';
const $ = (id) => document.getElementById(id);
const hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' });

const PRESETS = [
  { label: 'Delhi → Ludhiana', from: [28.6139, 77.209], to: [30.901, 75.8573] },
  { label: 'Delhi → Jaipur', from: [28.6139, 77.209], to: [26.9124, 75.7873] },
  { label: 'Chandigarh → Delhi', from: [30.7333, 76.7794], to: [28.6139, 77.209] },
  { label: 'Lucknow → Kanpur', from: [26.8467, 80.9462], to: [26.4499, 80.3319] },
  { label: 'Amritsar → Delhi', from: [31.634, 74.8723], to: [28.6139, 77.209] },
  { label: 'Delhi → Agra', from: [28.6139, 77.209], to: [27.1767, 78.0081] },
];

const state = {
  route: null, samples: [], met: [], hours: [], timeline: [], idx: 0, playing: null,
  map: null, layers: null, matrix: [], district: [],
};

const parseLocal = (s, off) => new Date(Date.parse(s + (s.length === 16 ? ':00Z' : 'Z')) - off * 1000);
const kmText = (km) => (km >= 1 ? `${Math.round(km)} km` : `${Math.round(km * 1000)} m`);
const rgba = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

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
  const out = [];
  let j = 0;
  for (let k = 0; k <= n; k++) {
    const target = (total * k) / n;
    while (j < cum.length - 2 && cum[j + 1] < target) j++;
    const seg = cum[j + 1] - cum[j] || 1;
    const t = clamp((target - cum[j]) / seg, 0, 1);
    out.push({
      lat: coords[j][0] + (coords[j + 1][0] - coords[j][0]) * t,
      lng: coords[j][1] + (coords[j + 1][1] - coords[j][1]) * t,
      frac: k / n, km: target / 1000,
    });
  }
  return out;
}

async function fetchRoute(a, b) {
  const url = `https://router.project-osrm.org/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson`;
  const j = await (await fetch(url)).json();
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

const sunOf = (m) => ({
  rises: m.daily.sunrise.map((s) => parseLocal(s, m.utc_offset_seconds)),
  sets: m.daily.sunset.map((s) => parseLocal(s, m.utc_offset_seconds)),
});

function riskAt(i, t) {
  const m = state.met[i];
  const idx = clamp(Math.round((t - state.hours[0]) / 3.6e6), 0, state.hours.length - 1);
  const h = m.hourly;
  const f = riskFactors({
    temp: h.temperature_2m[idx], dew: h.dew_point_2m[idx], wind: h.wind_speed_10m[idx],
    cloud: h.cloud_cover[idx], precip: h.precipitation[idx] ?? 0,
    night: nightFactor(t, m.sun.rises, m.sun.sets),
  });
  return { ...f, temp: h.temperature_2m[idx], dew: h.dew_point_2m[idx], wind: h.wind_speed_10m[idx], cloud: h.cloud_cover[idx], at: t };
}

function corridorAt(departT) {
  const segs = [];
  let sum = 0, worst = null;
  for (let i = 0; i < state.samples.length; i++) {
    const s = state.samples[i];
    const r = riskAt(i, new Date(departT.getTime() + s.frac * state.route.duration * 1000));
    segs.push(r); sum += r.risk;
    if (!worst || r.risk > worst.risk) worst = { ...r, sample: s };
  }
  return { segs, worst, mean: sum / segs.length, risk: worst.risk };
}

const districtAt = (departT) =>
  riskAt(Math.floor(state.samples.length / 2), new Date(departT.getTime() + 0.5 * state.route.duration * 1000)).risk;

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
  const score = tl.map((x, i) => 0.7 * x.risk + 0.3 * x.mean);
  let bi = 0;
  score.forEach((s, i) => { if (s < score[bi]) bi = i; });
  const thr = score[bi] + 9;
  let a = bi, b = bi;
  while (a - 1 >= 0 && score[a - 1] <= thr) a--;
  while (b + 1 < score.length && score[b + 1] <= thr) b++;
  return { i: bi, a, b, risk: tl[bi].risk, t: tl[a].t, end: new Date(tl[b].t.getTime() + 3.6e6) };
}

/* ---------- map ---------- */
function initMap() {
  if (!window.L) return;
  const map = L.map('map', { zoomControl: false, scrollWheelZoom: true }).setView([29.2, 76.6], 7);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ', maxZoom: 16,
  }).addTo(map);
  L.control.zoom({ position: 'bottomright' }).addTo(map);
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
    L.polyline(line, { color, weight: 16, opacity: 0.14, lineCap: 'round' }).addTo(segs);
    L.polyline(line, { color, weight: 4, opacity: 0.95, lineCap: 'round' }).addTo(segs);
  }
  pins.clearLayers();
  const [a, b] = PRESETS[+$('routeSelect').value].label.split('→').map((s) => s.trim());
  const f = state.samples[0], l = state.samples[state.samples.length - 1];
  L.marker([f.lat, f.lng], { icon: L.divIcon({ className: '', html: `<div class="pin">${a}</div>`, iconSize: [0, 0] }) }).addTo(pins);
  L.marker([l.lat, l.lng], { icon: L.divIcon({ className: '', html: `<div class="pin">${b}</div>`, iconSize: [0, 0] }) }).addTo(pins);
}

/* ---------- corridor strip ---------- */
function drawStrip() {
  const cv = $('strip');
  if (!cv || !state.matrix.length) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const padL = 46, padR = 10, padT = 10, padB = 22;
  const cols = state.timeline.length, rows = state.samples.length - 1;
  const cw = (W - padL - padR) / cols, ch = (H - padT - padB) / rows;

  for (let j = 0; j < cols; j++) {
    for (let i = 0; i < rows; i++) {
      const r = state.matrix[j][i];
      const b = band(r);
      ctx.fillStyle = '#0a1520';
      ctx.fillRect(padL + j * cw, padT + i * ch, Math.max(1, cw - 1.5), Math.max(1, ch - 1.5));
      ctx.fillStyle = rgba(b.color, 0.12 + 0.85 * Math.pow(r / 100, 1.15));
      ctx.fillRect(padL + j * cw, padT + i * ch, Math.max(1, cw - 1.5), Math.max(1, ch - 1.5));
    }
  }

  // selected departure column
  ctx.strokeStyle = 'rgba(233,246,255,.9)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(padL + state.idx * cw + cw / 2, padT - 4);
  ctx.lineTo(padL + state.idx * cw + cw / 2, H - padB + 2);
  ctx.stroke();

  ctx.font = '10px ui-monospace,monospace';
  ctx.fillStyle = 'rgba(139,163,187,.85)';
  ctx.textAlign = 'center';
  for (let j = 0; j < cols; j++) {
    if (j % 2 === 0 || j === state.idx) {
      ctx.fillStyle = j === state.idx ? '#e9f1fa' : 'rgba(139,163,187,.7)';
      ctx.fillText(hm.format(state.timeline[j].t), padL + j * cw + cw / 2, H - 6);
    }
  }
  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(139,163,187,.7)';
  const total = state.route.distance / 1000;
  [0, Math.round(total / 2), Math.round(total)].forEach((km, i) => {
    const y = padT + (i / 2) * (rows * ch);
    ctx.fillText(`${km} km`, padL - 8, clamp(y + (i === 0 ? 8 : i === 2 ? -2 : 4), 10, H - padB));
  });
}

/* ---------- render ---------- */
function render() {
  const entry = state.timeline[state.idx];
  if (!entry) return;
  const c = entry.corridor;
  const b = band(c.risk);

  $('riskNum').textContent = Math.round(c.risk);
  $('riskNum').style.color = b.color;
  $('riskBand').textContent = b.label;
  $('riskBand').style.color = b.color;
  $('departTime').textContent = hm.format(entry.t);
  $('departDay').textContent = dayFmt.format(entry.t);
  $('riskNote').textContent = `Worst stretch km ${Math.round(c.worst.sample.km)}, crossed at ${hm.format(c.worst.at)}. Spread there ${c.worst.spread.toFixed(1)} °C.`;

  const w = bestWindow();
  if (w) {
    $('leaveBy').textContent = `Leave ${hm.format(w.t)}`;
    const delta = Math.round(c.risk - w.risk);
    const span = `${hm.format(w.t)} to ${hm.format(w.end)}`;
    $('leaveBySub').textContent = delta > 4
      ? `Clear ${span}. Exposure drops to ${Math.round(w.risk)}% from ${Math.round(c.risk)}% at this departure.`
      : `This departure is already at the floor: ${Math.round(w.risk)}% at the worst point.`;
  }

  const dist = state.district[state.idx];
  const db = band(dist);
  $('bDistrict').textContent = `${db.label} ${Math.round(dist)}%`;
  $('bDistrict').style.color = db.color;
  $('bCorridor').textContent = `${b.label} ${Math.round(c.risk)}%`;
  $('bCorridor').style.color = b.color;
  const gap = Math.round(c.risk - dist);
  $('bGap').textContent = gap > 15
    ? `One number for the district misses the corridor by ${gap} points at km ${Math.round(c.worst.sample.km)}.`
    : `District and corridor agree within ${Math.abs(gap)} points tonight.`;

  $('dSpread').textContent = c.worst.spread.toFixed(1);
  $('dWind').textContent = Math.round(c.worst.wind);
  $('dCloud').textContent = Math.round(c.worst.cloud);
  $('dVis').textContent = kmText(visibilityM(c.risk) / 1000);

  $('hudRoute').textContent = PRESETS[+$('routeSelect').value].label;
  $('hudMeta').textContent = `${Math.round(state.route.distance / 1000)} km · ${Math.round(state.route.duration / 60)} min drive`;
  $('stripSub').textContent = `${hm.format(entry.t)} departure · ${b.label.toLowerCase()} at the worst point`;
  $('fog').style.opacity = (0.22 + (c.risk / 100) * 0.62).toFixed(2);

  renderMap(c);
  drawStrip();
}

function setIndex(i) {
  state.idx = clamp(i, 0, state.timeline.length - 1);
  $('depart').value = state.idx;
  render();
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
  g.addColorStop(0, '#071019'); g.addColorStop(0.55, '#04070d'); g.addColorStop(1, '#061520');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);

  const glow = ctx.createRadialGradient(W * 0.75, H * 0.15, 0, W * 0.75, H * 0.15, W * 0.9);
  glow.addColorStop(0, 'rgba(95,200,245,.16)'); glow.addColorStop(1, 'rgba(4,7,13,0)');
  ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H);

  ctx.fillStyle = '#9fe4ff';
  ctx.font = '600 26px ui-monospace,monospace';
  ctx.fillText('F O G   M O D E', 72, 108);

  ctx.fillStyle = '#e9f1fa';
  ctx.font = '600 62px Inter,system-ui,sans-serif';
  ctx.fillText(PRESETS[+$('routeSelect').value].label.replace('→', '→'), 72, 210);

  ctx.fillStyle = 'rgba(139,163,187,.95)';
  ctx.font = '400 30px Inter,system-ui,sans-serif';
  ctx.fillText(`${dayFmt.format(entry.t)} · depart ${hm.format(entry.t)} · ${Math.round(state.route.distance / 1000)} km`, 72, 262);

  ctx.fillStyle = 'rgba(159,228,255,.8)';
  ctx.font = '600 20px ui-monospace,monospace';
  ctx.fillText('LEAVE BY', 72, 400);
  ctx.fillStyle = '#eaf8ff';
  ctx.font = '700 132px ui-monospace,monospace';
  ctx.fillText(hm.format(w.t), 68, 520);

  ctx.fillStyle = b.color;
  ctx.font = '600 44px Inter,system-ui,sans-serif';
  ctx.fillText(`${Math.round(c.risk)}% · ${b.label.toLowerCase()} at km ${Math.round(c.worst.sample.km)}`, 72, 600);

  ctx.fillStyle = 'rgba(139,163,187,.9)';
  ctx.font = '400 27px Inter,system-ui,sans-serif';
  ctx.fillText(`Dew point spread ${c.worst.spread.toFixed(1)} °C · wind ${Math.round(c.worst.wind)} km/h · cloud ${Math.round(c.worst.cloud)}%`, 72, 654);

  // mini strip
  const sx = 72, sy = 730, sw = W - 144, sh = 380;
  const cols = state.timeline.length, rows = state.samples.length - 1;
  const cw = sw / cols, ch = sh / rows;
  for (let j = 0; j < cols; j++) {
    for (let i = 0; i < rows; i++) {
      const r = state.matrix[j][i], bb = band(r);
      ctx.fillStyle = rgba(bb.color, 0.12 + 0.85 * Math.pow(r / 100, 1.15));
      ctx.fillRect(sx + j * cw, sy + i * ch, Math.max(1, cw - 1.5), Math.max(1, ch - 1.5));
    }
  }
  ctx.strokeStyle = 'rgba(233,246,255,.9)'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(sx + state.idx * cw + cw / 2, sy - 8); ctx.lineTo(sx + state.idx * cw + cw / 2, sy + sh + 8); ctx.stroke();

  ctx.fillStyle = 'rgba(139,163,187,.85)';
  ctx.font = '400 24px ui-monospace,monospace';
  ctx.fillText(hm.format(state.timeline[0].t), sx, sy + sh + 46);
  ctx.textAlign = 'right';
  ctx.fillText(hm.format(new Date(state.timeline[cols - 1].t.getTime() + 3.6e6)), sx + sw, sy + sh + 46);
  ctx.textAlign = 'left';

  ctx.fillStyle = 'rgba(139,163,187,.75)';
  ctx.font = '400 24px Inter,system-ui,sans-serif';
  ctx.fillText('Radiation fog risk by kilometre and hour · open-meteo forecast', 72, H - 84);
  ctx.fillStyle = '#9fe4ff';
  ctx.font = '600 26px ui-monospace,monospace';
  ctx.fillText('fog-mode.pages.dev', 72, H - 44);

  cv.toBlob(async (blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fog-mode-${hm.format(entry.t).replace(':', '')}.png`;
    a.click();
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      $('share').textContent = 'Card copied';
    } catch { $('share').textContent = 'Card saved'; }
    setTimeout(() => ($('share').textContent = 'Share this night'), 2600);
  }, 'image/png');
}

/* ---------- load ---------- */
async function load(presetIdx) {
  const p = PRESETS[presetIdx];
  $('feedText').textContent = 'loading corridor';
  $('riskNote').textContent = 'Pulling the forecast.';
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
    if (state.map) state.map.fitBounds(route.coords, { padding: [40, 40] });
    render();
    $('feedText').textContent = `forecast synced ${hm.format(new Date())} IST · open-meteo`;
  } catch (e) {
    $('feedText').textContent = 'forecast feed unreachable';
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
    const cv = $('strip');
    const rect = cv.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const padL = 46, padR = 10;
    const cw = (rect.width - padL - padR) / state.timeline.length;
    setIndex(Math.floor((x - padL) / cw));
  });
  $('share').addEventListener('click', shareCard);
  $('play').addEventListener('click', () => {
    if (state.playing) { clearInterval(state.playing); state.playing = null; $('play').classList.remove('on'); $('play').textContent = '▶'; return; }
    $('play').classList.add('on'); $('play').textContent = '❚❚';
    state.playing = setInterval(() => setIndex(state.idx + 1 >= state.timeline.length ? 0 : state.idx + 1), 950);
  });
  window.addEventListener('resize', drawStrip);
  load(0);
}

boot();
