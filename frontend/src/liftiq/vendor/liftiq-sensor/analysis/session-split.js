// VENDORED FROM packages/liftiq-sensor@0.1.0 — do not edit (run tools/vendor-sensor.mjs)
// SPDX-License-Identifier: AGPL-3.0-or-later
// Station sessions (docs/SESSION_RECORDING_DESIGN.md): the sensor stays on one machine for a whole visit, possibly
// several people taking turns. This module splits that one continuous recording into sets and assigns them to people.
// Pure ES module: no DOM, no BLE, no dependencies.
//
//   activity   rolling standard deviation of each accelerometer axis over `windowS`, the largest of the three.
//              Still sensor: 0.01-0.03 m/s^2; during a set: 0.3-0.9 (gym data 2026-11-20/23).
//   set        activity above `activeStd`, with pauses shorter than `restMinS` bridged; padded by `padS` of the
//              still time around it (the gravity / resting-angle reference of the rep analysis).
//   not a set  shorter than `minSetS`, or fewer than `minReps` reps (pin change, loading plates, bumping the machine).
//              Kept with `isSet: false` and a reason, so the review can restore it.
import { normalizeSamples } from './pulses.js';
import { analyzeByMount } from './auto.js';

export const SPLIT_DEFAULTS = Object.freeze({
  windowS: 1.0,
  activeStd: 0.1,
  restMinS: 8,
  minSetS: 4,
  minReps: 2,
  padS: 2,
});

/** Activity series (m/s^2): max over the axes of the centred rolling standard deviation. */
export function activitySeries(samples, options = {}) {
  const o = { ...SPLIT_DEFAULTS, ...options };
  const s = normalizeSamples(samples);
  const n = s.length;
  const act = new Float64Array(n);
  if (n < 2) return { t: Float64Array.from(s, (p) => p.t), act, samples: s };
  const dt = (s[n - 1].t - s[0].t) / (n - 1) || 0.02;
  const half = Math.max(1, Math.round(o.windowS / dt / 2));
  const axes = ['ax', 'ay', 'az'];
  const sum = axes.map(() => new Float64Array(n + 1));
  const sq = axes.map(() => new Float64Array(n + 1));
  for (let i = 0; i < n; i++) {
    axes.forEach((k, j) => { sum[j][i + 1] = sum[j][i] + s[i][k]; sq[j][i + 1] = sq[j][i] + s[i][k] ** 2; });
  }
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - half);
    const b = Math.min(n, i + half + 1);
    const m = b - a;
    let best = 0;
    for (let j = 0; j < 3; j++) {
      const mu = (sum[j][b] - sum[j][a]) / m;
      best = Math.max(best, Math.sqrt(Math.max(0, (sq[j][b] - sq[j][a]) / m - mu * mu)));
    }
    act[i] = best;
  }
  return { t: Float64Array.from(s, (p) => p.t), act, samples: s };
}

/** Active segments [{ i0, i1, tStart, tEnd }] (sample indices, inclusive), pauses < restMinS bridged, padded. */
export function findSegments(samples, options = {}) {
  const o = { ...SPLIT_DEFAULTS, ...options };
  const { t, act, samples: s } = activitySeries(samples, o);
  const runs = [];
  let start = -1;
  for (let i = 0; i < act.length; i++) {
    if (act[i] > o.activeStd) { if (start < 0) start = i; } else if (start >= 0) { runs.push([start, i - 1]); start = -1; }
  }
  if (start >= 0) runs.push([start, act.length - 1]);
  const merged = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && t[r[0]] - t[last[1]] < o.restMinS) last[1] = r[1];
    else merged.push([...r]);
  }
  const segments = merged.map(([a, b], k) => {
    const lo = k > 0 ? merged[k - 1][1] + 1 : 0;
    const hi = k + 1 < merged.length ? merged[k + 1][0] - 1 : t.length - 1;
    let i0 = a;
    while (i0 > lo && t[a] - t[i0 - 1] <= o.padS) i0--;
    let i1 = b;
    while (i1 < hi && t[i1 + 1] - t[b] <= o.padS) i1++;
    return { i0, i1, tStart: t[i0], tEnd: t[i1], activeStart: t[a], activeEnd: t[b] };
  });
  return { segments, samples: s, t, act };
}

/**
 * Split a session into sets and analyse each one.
 * options: split thresholds (SPLIT_DEFAULTS), mount ('stack' | 'rotary' | 'auto'), includeSetupPull.
 * Returns { sets: [{ index, isSet, reason, tStart, tEnd, durationS, restBeforeS, repCount, analysis, samples }], warnings }.
 * `samples` of a set keep the session clock in `t`; `analysis` times are relative to the set start.
 */
export function splitSession(samples, options = {}) {
  const { mount = 'auto', includeSetupPull, ...split } = options;
  const o = { ...SPLIT_DEFAULTS, ...split };
  const { segments, samples: s } = findSegments(samples, o);
  const warnings = [];
  if (s.length < 10) warnings.push('too few samples');
  let prevEnd = null;
  const sets = segments.map((seg) => {
    const slice = s.slice(seg.i0, seg.i1 + 1);
    // Times re-based to the set start and rounded to 1 us: the rep analysis must see the same clock as for a set recorded
    // on its own (sub-femtosecond float error from the subtraction can flip its window boundaries).
    const local = slice.map((p) => ({ t: Math.round((p.t - seg.tStart) * 1e6) / 1e6, ax: p.ax, ay: p.ay, az: p.az }));
    const durationS = seg.activeEnd - seg.activeStart;
    const restBeforeS = prevEnd === null ? null : seg.activeStart - prevEnd;
    prevEnd = seg.activeEnd;
    let analysis = null;
    let reason = '';
    if (durationS < o.minSetS) reason = `active for ${durationS.toFixed(1)} s only`;
    else {
      analysis = analyzeByMount(local, { mount, includeSetupPull });
      if (!analysis.repCount) reason = 'no rep found';
      else if (analysis.repCount < o.minReps) reason = `${analysis.repCount} rep only (handling the machine?)`;
    }
    return {
      isSet: !reason, reason, tStart: seg.tStart, tEnd: seg.tEnd, durationS, restBeforeS,
      repCount: analysis ? analysis.repCount : 0, analysis, samples: slice,
    };
  });
  let n = 0;
  for (const set of sets) set.index = set.isSet ? ++n : null;
  return { sets, warnings };
}

/**
 * Who did which set. `count` sets, `people` = list in training order. Sets go round-robin; `overrides` maps a set
 * position (0-based, among real sets) to a person index, and the rotation continues from there.
 * Returns an array of person indices, one per set.
 */
export function assignPeople(count, people, overrides = {}) {
  const k = Math.max(1, people?.length || 1);
  const out = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    const o = overrides[i];
    if (Number.isInteger(o) && o >= 0 && o < k) p = o;
    out.push(p);
    p = (p + 1) % k;
  }
  return out;
}
