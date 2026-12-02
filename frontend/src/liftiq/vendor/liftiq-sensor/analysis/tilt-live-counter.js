// VENDORED FROM packages/liftiq-sensor@0.1.0 — do not edit (run tools/vendor-sensor.mjs)
// SPDX-License-Identifier: AGPL-3.0-or-later
// Causal live counter for ROTARY mounts (see analysis/tilt.js for the offline method and the rules).
// Same interface as createLiveCounter: push(sample) -> { count, ready, newRep? }. No look-ahead.
//
// One excursion = the tilt angle rises from a trough, peaks and falls back. A peak is confirmed once the angle has
// fallen by `fallFraction` of its rise. The count is re-evaluated after every confirmation, so it can correct itself
// by one early in a set:
//  - an excursion much smaller than the others (warm-up nudge) stops counting once 3 are known;
//  - the first pull from rest never counts (owner rule); it is held back until the second excursion shows the
//    working level, so the first rep appears one excursion late.
import { normalizeSamples, median } from './pulses.js';

const DEG = 180 / Math.PI;

export function createTiltLiveCounter(options = {}) {
  const o = {
    windowS: 0.3, stillWindowS: 1.0, stillStd: 0.35, maxWaitS: 5,
    enterDeg: 3, fallFraction: 0.4, minProminenceDeg: 8, relMedian: 0.6, minRiseS: 0.15, refractoryS: 1.2,
    fromRestMaxDeg: 2, fromRestRatio: 0.5, minWorkingLevelDeg: 4,
    ...options,
  };
  const buf = [];
  const win = []; // last samples for the causal moving average
  let ready = false;
  let u0 = null;
  let state = 'low';
  let troughDeg = Infinity;
  let troughT = 0;
  let peakDeg = 0;
  let peakT = 0;
  let startT = 0;
  let lastPeakT = -Infinity;
  const exc = []; // confirmed excursions
  let count = 0;
  let maxAngle = 0;

  function establish() {
    const t1 = buf[buf.length - 1].t;
    let lo = 0;
    while (t1 - buf[lo].t > o.stillWindowS) lo++;
    if (t1 - buf[lo].t < o.stillWindowS * 0.95) return false;
    const w = buf.slice(lo);
    const mags = w.map((p) => Math.hypot(p.ax, p.ay, p.az));
    const mu = mags.reduce((a, b) => a + b, 0) / mags.length;
    const sd = Math.sqrt(mags.reduce((a, b) => a + (b - mu) ** 2, 0) / mags.length);
    if (sd > o.stillStd && t1 - buf[0].t <= o.maxWaitS) return false;
    const avg = (k) => w.reduce((a, p) => a + p[k], 0) / w.length;
    const g = [avg('ax'), avg('ay'), avg('az')];
    const gn = Math.hypot(...g) || 1;
    u0 = g.map((x) => x / gn);
    return true;
  }

  function angleOf(p) {
    win.push(p);
    while (win.length > 1 && p.t - win[0].t > o.windowS) win.shift();
    let x = 0; let y = 0; let z = 0;
    for (const q of win) { x += q.ax; y += q.ay; z += q.az; }
    const m = Math.hypot(x, y, z) || 1;
    const dot = (x * u0[0] + y * u0[1] + z * u0[2]) / m;
    return Math.acos(Math.min(1, Math.max(-1, dot))) * DEG;
  }

  function evaluate() {
    if (!exc.length) return 0;
    const thr = exc.length >= 3 ? Math.max(o.minProminenceDeg, o.relMedian * median(exc.map((e) => e.prom))) : o.minProminenceDeg;
    const kept = exc.filter((e) => e.prom >= thr);
    if (!kept.length) return 0;
    if (kept.length === 1) return kept[0].from < o.fromRestMaxDeg ? 0 : 1; // maybe the pull from rest: wait for the next one
    const base = median(kept.slice(1).map((e) => e.from));
    const fromRest = base > o.minWorkingLevelDeg && kept[0].from < o.fromRestRatio * base;
    return kept.length - (fromRest ? 1 : 0);
  }

  function step(p) {
    const a = angleOf(p);
    if (a > maxAngle) maxAngle = a;
    let newRep = null;
    if (state === 'low') {
      if (a < troughDeg) { troughDeg = a; troughT = p.t; }
      if (a - troughDeg >= o.enterDeg) { state = 'rising'; peakDeg = a; peakT = p.t; startT = troughT; }
    } else {
      if (a > peakDeg) { peakDeg = a; peakT = p.t; }
      const prom = peakDeg - troughDeg;
      if (peakDeg - a >= Math.max(o.enterDeg, o.fallFraction * prom)) {
        if (peakT - startT >= o.minRiseS && peakT - lastPeakT > o.refractoryS) {
          exc.push({ t: peakT, prom, from: troughDeg, peakDeg, confirmedAt: p.t });
          lastPeakT = peakT;
          const before = count;
          count = evaluate();
          newRep = { t: peakT, romDeg: prom, confirmedAt: p.t, latencyS: p.t - peakT, countChanged: count !== before };
        }
        state = 'low';
        troughDeg = a;
        troughT = p.t;
      }
    }
    return newRep;
  }

  return {
    push(sample) {
      const [s] = normalizeSamples([sample]);
      let newRep = null;
      if (s) {
        if (!ready) {
          buf.push(s);
          if (establish()) {
            ready = true;
            for (const b of buf) newRep = step(b) || newRep;
            buf.length = 0;
          }
        } else {
          newRep = step(s);
        }
      }
      const out = { count, ready };
      if (newRep) out.newRep = newRep;
      return out;
    },
    get count() { return count; },
    get ready() { return ready; },
    get excursions() { return exc.slice(); },
    get maxAngleDeg() { return maxAngle; },
  };
}
