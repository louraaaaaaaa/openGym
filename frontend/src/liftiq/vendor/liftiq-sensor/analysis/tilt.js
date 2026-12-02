// VENDORED FROM packages/liftiq-sensor@0.1.0 — do not edit (run tools/vendor-sensor.mjs)
// SPDX-License-Identifier: AGPL-3.0-or-later
// Offline tilt analysis for ROTARY mounts (lat pulldown arm, T-bar lever): the sensor swings with the
// moving part, so the direction of gravity in the sensor frame changes once per rep. Pure ES module.
// Method (validated on the gym session of 2026-11-23, see docs/TILT_COUNTER_PLAN.md):
//   smooth the accelerometer (0.3 s), angle to the resting gravity direction (first second), one peak per rep.
//   Peaks need prominence >= 3 deg and >= 0.6 x the 75th percentile of the prominences; 1.2 s refractory.
//   Owner rule: a first excursion that starts from the resting angle (the pull from rest) never counts.
import { normalizeSamples, median } from './pulses.js';

export const TILT_DEFAULTS = Object.freeze({
  windowS: 0.3,
  minProminenceDeg: 3,
  relProminence: 0.6, // of the 75th percentile of the prominences
  refractoryS: 1.2,
  hystDeg: 3, // trough search hysteresis
  fromRestRatio: 0.5,
  minWorkingLevelDeg: 4,
  includeFromRest: false,
});

const DEG = 180 / Math.PI;

function smooth(vals, k) {
  const n = vals.length;
  const left = k >> 1;
  const out = new Float64Array(n);
  let acc = 0;
  const at = (i) => vals[Math.min(n - 1, Math.max(0, i))];
  for (let j = 0; j < k; j++) acc += at(j - left);
  out[0] = acc / k;
  for (let i = 1; i < n; i++) {
    acc += at(i - left + k - 1) - at(i - left - 1);
    out[i] = acc / k;
  }
  return out;
}

function percentile(arr, q) {
  const a = [...arr].sort((x, y) => x - y);
  const pos = ((a.length - 1) * q) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return a[lo] + (a[hi] - a[lo]) * (pos - lo);
}

/** Local maxima, plateaus reported at their (lower) midpoint, like scipy.signal.argrelmax with plateaus. */
function localMaxima(x) {
  const out = [];
  let i = 1;
  const end = x.length - 1;
  while (i < end) {
    if (x[i - 1] < x[i]) {
      let ahead = i + 1;
      while (ahead < end && x[ahead] === x[i]) ahead++;
      if (x[ahead] < x[i]) {
        out.push((i + ahead - 1) >> 1);
        i = ahead;
      }
    }
    i++;
  }
  return out;
}

/** Keep the highest peaks first and drop any within `distance` samples of a kept one (scipy order). */
function byDistance(peaks, x, distance) {
  const order = peaks.map((_, k) => k).sort((a, b) => x[peaks[a]] - x[peaks[b]] || a - b);
  const keep = new Array(peaks.length).fill(true);
  for (let o = order.length - 1; o >= 0; o--) {
    const i = order[o];
    if (!keep[i]) continue;
    for (let j = i - 1; j >= 0 && peaks[i] - peaks[j] < distance; j--) keep[j] = false;
    for (let j = i + 1; j < peaks.length && peaks[j] - peaks[i] < distance; j++) keep[j] = false;
  }
  return peaks.filter((_, k) => keep[k]);
}

function prominence(x, p) {
  let lMin = x[p];
  let leftBase = p;
  for (let i = p; i >= 0 && x[i] <= x[p]; i--) {
    if (x[i] < lMin) { lMin = x[i]; leftBase = i; }
  }
  let rMin = x[p];
  let rightBase = p;
  for (let i = p; i < x.length && x[i] <= x[p]; i++) {
    if (x[i] < rMin) { rMin = x[i]; rightBase = i; }
  }
  return { prom: x[p] - Math.max(lMin, rMin), leftBase, rightBase };
}

/** Angle of the trough the upswing to peak p started from. */
function troughBefore(ang, p, hyst) {
  let lo = ang[p];
  for (let j = p - 1; j >= 0; j--) {
    lo = Math.min(lo, ang[j]);
    if (ang[j] > lo + hyst) break;
  }
  return lo;
}

function emptyResult(warning) {
  return { method: 'tilt', unit: 'deg', reps: [], fromRestPull: null, repCount: 0, totalExcursions: 0, metrics: metricsFor([]), series: { t: [], angle: [], rate: [] }, warnings: [warning] };
}

function metricsFor(reps) {
  const m = { meanRomDeg: null, meanPeakSpeedDegS: null, speedLossPct: null, meanPeriodS: null };
  if (!reps.length) return m;
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  m.meanRomDeg = mean(reps.map((r) => r.romDeg));
  m.meanPeakSpeedDegS = mean(reps.map((r) => r.peakSpeedDegS));
  const per = reps.map((r) => r.timeToNextS).filter((x) => x);
  if (per.length) m.meanPeriodS = mean(per);
  if (reps.length >= 4) {
    const a = mean(reps.slice(0, 2).map((r) => r.peakSpeedDegS));
    const b = mean(reps.slice(-2).map((r) => r.peakSpeedDegS));
    m.speedLossPct = (100 * (a - b)) / a;
  }
  return m;
}

/** Tilt angle (deg) of every sample from the resting orientation, plus its rate. Shared by the analysis and the mount detector. */
export function tiltSeries(samples, options = {}) {
  const o = { ...TILT_DEFAULTS, ...options };
  let s = normalizeSamples(samples);
  s = s.filter((p, i) => i === 0 || p.t > s[i - 1].t);
  if (s.length < 25) return { error: 'too few samples' };
  const n = s.length;
  const t = Float64Array.from(s, (p) => p.t);
  const diffs = [];
  for (let i = 1; i < n; i++) diffs.push(t[i] - t[i - 1]);
  const dt = median(diffs);
  if (!(dt > 0)) return { error: 'bad sample times' };
  const k = Math.max(3, Math.floor(o.windowS / dt));
  const sm = [smooth(Float64Array.from(s, (p) => p.ax), k), smooth(Float64Array.from(s, (p) => p.ay), k), smooth(Float64Array.from(s, (p) => p.az), k)];
  const u = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  for (let i = 0; i < n; i++) {
    const m = Math.hypot(sm[0][i], sm[1][i], sm[2][i]) || 1;
    for (let c = 0; c < 3; c++) u[c][i] = sm[c][i] / m;
  }
  const nRef = Math.max(3, Math.floor(1 / dt));
  const u0 = [0, 1, 2].map((c) => median(Array.from(u[c].subarray(0, nRef))));
  const u0n = Math.hypot(...u0) || 1;
  const ang = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const dot = (u[0][i] * u0[0] + u[1][i] * u0[1] + u[2][i] * u0[2]) / u0n;
    ang[i] = Math.acos(Math.min(1, Math.max(-1, dot))) * DEG;
  }
  const rate = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1);
    const b = Math.min(n - 1, i + 1);
    rate[i] = Math.abs((ang[b] - ang[a]) / (t[b] - t[a] || dt));
  }
  return { t, ang, rate, dt, n };
}

export function analyzeTiltSet(samples, options = {}) {
  const o = { ...TILT_DEFAULTS, ...options };
  const warnings = [];
  const ts = tiltSeries(samples, o);
  if (ts.error) return emptyResult(ts.error);
  const { t, ang, rate, dt, n } = ts;

  const distance = Math.floor(o.refractoryS / dt);
  const cand = byDistance(localMaxima(ang), ang, distance);
  const found = [];
  for (const p of cand) {
    const pr = prominence(ang, p);
    if (pr.prom >= o.minProminenceDeg) found.push({ p, ...pr });
  }
  const cutoff = found.length ? o.relProminence * percentile(found.map((f) => f.prom), 75) : 0;
  const reps = found.filter((f) => f.prom >= cutoff).map((f, i) => {
    let wmax = 0;
    for (let j = 0; j < n; j++) {
      if (t[j] >= t[f.p] - 1.5 && t[j] <= t[f.p] + 1.5 && rate[j] > wmax) wmax = rate[j];
    }
    return {
      n: i + 1, t: t[f.p], romDeg: f.prom, peakDeg: ang[f.p], peakSpeedDegS: wmax,
      riseS: t[f.p] - t[f.leftBase], fallS: t[f.rightBase] - t[f.p], t0: t[f.leftBase], t1: t[f.rightBase],
      fromDeg: troughBefore(ang, f.p, o.hystDeg), toDeg: ang[f.rightBase], fromRest: false, timeToNextS: null,
    };
  });
  if (reps.length >= 4) {
    const base = median(reps.slice(1).map((r) => r.fromDeg));
    if (base > o.minWorkingLevelDeg && reps[0].fromDeg < o.fromRestRatio * base) reps[0].fromRest = true;
  } else if (reps.length) warnings.push('fewer than 4 excursions: the pull from rest was not assessed');
  reps.forEach((r, i) => { r.timeToNextS = i + 1 < reps.length ? reps[i + 1].t - r.t : null; });
  if (t[n - 1] - t[0] < 5) warnings.push('recording shorter than 5 s');

  const counted = reps.filter((r) => o.includeFromRest || !r.fromRest);
  return {
    method: 'tilt', unit: 'deg', reps: counted, fromRestPull: reps[0] && reps[0].fromRest ? reps[0] : null,
    repCount: counted.length, totalExcursions: reps.length, metrics: metricsFor(counted),
    series: { t: Array.from(t), angle: Array.from(ang), rate: Array.from(rate) }, warnings,
  };
}
