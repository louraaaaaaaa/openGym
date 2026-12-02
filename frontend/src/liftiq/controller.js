// LIFTIQ-FORK: the sensor controller. Glue between the vendored package (BleClient, PacketTracker,
// ready check, live counter, offline analysis) and the UI. Holds connection and live state in the
// non-persisted sensorStore. No React, no openGym state. Raw samples live only in memory here and
// are dropped on discard/confirm: nothing of them reaches openGym's persisted state.
import {
  BleClient, PacketTracker, createStillnessDetector, createLiveCounter, analyzeSet,
  describeBattery, describeInfo, NOTIFY_HZ,
  SESSION_CMD, SESSION_STATE, SESSION_CHUNK, encodeSessionCommand, parseSessionStatus, parseSessionInfo,
  parseSessionStream, SessionDownload,
} from './vendor/liftiq-sensor/index.js'
import { sensorStore } from './mini-store.js'
import { simRequested, simSpeed, simData, bluetoothSupport, SUPPORT_TEXT } from './feature.js'

export const MAX_SAMPLES = 50 * 60 * 10 // 10 minutes at 50 Hz: a set never takes that long

// LIFTIQ-FORK: Chrome reports very different problems as the same NotFoundError (chooser cancelled, Bluetooth
// off, permission to scan denied, nothing found). Say which one, and always show Chrome's own wording.
export function fail(error) {
  const msg = error && error.message ? String(error.message) : String(error || 'Unknown error')
  const name = error && error.name ? String(error.name) : ''
  const raw = `${name ? name + ': ' : ''}${msg}`
  if (/cancelled|canceled|user cancel/i.test(msg)) return `No sensor chosen. (${raw})`
  if (/globally disabled/i.test(msg)) {
    return `Web Bluetooth is switched off in this browser (a browser setting or an organisation policy), not on your computer. In Chrome open chrome://settings/content/bluetoothDevices and choose "Sites can ask to connect to Bluetooth devices" (Edge: edge://settings/content/bluetoothDevices); if it is greyed out, check chrome://policy. Embedded or in-app browsers also block it: use normal Chrome or Edge. (${raw})`
  }
  if (/adapter not available|bluetooth.*(off|disabled|unavailable)/i.test(msg)) {
    return `Bluetooth is off or not available. Turn Bluetooth on and try again. (${raw})`
  }
  if (/denied|permission|blocked|not allowed/i.test(msg)) {
    return `Chrome is not allowed to scan for Bluetooth devices. In the phone's settings allow "Nearby devices" for Chrome (and Location on Android 11 or older), then try again. (${raw})`
  }
  if (name === 'NotFoundError') {
    return `No sensor found or chosen. Check the sensor is powered and not connected to anything else. (${raw})`
  }
  if (name === 'SecurityError') return `Bluetooth was blocked by the browser. Use the https address in Chrome. (${raw})`
  return raw
}

/**
 * @param {object} [o]
 * @param {() => Promise<object|undefined>} [o.makeTransport] a BleTransport; undefined = Web Bluetooth
 * @param {object} [o.store]
 * @param {() => number} [o.now]
 * @param {() => {ok: boolean, reason?: string}} [o.support]
 */
export function createController({ makeTransport, store = sensorStore, now = () => Date.now(), support = bluetoothSupport, timers = globalThis } = {}) {
  let client = null
  let transport = null
  const tracker = new PacketTracker(now)
  let detector = createStillnessDetector()
  let counter = null
  let samples = []
  let seq0 = null
  let arrival0 = null
  let dropped = 0
  let lastT = 0
  let capped = false
  let wake = null
  let capturedAt = null
  let review = null
  let firmware = ''
  let intentional = false
  // station session (on-sensor log): big data stays here, the store only carries phase/status/progress
  let dl = null
  let lastChunkAt = 0
  let watchdog = null
  let sessionData = null // { header, samples, stream }

  const set = patch => store.setState(patch)
  const mode = () => store.getState().mode

  async function holdScreen() {
    try {
      if (typeof navigator !== 'undefined' && navigator.wakeLock?.request && !wake) {
        wake = await navigator.wakeLock.request('screen')
        wake.addEventListener?.('release', () => { wake = null })
      }
    } catch { wake = null }
  }
  function releaseScreen() { try { wake?.release?.() } catch { /* ignore */ } wake = null }

  function sampleFor(reading, seq) {
    if (seq !== null && seq !== undefined) {
      if (seq0 === null) seq0 = seq
      return { t: (seq - seq0) / NOTIFY_HZ, ax: reading.ax, ay: reading.ay, az: reading.az }
    }
    if (arrival0 === null) arrival0 = now()
    return { t: (now() - arrival0) / 1000, ax: reading.ax, ay: reading.ay, az: reading.az } // legacy packet
  }

  function onPacket(reading, dataView) {
    const { seq, dropped: gap } = tracker.record(reading, dataView)
    if (reading.batteryMillivolts !== null && reading.batteryMillivolts !== undefined) {
      const b = describeBattery(reading.batteryMillivolts)
      const cur = store.getState().battery
      if (!cur || cur.kind !== b.kind || cur.percent !== b.percent) set({ battery: b })
    }
    const m = mode()
    if (m !== 'ready' && m !== 'recording') return
    const s = sampleFor(reading, seq)
    if (m === 'ready') {
      const st = detector.push(s)
      const p = Math.round(st.progress * 50) / 50
      set({ ready: { progress: p, ready: st.ready } })
      return
    }
    // recording
    dropped += gap
    lastT = s.t
    if (samples.length >= MAX_SAMPLES) { capped = true; return }
    samples.push(s)
    const r = counter.push(s)
    set({ count: r.count, counterReady: !!r.ready, elapsedS: Math.round(s.t * 10) / 10 })
  }

  function onDisconnect() {
    if (!client) return // a late event after our own disconnect()
    const m = mode()
    client = null
    transport = null
    set({ status: 'idle', battery: null, info: null, name: null, sessionSupported: false, error: m === 'recording' || intentional ? null : 'Sensor disconnected.' })
    // a session keeps recording on the sensor; a download in flight is started again after a reconnect
    if (sess().phase === 'downloading') { stopWatchdog(); dl = null; setSess({ phase: 'stopped-offline' }) }
    intentional = false
    if (m === 'recording') finishRecording(true)
    else if (m === 'ready') set({ mode: 'idle', ready: { progress: 0, ready: false } })
  }

  // ---- station session ---------------------------------------------------------------------------
  const sess = () => store.getState().session
  const setSess = patch => set({ session: { ...sess(), ...patch } })

  function stopWatchdog() { if (watchdog) timers.clearInterval(watchdog); watchdog = null }

  function finishDownload() {
    stopWatchdog()
    try {
      const stream = dl.assemble()
      const parsed = parseSessionStream(stream)
      sessionData = { ...parsed, stream }
      dl = null
      setSess({ phase: 'review', error: null })
    } catch (error) {
      dl = null
      setSess({ phase: 'error', error: 'The downloaded session could not be read: ' + (error?.message || error) })
    }
  }

  async function requestMissing() {
    if (!dl || !client) return
    if (!dl.info) { await client.writeSession(encodeSessionCommand(SESSION_CMD.DOWNLOAD)); return }
    const missing = dl.missingRanges()
    if (!missing.length) { finishDownload(); return }
    const r = missing[0]
    await client.writeSession(encodeSessionCommand(SESSION_CMD.RESEND, { first: r.first, count: Math.min(r.count, 200) }))
  }

  function onSessionChunk(chunk) {
    if (!chunk) return
    if (chunk.type === SESSION_CHUNK.STATUS) {
      const st = parseSessionStatus(chunk)
      if (!st) return
      const phase = sess().phase
      const patch = { status: st }
      // the sensor is recording although this page did not start it (reload, phone away): show it
      if (st.state === SESSION_STATE.RECORDING && (phase === 'idle' || phase === 'starting')) patch.phase = 'recording'
      if (st.state === SESSION_STATE.STOPPED && phase === 'stopping') { setSess(patch); void api.sessionDownload(); return }
      if (st.state === SESSION_STATE.ERROR && phase !== 'idle') { patch.phase = 'error'; patch.error = 'The sensor reported a flash error (code ' + st.error + ').' }
      setSess(patch)
      return
    }
    if (!dl) return
    lastChunkAt = now()
    if (chunk.type === SESSION_CHUNK.INFO) { dl.setInfo(parseSessionInfo(chunk)); setSess({ progress: { received: dl.received, total: dl.total } }); return }
    if (chunk.type === SESSION_CHUNK.DATA) {
      if (dl.addChunk(chunk.index, chunk.payload)) setSess({ progress: { received: dl.received, total: dl.total } })
      return
    }
    if (chunk.type === SESSION_CHUNK.DONE) {
      if (!dl.info) dl.setInfo(parseSessionInfo(chunk))
      void requestMissing().catch(e => setSess({ phase: 'error', error: fail(e) }))
    }
  }

  function resetLive() {
    samples = []
    seq0 = null; arrival0 = null; dropped = 0; lastT = 0; capped = false
    counter = createLiveCounter()
    detector = createStillnessDetector()
    review = null
    set({ count: 0, counterReady: false, elapsedS: 0, ready: { progress: 0, ready: false }, interrupted: false })
  }

  function finishRecording(interrupted) {
    releaseScreen()
    const withSetup = analyzeSet(samples, { includeSetupPull: true })
    const auto = analyzeSet(samples, { includeSetupPull: 'auto' })
    review = {
      samples: samples.length, durationS: lastT, dropped, capped, interrupted: !!interrupted,
      liveCount: counter ? store.getState().count : 0,
      withSetup, auto, setupFlagged: !!auto.setupPull,
      capturedAt, fw: firmware,
    }
    samples = [] // the raw trace is not kept once analysed
    set({ mode: 'review', interrupted: !!interrupted })
    return review
  }

  const api = {
    store,

    /** Must be called from a user gesture. Resolves when connected; never throws (state carries the error). */
    async connect() {
      const st = store.getState()
      if (st.status === 'connecting' || st.status === 'connected') return
      const sup = support()
      if (!sup.ok) { set({ status: 'error', error: SUPPORT_TEXT[sup.reason] }); return }
      set({ status: 'connecting', error: null })
      try {
        // No await before client.connect() on the real path: Web Bluetooth wants the user gesture.
        transport = makeTransport ? await makeTransport() : undefined
        client = new BleClient({ onPacket, onInvalidPacket: dv => tracker.recordInvalid(dv), onDisconnect, onSessionChunk, ...(transport ? { transport } : {}) })
        tracker.reset()
        await client.connect()
        firmware = client.info?.firmware || ''
        set({
          status: 'connected', name: client.name, simulated: !!transport?.simulated, error: null,
          info: client.info ? describeInfo(client.info) : 'Unknown (firmware without version info)',
          sessionSupported: client.sessionSupported,
        })
        // A session may still be running on the sensor (the page was reloaded, or the phone was away).
        if (client.sessionSupported) void client.readSessionStatus().then(onSessionChunk).catch(() => {})
      } catch (error) {
        client?.disconnect?.()
        client = null; transport = null
        set({ status: 'error', error: fail(error), name: null })
      }
    },

    disconnect() {
      if (mode() === 'recording') { api.discard(); }
      intentional = true
      client?.disconnect()
      intentional = false
      client = null; transport = null
      set({ status: 'idle', name: null, battery: null, info: null, error: null, mode: 'idle' })
    },

    /** Stillness check: the sensor streams, the detector decides. */
    beginReady() {
      if (store.getState().status !== 'connected') return
      resetLive()
      set({ mode: 'ready' })
      void holdScreen()
    },

    /** Start recording (from ready, or skipping the check). */
    startRecording() {
      if (store.getState().status !== 'connected') return
      resetLive()
      capturedAt = Date.now()
      set({ mode: 'recording' })
      void holdScreen()
      transport?.beginPlayback?.() // the simulator starts its set here; the real sensor is just moved
    },

    /** Stop and analyse: returns the review (also kept for getReview). */
    stop() {
      if (mode() !== 'recording') return review
      return finishRecording(false)
    },

    getReview: () => review,

    /** Leave a stage without keeping anything. */
    discard() {
      releaseScreen()
      samples = []; review = null
      set({ mode: 'idle', count: 0, elapsedS: 0, interrupted: false, ready: { progress: 0, ready: false } })
    },

    // ---- station session: the sensor logs the whole machine visit, the phone only starts, stops and downloads ----
    get sessionSupported() { return !!client?.sessionSupported },

    async sessionStart() {
      if (!client?.sessionSupported) { setSess({ phase: 'error', error: 'This sensor cannot record sessions. Update its firmware (s0.5 or later).' }); return false }
      sessionData = null
      setSess({ phase: 'starting', error: null, startedAt: now(), progress: { received: 0, total: 0 } })
      try {
        await client.writeSession(encodeSessionCommand(SESSION_CMD.START, { epochS: Math.floor(now() / 1000) }))
        if (sess().phase === 'starting') setSess({ phase: 'recording' })
        return true
      } catch (error) {
        setSess({ phase: 'error', error: fail(error) })
        return false
      }
    },

    async sessionStop() {
      if (!client?.sessionSupported) return false
      setSess({ phase: 'stopping', error: null })
      try {
        await client.writeSession(encodeSessionCommand(SESSION_CMD.STOP))
        return true
      } catch (error) {
        setSess({ phase: 'error', error: fail(error) })
        return false
      }
    },

    /** Downloads the stored session (also after a reconnect); asks again for lost chunks until it is complete. */
    async sessionDownload() {
      if (!client?.sessionSupported) return false
      dl = new SessionDownload()
      lastChunkAt = now()
      setSess({ phase: 'downloading', error: null, progress: { received: 0, total: 0 } })
      stopWatchdog()
      watchdog = timers.setInterval(() => {
        if (dl && now() - lastChunkAt > 3000) { lastChunkAt = now(); void requestMissing().catch(() => {}) }
      }, 1000)
      try {
        await client.writeSession(encodeSessionCommand(SESSION_CMD.DOWNLOAD))
        return true
      } catch (error) {
        stopWatchdog(); dl = null
        setSess({ phase: 'error', error: fail(error) })
        return false
      }
    },

    /** { header, samples, stream } of the downloaded session, or null. */
    sessionResult: () => sessionData,

    /** Back to idle on this page; the session stays stored on the sensor until the next start or an erase. */
    sessionReset() { stopWatchdog(); dl = null; sessionData = null; setSess({ phase: 'idle', error: null, progress: { received: 0, total: 0 } }) },

    async sessionErase() {
      if (!client?.sessionSupported) return false
      try { await client.writeSession(encodeSessionCommand(SESSION_CMD.ERASE)); return true } catch { return false }
    },

    get firmware() { return firmware },
    get packets() { return tracker.snapshot() },
  }
  return api
}

let singleton = null
/** The app-wide controller (Web Bluetooth, or the simulator with ?liftiqSim=1). */
export function getSensor() {
  if (!singleton) {
    singleton = createController({
      makeTransport: simRequested()
        ? async () => (await import('./sim-transport.js')).loadSimTransport({ speed: simSpeed(), data: simData() })
        : undefined,
    })
  }
  return singleton
}
export function resetSensorForTests() { singleton = null }
