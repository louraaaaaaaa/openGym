// LIFTIQ-FORK: "Sensor session" bottom sheet (new file). The sensor stays on the machine for every set of every person;
// the phone is needed to start and, at the end, to stop, download and review. Stages:
//   Connect -> Setup (where the sensor is: weight stack, or a spot on a 3D machine model; who trains in which order)
//   -> Recording (phone can go away)
//   -> Downloading -> Review (sets per person, reps, weights) -> my sets are written into this exercise.
// Plain English on purpose (deliberate deviation, see LIFTIQ-FORK.md). Design: docs/SESSION_RECORDING_DESIGN.md (LiftIQ repo).
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { useUI } from '../store/useUI.js'
import { useStore } from '../store/useStore.js'
import { Button, Segmented, Stepper, TextField } from '../components/ui.jsx'
import SensorPanel from './SensorPanel.jsx'
import { sensorStore } from './mini-store.js'
import { getSensor } from './controller.js'
import { analyzeSession, reviewRows, ignoredSegments, cyclePerson, planWrite, sessionCsv, rawSessionCsv, ME } from './session-review.js'
import { mmss } from './format.js'
import { MACHINES, machineById, spotOf, suggestMachine, linearFromAngular, placementMount } from './machines.js'
import PKG from './vendor/liftiq-sensor/VERSION.json'

const PEOPLE_KEY = 'liftiq.people'
const MOUNT_KEY = 'liftiq.mount.'
const SESSIONS_KEY = 'liftiq.sessions'
const PLACES = [{ value: 'stack', label: 'Weight stack' }, { value: 'machine', label: 'On the machine' }, { value: 'auto', label: 'Not sure' }]
// three.js comes with this component only, so it loads when someone opens the 3D view
const Machine3D = lazy(() => import('./Machine3D.jsx'))

/** Stored placement per exercise: { kind: 'stack' | 'machine' | 'auto', machine, spot } (older builds stored a mount string). */
function readPlacement(entryId, suggested) {
  const v = read(MOUNT_KEY + entryId, null)
  if (v && typeof v === 'object' && v.kind) return v
  if (v === 'stack') return { kind: 'stack' }
  if (v === 'rotary') return { kind: 'machine', machine: suggested || 'lever-pulldown', spot: null }
  if (suggested && suggested !== 'cable-stack') return { kind: 'machine', machine: suggested, spot: null }
  return { kind: suggested === 'cable-stack' ? 'stack' : 'auto' }
}


const read = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d } catch { return d } }
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch { /* storage full or blocked */ } }

function download(text, name) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }))
  const a = Object.assign(document.createElement('a'), { href: url, download: name })
  document.body.append(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

/** ctx: { entryIdx, entryId, title, equipment, unit, sensor? } */
export function openSessionSheet(ctx) {
  const sensor = ctx.sensor || getSensor()
  let handle = null
  handle = useUI.getState().openSheet(close => (
    <SessionSheet {...ctx} sensor={sensor} close={close} lock={v => handle?.lock(v)} />
  ), { locked: false })
  return handle
}

function People({ people, setPeople }) {
  const [name, setName] = useState('')
  const add = () => {
    const n = name.trim().slice(0, 24)
    if (!n || people.some(p => p.toLowerCase() === n.toLowerCase())) return
    setPeople([...people, n]); setName('')
  }
  return <div>
    <div className="muted small" style={{ marginBottom: 6 }}>Who trains, in the order you take turns</div>
    <ol style={{ margin: '0 0 8px', paddingLeft: 22 }}>
      {people.map((p, i) => <li key={p} style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40 }}>
        <span style={{ flex: 1 }}>{p}{i === 0 ? ' (you)' : ''}</span>
        {i > 0 && <Button variant="ghost" size="small" className="dim" onClick={() => setPeople(people.filter(x => x !== p))} aria-label={'Remove ' + p}>Remove</Button>}
      </li>)}
    </ol>
    <div style={{ display: 'flex', gap: 8 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <TextField value={name} onChange={e => setName(e.target.value)} placeholder="Add a training partner" maxLength={24}
          onKeyDown={e => { if (e.key === 'Enter') add() }} style={{ width: '100%' }} aria-label="Training partner's name" />
      </div>
      <div style={{ flex: 'none' }}><Button variant="tinted" onClick={add} disabled={!name.trim()}>Add</Button></div>
    </div>
  </div>
}

function Placement({ placement, setPlacement }) {
  const model = placement.kind === 'machine' ? machineById(placement.machine) || MACHINES[1] : null
  return <div>
    <div className="muted small" style={{ marginBottom: 6 }}>Where is the sensor?</div>
    <Segmented options={PLACES} value={placement.kind} onChange={kind => setPlacement(kind === 'machine'
      ? { kind, machine: placement.machine || 'lever-pulldown', spot: placement.spot ?? null } : { ...placement, kind })} />
    {placement.kind === 'stack' && <div className="dim small" style={{ margin: '6px 0 0' }}>On the top plate of the weight stack: it moves up and down.</div>}
    {placement.kind === 'auto' && <div className="dim small" style={{ margin: '6px 0 0' }}>The method is picked from the recording.</div>}
    {model && <div style={{ marginTop: 10 }}>
      <label className="muted small" style={{ display: 'block', marginBottom: 4 }} htmlFor="liftiq-machine">Machine</label>
      <select id="liftiq-machine" className="field" value={model.id} style={{ width: '100%', marginBottom: 8 }}
        onChange={e => setPlacement({ kind: 'machine', machine: e.target.value, spot: null })}>
        {MACHINES.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select>
      <Suspense fallback={<div className="muted small" style={{ padding: 20, textAlign: 'center' }}>Loading the 3D view…</div>}>
        <Machine3D model={model} selected={placement.spot} onSelect={spot => setPlacement({ kind: 'machine', machine: model.id, spot })} />
      </Suspense>
    </div>}
  </div>
}

function SessionSheet({ entryIdx, entryId, title, equipment = '', unit = 'kg', sensor, close, lock }) {
  const s = sensorStore.use()
  const ss = s.session
  const connected = s.status === 'connected'
  const [people, setPeopleState] = useState(() => { const p = read(PEOPLE_KEY, [ME]); return Array.isArray(p) && p[0] === ME ? p : [ME] })
  const setPeople = p => { setPeopleState(p); write(PEOPLE_KEY, p) }
  const [placement, setPlacementState] = useState(() => readPlacement(entryId, suggestMachine(title, equipment)))
  const setPlacement = pl => { setPlacementState(pl); write(MOUNT_KEY + entryId, pl) }
  const { mount, radiusM } = placementMount(placement)
  const placed = placement.kind !== 'machine' || Boolean(spotOf(placement.machine, placement.spot))
  const [overrides, setOverrides] = useState({})
  const [edits, setEdits] = useState({})
  const [restored, setRestored] = useState([])
  const [weights, setWeights] = useState({})
  const [open, setOpen] = useState(null) // the set row being edited

  const result = ss.phase === 'review' ? sensor.sessionResult() : null
  const split = useMemo(() => (result ? analyzeSession(result.samples, { mount }) : null), [result, mount])
  const rows = split ? reviewRows(split, { people, overrides, edits, restored, weights }) : []
  const ignored = split ? ignoredSegments(split, restored) : []
  const mine = rows.filter(r => r.personIdx === 0)
  const startMs = result ? (result.header.startEpochS ? result.header.startEpochS * 1000 : ss.startedAt || Date.now()) : 0
  // `lock` is a fresh closure every render: not a dependency (it would loop)
  useEffect(() => { lock(ss.phase === 'downloading') }, [ss.phase]) // eslint-disable-line

  const save = () => {
    useStore.getState().update(S => {
      const e = S.active?.entries?.[entryIdx]
      if (!e || e.id !== entryId) return
      e.sets = planWrite(e.sets, mine, split, { sessionStartMs: startMs, fw: s.info || '', pkg: PKG.version })
    }, true)
    // everyone's sets, compact, so a partner's numbers are not lost (openGym keeps one profile)
    const others = rows.filter(r => r.personIdx !== 0)
    if (others.length) {
      const list = read(SESSIONS_KEY, [])
      list.unshift({ at: startMs, exercise: title, rows: rows.map(r => ({ person: r.person, reps: r.reps, w: r.weight, speed: r.meanSpeed, unit: r.unit })) })
      write(SESSIONS_KEY, list.slice(0, 30))
    }
    sensor.sessionReset()
    useUI.getState().toast?.(mine.length === 1 ? '1 set saved' : mine.length + ' sets saved')
    close()
  }

  const header = <>
    <h3 style={{ marginBottom: 2 }}>Sensor session</h3>
    <div className="muted small" style={{ marginBottom: 14 }}>{title}</div>
  </>

  if (!connected && ss.phase !== 'review') {
    return <div className="liftiq-session">{header}
      {ss.phase === 'recording' && <div className="small" style={{ marginBottom: 10 }}>The sensor is recording a session. Connect to stop it and download the sets.</div>}
      <SensorPanel sensor={sensor} />
      <div style={{ height: 10 }} />
      <Button variant="ghost" className="dim" onClick={close}>Close</Button>
    </div>
  }

  if (!s.sessionSupported && ss.phase !== 'review') {
    return <div className="liftiq-session">{header}
      <div className="small" role="alert" style={{ marginBottom: 12 }}>This sensor cannot record sessions yet. Update its firmware to liftiq-fw s0.5 or later. Recording single sets with the set menu still works.</div>
      <Button variant="ghost" className="dim" onClick={close}>Close</Button>
    </div>
  }

  if (ss.phase === 'idle' || ss.phase === 'error' || ss.phase === 'starting') {
    return <div className="liftiq-session">{header}
      {ss.error && <div className="small" role="alert" style={{ color: 'var(--red)', marginBottom: 10 }}>{ss.error}</div>}
      <Placement placement={placement} setPlacement={setPlacement} />
      <div style={{ height: 16 }} />
      <People people={people} setPeople={setPeople} />
      <div style={{ height: 16 }} />
      <Button variant="primary" icon="play" disabled={ss.phase === 'starting' || !placed} onClick={() => sensor.sessionStart()}>Start session</Button>
      {!placed && <div className="dim small" style={{ marginTop: 6 }}>Tap the spot where the sensor is first.</div>}
      <div className="dim small" style={{ marginTop: 8 }}>Then do all your sets. You can put the phone away; come back when the sensor comes off.</div>
      <div style={{ height: 6 }} />
      <Button variant="ghost" className="dim" onClick={close}>Cancel</Button>
    </div>
  }

  if (ss.phase === 'recording' || ss.phase === 'stopping') {
    return <div className="liftiq-session">{header}
      <div style={{ textAlign: 'center', margin: '8px 0 16px' }}>
        <div className="muted small">Recording on the sensor</div>
        <div style={{ fontSize: 56, fontWeight: 700, fontVariantNumeric: 'tabular-nums', lineHeight: 1.1 }} data-testid="liftiq-session-elapsed">{mmss(ss.status?.recordedS ?? 0)}</div>
        <div className="muted small">{people.length > 1 ? people.join(', ') + ', taking turns' : 'Just you'}</div>
      </div>
      <div className="dim small" style={{ marginBottom: 14, textAlign: 'center' }}>Put the phone away. Stop when everyone is done and before the sensor comes off.</div>
      <Button variant="danger" icon="pause" disabled={ss.phase === 'stopping'} style={{ minHeight: 60, fontSize: 18 }} onClick={() => sensor.sessionStop()}>{ss.phase === 'stopping' ? 'Stopping…' : 'Stop session'}</Button>
      <div style={{ height: 6 }} />
      <Button variant="ghost" className="dim" onClick={close}>Close (keeps recording)</Button>
    </div>
  }

  if (ss.phase === 'downloading' || ss.phase === 'stopped-offline') {
    const { received = 0, total = 0 } = ss.progress || {}
    const pct = total ? Math.round((100 * received) / total) : 0
    return <div className="liftiq-session">{header}
      {ss.phase === 'stopped-offline'
        ? <><div className="small" style={{ marginBottom: 10 }}>The connection dropped during the download. The session is safe on the sensor.</div>
          <Button variant="primary" onClick={() => sensor.sessionDownload()}>Download again</Button></>
        : <><div className="muted small" style={{ marginBottom: 6 }}>Downloading the session… {pct} %</div>
          <div style={{ height: 8, borderRadius: 4, background: 'var(--fill-3)', overflow: 'hidden' }}><div style={{ width: pct + '%', height: '100%', background: 'var(--acc)' }} /></div></>}
    </div>
  }

  // review
  const step = unit === 'lb' ? 5 : 2.5
  return <div className="liftiq-session">{header}
    <div className="muted small" style={{ marginBottom: 8 }}>{rows.length} {rows.length === 1 ? 'set' : 'sets'} found · tap a name to change who did the set</div>
    {people.length > 1 && <div style={{ display: 'grid', gap: 6, marginBottom: 12 }}>
      {people.map((p, i) => <Stepper key={p} label={p + ' · weight'} unit={unit} value={weights[i] ?? 0} step={step} min={0} max={1000} onChange={v => setWeights({ ...weights, [i]: v })} />)}
    </div>}
    {people.length === 1 && <div style={{ marginBottom: 12 }}>
      <Stepper label="Weight" unit={unit} value={weights[0] ?? 0} step={step} min={0} max={1000} onChange={v => setWeights({ ...weights, 0: v })} />
    </div>}
    <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }} data-testid="liftiq-session-rows">
      {rows.map(r => <li key={r.k} style={{ border: '1px solid var(--sep)', borderRadius: 12, padding: '8px 10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="muted small" style={{ width: 42 }}>Set {r.n}</span>
          <Button variant={r.personIdx === 0 ? 'tinted' : 'plain'} size="small" onClick={() => setOverrides(cyclePerson(overrides, rows, r.k, people.length))} aria-label={'Set ' + r.n + ' was done by ' + r.person + '; tap to change'}>{r.person}</Button>
          <span style={{ flex: 1, textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap' }}>{r.reps} {r.reps === 1 ? 'rep' : 'reps'}{r.edited ? ' *' : ''}</span>
          <Button variant="ghost" size="small" onClick={() => setOpen(open === r.k ? null : r.k)} aria-expanded={open === r.k}>{open === r.k ? 'Done' : 'Edit'}</Button>
        </div>
        <div className="dim small" style={{ marginTop: 2 }}>
          {r.meanSpeed === null ? '' : (r.unit === 'm/s' ? r.meanSpeed.toFixed(2) : Math.round(r.meanSpeed)) + ' ' + r.unit + ' mean peak'}
          {r.meanSpeed !== null && r.unit !== 'm/s' && radiusM ? ' (about ' + linearFromAngular(r.meanSpeed, radiusM).toFixed(2) + ' m/s at the sensor)' : ''}
          {r.lossPct === null ? '' : ' · ' + Math.round(r.lossPct) + ' % slower at the end'}
          {r.restBeforeS ? ' · rest ' + mmss(r.restBeforeS) : ''}{r.restored ? ' · added by you' : ''}
        </div>
        {open === r.k && <div style={{ marginTop: 8 }}>
          <Stepper label="Reps" value={r.reps} step={1} min={0} max={99} decimal={false} onChange={v => setEdits({ ...edits, [r.k]: v })} />
          {r.edited && <Button variant="plain" size="small" onClick={() => { const e = { ...edits }; delete e[r.k]; setEdits(e) }}>Use detected ({r.detected})</Button>}
          {r.restored && <Button variant="plain" size="small" onClick={() => setRestored(restored.filter(k => k !== r.k))}>Not a set</Button>}
        </div>}
      </li>)}
    </ol>
    {ignored.length > 0 && <details style={{ margin: '10px 0' }}>
      <summary className="muted small">{ignored.length} short {ignored.length === 1 ? 'movement' : 'movements'} ignored (loading, adjusting)</summary>
      {ignored.map(g => <div key={g.k} style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40 }}>
        <span className="dim small" style={{ flex: 1 }}>at {mmss(g.tStart)} · {g.reason}</span>
        <Button variant="plain" size="small" onClick={() => setRestored([...restored, g.k])}>Count as a set</Button>
      </div>)}
    </details>}
    <div style={{ height: 12 }} />
    <Button variant="primary" icon="check" disabled={!mine.length} onClick={save}>{mine.length ? 'Save my ' + mine.length + (mine.length === 1 ? ' set' : ' sets') : 'No sets of yours'}</Button>
    <div style={{ height: 6 }} />
    <div style={{ display: 'flex', gap: 6 }}>
      <Button variant="plain" size="small" onClick={() => download(sessionCsv(rows, { exercise: title, startedAtMs: startMs }), 'liftiq-session-' + new Date(startMs).toISOString().slice(0, 10) + '.csv')}>Everyone's sets (CSV)</Button>
      <Button variant="plain" size="small" onClick={() => download(rawSessionCsv(result.samples), 'liftiq-session-raw-' + new Date(startMs).toISOString().slice(0, 10) + '.csv')}>Raw recording</Button>
    </div>
    <div style={{ height: 6 }} />
    <Button variant="ghost" className="dim" onClick={() => { sensor.sessionReset(); close() }}>Discard (the recording stays on the sensor)</Button>
  </div>
}
