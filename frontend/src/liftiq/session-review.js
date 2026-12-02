// LIFTIQ-FORK: station session review (new file). Pure: what the review lists, who did which set, and how "my" sets are
// written into the workout. No DOM, no React. Design: docs/SESSION_RECORDING_DESIGN.md in the LiftIQ repo.
import { splitSession } from './vendor/liftiq-sensor/index.js'
import { buildVbt } from './sanitize.js'

export const ME = 'Me'

/** Split the downloaded session into sets (mount: 'stack' | 'rotary' | 'auto'). */
export function analyzeSession(samples, { mount = 'auto' } = {}) {
  return splitSession(samples, { mount })
}

/**
 * The review rows: every detected set, plus any "not a set" segment the user restored, in time order.
 * people: names in training order (people[0] is the user). overrides: { [segment k]: personIndex }; the rotation
 * continues from an override. edits: { [k]: reps }. weights: { [personIndex]: kg }. setWeights: { [k]: kg }.
 */
export function reviewRows(split, { people = [ME], overrides = {}, edits = {}, restored = [], weights = {}, setWeights = {} } = {}) {
  const n = Math.max(1, people.length)
  const restoredSet = new Set(restored)
  const rows = []
  let next = 0
  split.sets.forEach((seg, k) => {
    if (!seg.isSet && !restoredSet.has(k)) return
    const o = overrides[k]
    const p = Number.isInteger(o) && o >= 0 && o < n ? o : next
    next = (p + 1) % n
    const a = seg.analysis
    const detected = a ? a.repCount : 0
    const reps = Number.isInteger(edits[k]) ? edits[k] : detected
    const deg = a?.method === 'tilt'
    rows.push({
      k, n: rows.length + 1, personIdx: p, person: people[p] ?? ME,
      reps, detected, edited: Number.isInteger(edits[k]) && edits[k] !== detected, restored: !seg.isSet,
      weight: setWeights[k] ?? weights[p] ?? null,
      tStart: seg.tStart, durationS: seg.durationS, restBeforeS: seg.restBeforeS,
      method: a?.method ?? null, unit: deg ? '°/s' : 'm/s',
      meanSpeed: a?.metrics?.meanPeakVelocity ?? null, lossPct: a?.metrics?.velocityLossPct ?? null,
    })
  })
  return rows
}

/** Segments that are not sets (handling, pin changes), for the "ignored movements" list. */
export function ignoredSegments(split, restored = []) {
  const r = new Set(restored)
  return split.sets.map((seg, k) => ({ k, seg })).filter(({ k, seg }) => !seg.isSet && !r.has(k))
    .map(({ k, seg }) => ({ k, tStart: seg.tStart, durationS: seg.durationS, reason: seg.reason }))
}

/** Tap on a set's person chip: the next person in the list for that set; later sets follow the rotation from it. */
export function cyclePerson(overrides, rows, k, peopleCount) {
  const row = rows.find(r => r.k === k)
  if (!row) return overrides
  return { ...overrides, [k]: (row.personIdx + 1) % Math.max(1, peopleCount) }
}

/**
 * The entry's new sets with my session sets written in: unfinished planned rows are filled first (in order), the rest is
 * appended. Each written set is done, stamped with when it happened, and carries the derived `vbt` numbers.
 * rows: reviewRows() of person 0; split: the analysis (for the per-rep numbers); sessionStartMs: wall clock of t = 0.
 */
export function planWrite(entrySets, rows, split, { sessionStartMs, fw = '', pkg = '' } = {}) {
  const sets = (entrySets || []).map(s => ({ ...s }))
  const open = sets.map((s, i) => (s.done ? -1 : i)).filter(i => i >= 0)
  for (const row of rows) {
    const seg = split.sets[row.k]
    const a = seg.analysis
    const vbt = a ? buildVbt({
      reps: a.reps, metrics: a.metrics, repsWithSetup: a.totalPulses, repsNoSetup: a.repCount, setupIncluded: false,
      fw, pkg, capturedAt: Math.round(sessionStartMs + seg.tStart * 1000), unit: a.method === 'tilt' ? 'deg' : 'm/s',
    }) : null
    const at = Math.round(sessionStartMs + (seg.tStart + seg.durationS) * 1000)
    const i = open.shift()
    const base = i === undefined ? (sets.length ? { ...sets[sets.length - 1] } : {}) : sets[i]
    const w = row.weight ?? (Number.isFinite(Number(base.w)) ? Number(base.w) : 0)
    const written = { ...base, w, r: row.reps, done: true, at }
    delete written.vbt
    if (vbt) written.vbt = vbt
    if (i === undefined) sets.push(written)
    else sets[i] = written
  }
  return sets
}

const cell = v => {
  const t = v === null || v === undefined ? '' : String(v)
  return /[",\r\n]/.test(t) ? '"' + t.replaceAll('"', '""') + '"' : t
}

/** One line per set and person (everyone, not only me), for the CSV download. */
export function sessionCsv(rows, { exercise = '', startedAtMs = 0 } = {}) {
  const head = ['set', 'person', 'started_at', 'reps', 'reps_detected', 'weight_kg', 'method', 'mean_peak_speed', 'speed_unit', 'speed_loss_pct', 'rest_before_s']
  const lines = rows.map(r => [
    r.n, r.person, new Date(startedAtMs + r.tStart * 1000).toISOString(), r.reps, r.detected, r.weight ?? '', r.method ?? '',
    r.meanSpeed === null ? '' : (r.unit === 'm/s' ? r.meanSpeed.toFixed(2) : Math.round(r.meanSpeed)), r.unit,
    r.lossPct === null ? '' : Math.round(r.lossPct), r.restBeforeS === null ? '' : Math.round(r.restBeforeS),
  ].map(cell).join(','))
  return ['# format: liftiq-session v1', '# exercise: ' + String(exercise).replace(/[\r\n]+/g, ' '), head.join(','), ...lines].join('\r\n') + '\r\n'
}

/** Raw downloaded samples as CSV (t, ax, ay, az in m/s^2), for analysis outside the app. */
export function rawSessionCsv(samples) {
  return 't_s,ax_m_s2,ay_m_s2,az_m_s2\r\n' + samples.map(s => [s.t.toFixed(3), s.ax.toFixed(3), s.ay.toFixed(3), s.az.toFixed(3)].join(',')).join('\r\n') + '\r\n'
}
