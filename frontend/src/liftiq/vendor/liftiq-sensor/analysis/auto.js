// VENDORED FROM packages/liftiq-sensor@0.1.0 — do not edit (run tools/vendor-sensor.mjs)
// SPDX-License-Identifier: AGPL-3.0-or-later
// Chooses between the pulse method (cable stack: the sensor travels along gravity) and the tilt method (rotary
// mount: the sensor swings with an arm) from the exercise's `mount` setting, and gives both the same result shape.
//   mount: 'stack' | 'rotary' | 'auto'   (auto: decided from the data)
// Gym data 2026-11-23: stack sets never tilted more than 10 deg (95th percentile 2 deg), rotary sets reached 18-55 deg.
import { analyzeSet } from './pulses.js';
import { createLiveCounter } from './live-counter.js';
import { analyzeTiltSet, tiltSeries } from './tilt.js';
import { createTiltLiveCounter } from './tilt-live-counter.js';

export const MOUNTS = Object.freeze(['stack', 'rotary', 'auto']);
export const AUTO_TILT_P95_DEG = 8; // offline: 95th percentile of the tilt angle over the set
export const AUTO_TILT_LIVE_DEG = 12; // live: tilt angle reached so far

export function normalizeMount(m) {
  return MOUNTS.includes(m) ? m : 'auto';
}

/** 'pulse' or 'tilt' for a finished set. */
export function chooseMethod(samples, mount = 'auto') {
  const m = normalizeMount(mount);
  if (m === 'stack') return 'pulse';
  if (m === 'rotary') return 'tilt';
  const ts = tiltSeries(samples);
  if (ts.error) return 'pulse';
  const a = Array.from(ts.ang).sort((x, y) => x - y);
  return a[Math.floor(a.length * 0.95)] >= AUTO_TILT_P95_DEG ? 'tilt' : 'pulse';
}

const nz = (x) => (x === null || x === undefined ? null : x);

/** Tilt result in the pulse result's shape, so the review, history and storage code needs no second path. */
function tiltAsPulseShape(t, includeFromRest) {
  const conv = (e, i) => ({
    n: i + 1, t: e.t, vPeak: e.peakSpeedDegS, upstrokeCm: e.romDeg, upstrokeS: e.riseS, timeToNextS: e.timeToNextS,
    setup: Boolean(e.fromRest), tStart: e.t0, tEnd: e.t1,
  });
  const seen = new Set();
  const all = (t.fromRestPull ? [t.fromRestPull] : []).concat(t.reps)
    .filter((e) => !seen.has(e.t) && seen.add(e.t))
    .sort((a, b) => a.t - b.t).map(conv);
  all.forEach((p, i) => { p.n = i + 1; });
  const setupPull = all.find((p) => p.setup) || null;
  const reps = all.filter((p) => includeFromRest || !p.setup);
  const m = t.metrics;
  return {
    method: 'tilt', unit: 'deg', reps, setupPull, repCount: reps.length, totalPulses: all.length,
    metrics: {
      meanPeakVelocity: nz(m.meanPeakSpeedDegS), velocityLossPct: nz(m.speedLossPct), meanUpstrokeCm: nz(m.meanRomDeg),
      meanRepPeriodS: nz(m.meanPeriodS), repPeriodTrend: null,
    },
    series: { t: t.series.t, aVert: t.series.angle, v: t.series.angle },
    warnings: t.warnings, gravity: null, rejected: [],
  };
}

/** Offline analysis for either mount. `includeSetupPull` also means "include the pull from rest" for tilt sets. */
export function analyzeByMount(samples, options = {}) {
  const { mount = 'auto', includeSetupPull, ...rest } = options;
  const method = chooseMethod(samples, mount);
  if (method === 'tilt') {
    const t = analyzeTiltSet(samples, { ...rest, includeFromRest: true });
    return tiltAsPulseShape(t, includeSetupPull === true);
  }
  const a = analyzeSet(samples, { ...rest, includeSetupPull });
  return { ...a, method: 'pulse', unit: 'm/s' };
}

/** Live counter for either mount; with 'auto' it follows the pulse counter until the sensor has tilted AUTO_TILT_LIVE_DEG. */
export function createAutoLiveCounter({ mount = 'auto', ...options } = {}) {
  const m = normalizeMount(mount);
  const pulse = createLiveCounter(options.pulse);
  const tilt = createTiltLiveCounter(options.tilt);
  const method = () => (m === 'stack' ? 'pulse' : m === 'rotary' ? 'tilt' : tilt.maxAngleDeg >= AUTO_TILT_LIVE_DEG ? 'tilt' : 'pulse');
  return {
    push(sample) {
      const a = pulse.push(sample);
      const b = tilt.push(sample);
      const use = method() === 'tilt' ? b : a;
      const out = { count: use.count, ready: a.ready && b.ready, method: method() };
      if (use.newRep) out.newRep = use.newRep;
      return out;
    },
    get count() { return method() === 'tilt' ? tilt.count : pulse.count; },
    get ready() { return pulse.ready && tilt.ready; },
    get method() { return method(); },
  };
}
