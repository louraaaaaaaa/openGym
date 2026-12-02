// LIFTIQ-FORK: station session end to end with the simulated sensor: start, record several sets hands-off, stop,
// download (with lost chunks and resends), split into sets, assign people, write my sets into the workout.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseSimCsv, createSimTransport, buildSimSession, SIM_SESSION_SETS } from './sim-transport.js'
import { createController } from './controller.js'
import { createMiniStore, INITIAL_SENSOR_STATE } from './mini-store.js'
import { analyzeSession, reviewRows, ignoredSegments, cyclePerson, planWrite, sessionCsv, ME } from './session-review.js'
import { sanitizeVbt } from './sanitize.js'

const CSV = readFileSync(new URL('../../public/liftiq-sim/seated-row-86c1eceb.csv', import.meta.url), 'utf8')
const rows = parseSimCsv(CSV)
const SET_REPS = 5 // the recorded seated-row set: 5 reps plus a setup pull (LiftIQ tests/fixtures golden)
const LAT = parseSimCsv(readFileSync(new URL('../../public/liftiq-sim/lat-pulldown-2026-11-23-set2.csv', import.meta.url), 'utf8'))
const LAT_REPS = 8 // golden: reps without the pull from rest

// timers the test drives by hand; the controller's watchdog and the simulator share them
function manualTimers() {
  const fns = new Map()
  let id = 0
  return {
    setInterval: f => { fns.set(++id, f); return id },
    clearInterval: k => { fns.delete(k) },
    tick: (n = 1) => { for (let i = 0; i < n; i++) for (const f of [...fns.values()]) f() },
  }
}

async function rig({ speed = 8 } = {}) {
  const timers = manualTimers()
  const transport = createSimTransport({ rows, speed, timers })
  const store = createMiniStore({ ...INITIAL_SENSOR_STATE })
  let clockMs = 1_764_700_000_000
  const sensor = createController({ makeTransport: async () => transport, store, now: () => (clockMs += 20), support: () => ({ ok: true }), timers })
  await sensor.connect()
  return { sensor, store, timers, transport }
}

const phase = store => store.getState().session.phase

describe('station session with the simulated sensor', () => {
  it('the simulated plan holds the recorded set several times with still rests', () => {
    const plan = buildSimSession(rows)
    const split = analyzeSession(plan, { mount: 'stack' })
    expect(split.sets.filter(s => s.isSet).map(s => s.repCount)).toEqual(Array(SIM_SESSION_SETS).fill(SET_REPS))
  })

  it('start, record hands-off, stop, download with resends, review, write my sets', async () => {
    const { sensor, store, timers } = await rig()
    expect(store.getState().sessionSupported).toBe(true)
    expect(await sensor.sessionStart()).toBe(true)
    expect(phase(store)).toBe('recording')

    // the whole plan at 8 samples per tick
    timers.tick(Math.ceil(buildSimSession(rows).length / 8) + 10)
    expect(store.getState().session.status.state).toBe(1)
    expect(store.getState().session.status.recordedS).toBeGreaterThan(200)

    await sensor.sessionStop()
    // STOPPED status -> automatic download; the simulator drops one chunk in 50, the controller asks for them again
    for (let i = 0; i < 4000 && phase(store) !== 'review'; i++) { timers.tick(1); await Promise.resolve() }
    expect(phase(store)).toBe('review')
    const result = sensor.sessionResult()
    expect(result.header.sampleCount).toBe(result.samples.length)

    const split = analyzeSession(result.samples, { mount: 'stack' })
    const people = [ME, 'Miguel']
    let rowsNow = reviewRows(split, { people })
    expect(rowsNow.map(r => r.reps)).toEqual(Array(SIM_SESSION_SETS).fill(SET_REPS))
    expect(rowsNow.map(r => r.person)).toEqual([ME, 'Miguel', ME, 'Miguel'])
    expect(rowsNow.every(r => r.unit === 'm/s')).toBe(true)

    // Miguel did two in a row from set 2 on: tap set 3's chip, the rotation re-flows
    const overrides = cyclePerson({}, rowsNow, rowsNow[2].k, people.length)
    rowsNow = reviewRows(split, { people, overrides, edits: { [rowsNow[0].k]: 6 }, weights: { 0: 40, 1: 35 } })
    expect(rowsNow.map(r => r.person)).toEqual([ME, 'Miguel', 'Miguel', ME])
    expect(rowsNow[0]).toMatchObject({ reps: 6, detected: SET_REPS, edited: true, weight: 40 })
    expect(ignoredSegments(split)).toEqual([])

    // write mine into an entry with 3 planned sets (1 already done by hand)
    const mine = rowsNow.filter(r => r.personIdx === 0)
    const entrySets = [{ w: 30, r: 10, done: true, at: 1 }, { w: 40, r: 10, done: false }, { w: 40, r: 10, done: false }]
    const startMs = result.header.startEpochS * 1000
    const out = planWrite(entrySets, mine, split, { sessionStartMs: startMs, fw: 'sim-0.2', pkg: '0.1.0' })
    expect(out).toHaveLength(3)
    expect(out[0]).toEqual(entrySets[0])
    expect(out[1]).toMatchObject({ w: 40, r: 6, done: true })
    expect(out[2]).toMatchObject({ w: 40, r: SET_REPS, done: true })
    expect(out[1].at).toBeGreaterThan(startMs)
    expect(out[2].at).toBeGreaterThan(out[1].at)
    expect(sanitizeVbt(out[1].vbt)).toEqual(out[1].vbt)
    expect(out[1].vbt.repsNoSetup).toBe(SET_REPS)
    expect(entrySets[1].done).toBe(false) // input untouched

    const csv = sessionCsv(rowsNow, { exercise: 'Seated cable row', startedAtMs: startMs })
    expect(csv.split('\r\n').filter(l => l && !l.startsWith('#'))).toHaveLength(1 + SIM_SESSION_SETS)
    expect(csv).toMatch(/,Miguel,/)
    sensor.sessionReset()
    expect(phase(store)).toBe('idle')
    sensor.disconnect()
  })

  it('a session already running on the sensor is picked up after a reconnect', async () => {
    const first = await rig()
    await first.sensor.sessionStart()
    first.timers.tick(100)
    // the same simulated sensor, a fresh page (new store and controller)
    const store = createMiniStore({ ...INITIAL_SENSOR_STATE })
    first.sensor.disconnect()
    const again = createController({ makeTransport: async () => first.transport, store, now: () => 0, support: () => ({ ok: true }), timers: first.timers })
    await again.connect()
    await Promise.resolve(); await Promise.resolve()
    expect(store.getState().session.phase).toBe('recording')
  })

  it('appends when there are fewer planned rows than sets', () => {
    const plan = buildSimSession(rows, { sets: 2 })
    const split = analyzeSession(plan, { mount: 'stack' })
    const mine = reviewRows(split, { people: [ME], weights: { 0: 50 } })
    const out = planWrite([], mine, split, { sessionStartMs: 0 })
    expect(out.map(s => [s.w, s.r, s.done])).toEqual([[50, SET_REPS, true], [50, SET_REPS, true]])
  })
})

describe('rotating arm (lat pulldown lever) session', () => {
  it('the simulated lat pulldown session splits into its sets with the tilt method and the golden rep count', () => {
    const plan = buildSimSession(LAT, { sets: 3 })
    const split = analyzeSession(plan, { mount: 'rotary' })
    const sets = split.sets.filter(s => s.isSet)
    expect(sets.map(s => s.repCount)).toEqual([LAT_REPS, LAT_REPS, LAT_REPS])
    expect(sets.every(s => s.analysis.method === 'tilt')).toBe(true)
    const rows = reviewRows(split, { people: [ME, 'Miguel'] })
    expect(rows.map(r => r.unit)).toEqual(['°/s', '°/s', '°/s'])
    const out = planWrite([], rows.filter(r => r.personIdx === 0), split, { sessionStartMs: 0 })
    expect(out.every(s => s.vbt.unit === 'deg/s' && s.r === LAT_REPS)).toBe(true)
  })
})

