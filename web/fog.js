// Radiation fog risk.
// Fog forms when the air cools to its dew point overnight under light wind and a clear sky.
// The dew point spread (T - Td) is the saturation term; wind and cloud decide whether the
// boundary layer can cool at all. Each term runs 0..1 and they multiply, so a corridor only
// goes red when every condition lines up.
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function riskFactors({ temp, dew, wind, cloud, precip = 0, night }) {
  const spread = Math.max(0, temp - dew);
  // Saturation: logistic on the spread, 50% at 1.5 C, ~88% at 0 C, ~4% at 4 C.
  const sat = 1 / (1 + Math.exp((spread - 1.5) / 0.75));
  // Wind: light mixing helps (1..8 km/h). Calm gives dew rather than deep fog, and above
  // 8 km/h the boundary layer keeps mixing dry air down and the fog breaks up.
  const windF = wind < 1 ? 0.8 : wind <= 8 ? 1 : Math.max(0.04, 1 - (wind - 8) / 16);
  // Cloud: a clear sky lets the surface radiate its heat away.
  const cloudF = clamp((85 - cloud) / 85, 0.04, 1);
  let raw = sat * windF * cloudF * night;
  // Drizzle under light wind wets the air and can fog at a wider spread.
  if (precip > 0.2 && wind < 10) raw = Math.min(1, raw * 1.25 + 0.04);
  const risk = 100 * Math.pow(clamp(raw, 0, 1), 0.8);
  return { risk, spread, sat, windF, cloudF, night };
}

export const BANDS = [
  { max: 20, label: 'Clear', color: '#38bdf8' },
  { max: 40, label: 'Mist', color: '#5eead4' },
  { max: 60, label: 'Fog', color: '#fcd34d' },
  { max: 80, label: 'Dense fog', color: '#fb7185' },
  { max: 101, label: 'Severe fog', color: '#ef4444' },
];

export const band = (risk) => BANDS.find((b) => risk < b.max) || BANDS[BANDS.length - 1];

// Indicative visibility from the risk score, Koschmieder-shaped (exponential in extinction).
export const visibilityM = (risk) =>
  Math.round(clamp(1000 * Math.exp(-0.05 * Math.max(0, risk - 25)), 30, 9000));

// How far into the cooling night we are. Cooling builds after sunset and peaks before dawn;
// fog burns off within about three hours of sunrise.
export function nightFactor(t, rises, sets) {
  const last = (arr) => arr.filter((x) => x <= t).pop();
  const rise = last(rises);
  const set = last(sets);
  const day = rise && (!set || rise > set);
  if (day) {
    const h = (t - rise) / 3.6e6;
    return clamp(1 - h / 3, 0.05, 1);
  }
  if (set) {
    const h = (t - set) / 3.6e6;
    return clamp((h - 0.5) / 5.5, 0, 1);
  }
  return 0.5;
}
