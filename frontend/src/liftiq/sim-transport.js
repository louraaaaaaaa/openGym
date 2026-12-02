// LIFTIQ-FORK: a simulated LiftIQ sensor (BleTransport of the vendored package) for the browser pane and
// CI, where there is no Bluetooth. Only loaded by dynamic import when ?liftiqSim=1 is in the URL.
//
// It plays back a REAL recording (a seated cable row, 5 reps plus a setup pull, tests/fixtures/
// seated-row-2026-11-22 in the LiftIQ repo, public/liftiq-sim/seated-row-86c1eceb.csv) as real 50 Hz
// packets in the v1 18-byte format, so the package's own decoder, packet tracker, ready check, live
// counter and analysis run exactly as they do with the hardware. Before `beginPlayback()` the sensor
// "rests": a still stretch of the recording loops. `beginPlayback()` starts the set a few seconds
// before the first movement; after the last row the sensor rests again.
//
// Session log (protocol 1.2): START builds a station session from the same recording (SIM_SESSION_SETS sets with still rests in
// between, taken from the recording's own rest), which "records" at the playback speed; STOP stores it; DOWNLOAD sends it in
// chunks and drops one chunk in 50 on the first pass, so the app's resend path runs too.
import {
  INFO_UUID, NOTIFY_UUID, RAW_UUID, SESSION_UUID, SESSION_CMD, SESSION_STATE, SESSION_CHUNK,
  encodeSessionStream, chunkSessionStream,
} from './vendor/liftiq-sensor/index.js'

export const SIM_URL = 'liftiq-sim/seated-row-86c1eceb.csv'
// ?liftiqSimData=lat: a lat pulldown set on a lever arm (LiftIQ tests/fixtures/gym-2026-11-23-rotary, 8 reps + the pull from rest)
export const SIM_URLS = { row: SIM_URL, lat: 'liftiq-sim/lat-pulldown-2026-11-23-set2.csv' }
export const SIM_FIRMWARE = 'sim-0.2'
export const SIM_SESSION_SETS = 4
export const SIM_SESSION_REST_S = 25
export const SIM_BATTERY_MV = 3900
const IDLE_ROWS = 100 // 2 s of rest, looped
const LEAD_ROWS = 150 // 3 s of rest before the first movement

/** Rows ({ax, ay, az, phase, repCount}) from a LiftIQ session CSV text. Pure. */
export function parseSimCsv(text) {
  const lines = String(text).split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#')) // '# key: value' header lines
  const head = lines.shift().split(',')
  const col = name => head.indexOf(name)
  const c = { ax: col('ax_m_s2'), ay: col('ay_m_s2'), az: col('az_m_s2'), phase: col('phase_id'), rep: col('rep_count') }
  if (c.ax < 0 || c.ay < 0 || c.az < 0) throw new Error('Not a LiftIQ session CSV.')
  return lines.map(l => {
    const f = l.split(',')
    return { ax: +f[c.ax], ay: +f[c.ay], az: +f[c.az], phase: c.phase >= 0 ? +f[c.phase] || 0 : 0, repCount: c.rep >= 0 ? +f[c.rep] || 0 : 0 }
  }).filter(r => [r.ax, r.ay, r.az].every(Number.isFinite))
}

/** Index of the row where playback starts: LEAD_ROWS before the first clear movement. */
export function playbackStart(rows) {
  if (!rows.length) return 0
  const g0 = Math.hypot(rows[0].ax, rows[0].ay, rows[0].az)
  const moving = rows.findIndex(r => Math.abs(Math.hypot(r.ax, r.ay, r.az) - g0) > 0.8)
  return Math.max(0, (moving < 0 ? 0 : moving) - LEAD_ROWS)
}

/** One v1 telemetry packet (18 bytes, little endian) as the firmware sends it. */
export function encodePacket(row, seq, { batteryMv = SIM_BATTERY_MV, calibration = 2 } = {}) {
  const dv = new DataView(new ArrayBuffer(18))
  const total = Math.hypot(row.ax, row.ay, row.az)
  const cent = x => Math.max(-32768, Math.min(32767, Math.round(x * 100)))
  dv.setInt16(0, cent(row.ax), true)
  dv.setInt16(2, cent(row.ay), true)
  dv.setInt16(4, cent(row.az), true)
  dv.setInt16(6, cent(total), true)
  dv.setInt16(8, cent(0), true)
  dv.setUint16(10, seq & 0xffff, true)
  dv.setUint8(12, row.phase || 0)
  dv.setUint8(13, calibration)
  dv.setUint16(14, row.repCount & 0xffff, true)
  dv.setUint16(16, batteryMv, true)
  return dv
}

/** Samples {t, ax, ay, az} of a simulated station session: `sets` copies of the recorded set, still rests in between. Pure. */
export function buildSimSession(rows, { sets = SIM_SESSION_SETS, restS = SIM_SESSION_REST_S, hz = 50 } = {}) {
  const set = rows.slice(playbackStart(rows))
  const out = []
  const push = r => out.push({ t: Math.round(out.length * (1000 / hz)) / 1000, ax: r.ax, ay: r.ay, az: r.az })
  const rest = n => { for (let i = 0; i < n; i++) push(rows[i % IDLE_ROWS]) }
  rest(5 * hz)
  for (let k = 0; k < sets; k++) {
    for (const r of set) push(r)
    rest((k + 1 < sets ? restS : 5) * hz)
  }
  return out
}

/** One chunk as the firmware frames it: [type][index u16 LE][len][payload]. */
function frame(c) {
  const b = new Uint8Array(4 + c.length)
  b[0] = c.type; b[1] = c.index & 0xff; b[2] = c.index >> 8; b[3] = c.length
  b.set(c.payload, 4)
  return new DataView(b.buffer)
}

function infoView() {
  const dv = new DataView(new ArrayBuffer(20))
  dv.setUint8(0, 1)
  dv.setUint8(1, 2)
  dv.setUint16(2, 3, true) // raw capture + session log
  for (let i = 0; i < SIM_FIRMWARE.length; i++) dv.setUint8(4 + i, SIM_FIRMWARE.charCodeAt(i))
  return dv
}

/**
 * @param {object} o
 * @param {Array} o.rows       parsed recording (parseSimCsv)
 * @param {number} [o.speed]   1 = real time; 4 plays four packets per tick (the sensor clock stays 50 Hz)
 * @param {number} [o.tickMs]  real time between ticks (one tick = `speed` packets); 20 ms = 50 Hz
 * @param {object} [o.timers]  { setInterval, clearInterval } for tests
 */
export function createSimTransport({ rows, speed = 1, tickMs = 20, timers = globalThis } = {}) {
  if (!rows?.length) throw new Error('Simulated sensor has no recording.')
  const startRow = playbackStart(rows)
  const disconnects = new Set()
  let notify = null
  let timer = null
  let connected = false
  let seq = 23441
  let playing = false
  let cursor = 0
  let idle = 0
  const device = { name: 'LiftIQ-SIM0', id: 'liftiq-sim', simulated: true }
  // session log state
  let sessNotify = null
  let sesState = SESSION_STATE.IDLE
  let sesPlan = null // the samples a running session will have recorded
  let sesCursor = 0
  let sesStartEpoch = 0
  let sesStream = null
  let sesSamples = 0
  let sesQueue = []
  let sesDropped = false
  let statusSeq = 0
  let ticks = 0

  const statusChunk = () => {
    const p = new Uint8Array(20)
    const v = new DataView(p.buffer)
    p[0] = sesState
    const n = sesState === SESSION_STATE.RECORDING ? sesCursor : sesSamples
    v.setUint32(4, n, true)
    v.setUint32(8, 233375, true)
    v.setUint32(12, sesStartEpoch, true)
    v.setUint32(16, Math.floor(n / 50), true)
    return { type: SESSION_CHUNK.STATUS, index: statusSeq++ & 0xffff, length: 20, payload: p }
  }
  const sendStatus = () => { if (sessNotify && connected) sessNotify(frame(statusChunk())) }
  const recorded = () => {
    const out = sesPlan.slice(0, sesCursor)
    for (let i = out.length; i < sesCursor; i++) out.push({ t: i / 50, ...rows[i % IDLE_ROWS] }) // still after the plan
    return out
  }
  const sessionCommand = bytes => {
    const cmd = bytes[0]
    if (cmd === SESSION_CMD.START) {
      sesStartEpoch = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1, true)
      sesPlan = buildSimSession(rows); sesCursor = 0; sesState = SESSION_STATE.RECORDING; sesStream = null; sesSamples = 0
    } else if (cmd === SESSION_CMD.STOP && sesState === SESSION_STATE.RECORDING) {
      const samples = recorded()
      sesSamples = samples.length
      sesStream = encodeSessionStream(samples, { startEpochS: sesStartEpoch })
      sesState = SESSION_STATE.STOPPED
    } else if (cmd === SESSION_CMD.DOWNLOAD && sesStream) {
      sesQueue = chunkSessionStream(sesStream, 180); sesDropped = false; sesState = SESSION_STATE.UPLOADING
    } else if (cmd === SESSION_CMD.RESEND && sesStream) {
      const v = new DataView(bytes.buffer, bytes.byteOffset)
      const all = chunkSessionStream(sesStream, 180)
      const first = v.getUint16(1, true), count = v.getUint16(3, true)
      sesQueue = [...all.slice(1 + first, 1 + first + count), all[all.length - 1]]; sesDropped = true; sesState = SESSION_STATE.UPLOADING
    } else if (cmd === SESSION_CMD.ERASE && sesState !== SESSION_STATE.RECORDING) {
      sesState = SESSION_STATE.IDLE; sesStream = null; sesSamples = 0
    }
    sendStatus()
  }
  const sessionTick = () => {
    if (sesState === SESSION_STATE.RECORDING) sesCursor += speed
    if (sesState === SESSION_STATE.UPLOADING && sessNotify) {
      for (let k = 0; k < 6 && sesQueue.length; k++) {
        const c = sesQueue.shift()
        if (!sesDropped && c.type === SESSION_CHUNK.DATA && c.index % 50 === 7) continue // a lost notification
        sessNotify(frame(c))
      }
      if (!sesQueue.length) { sesState = SESSION_STATE.STOPPED; sesDropped = true }
    }
    if (++ticks % 50 === 0) sendStatus()
  }

  const nextRow = () => {
    if (playing) {
      if (cursor < rows.length) return rows[cursor++]
      playing = false // the recording ended: the sensor rests again
    }
    const r = rows[idle % IDLE_ROWS]
    idle++
    return { ...r, phase: 0, repCount: 0 }
  }
  const tick = () => {
    if (!connected) return
    sessionTick()
    if (!notify) return
    for (let k = 0; k < speed; k++) notify(encodePacket(nextRow(), seq++))
  }

  return {
    simulated: true,
    device,
    // Hooks beyond the BleTransport interface, used by the controller when it finds them.
    beginPlayback() { cursor = startRow; playing = true },
    get playing() { return playing },
    isSupported: () => true,
    async requestDevice() { return device },
    async connect() { connected = true },
    disconnect() {
      if (!connected) return
      connected = false
      timers.clearInterval(timer); timer = null
      for (const cb of [...disconnects]) cb()
    },
    isConnected: () => connected,
    async getCharacteristic(_device, _service, uuid) {
      if (uuid === RAW_UUID) throw new Error('No research-capture characteristic (simulated older firmware).')
      return { uuid }
    },
    async startNotifications(characteristic, onValue) {
      if (characteristic.uuid === SESSION_UUID) { sessNotify = onValue; return }
      if (characteristic.uuid !== NOTIFY_UUID) return
      notify = onValue
      if (!timer) timer = timers.setInterval(tick, tickMs)
    },
    async stopNotifications(characteristic) {
      if (characteristic.uuid === SESSION_UUID) { sessNotify = null; return }
      if (characteristic.uuid !== NOTIFY_UUID) return
      notify = null
      timers.clearInterval(timer); timer = null
    },
    async readValue(characteristic) {
      if (characteristic.uuid === INFO_UUID) return infoView()
      if (characteristic.uuid === SESSION_UUID) return frame(statusChunk())
      throw new Error('Not readable.')
    },
    async writeValue(characteristic, bytes) {
      if (characteristic.uuid === SESSION_UUID) sessionCommand(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
    },
    // test hooks
    get sessionState() { return sesState },
    onDisconnect(_device, callback) {
      disconnects.add(callback)
      return () => disconnects.delete(callback)
    },
  }
}

/** Fetch the bundled recording and build the transport (the browser path). */
export async function loadSimTransport({ speed = 1, data = 'row' } = {}) {
  const url = new URL(SIM_URLS[data] || SIM_URL, typeof document !== 'undefined' ? document.baseURI : 'http://localhost/')
  const res = await fetch(url)
  if (!res.ok) throw new Error('Could not load the simulated recording (' + res.status + ').')
  return createSimTransport({ rows: parseSimCsv(await res.text()), speed })
}
