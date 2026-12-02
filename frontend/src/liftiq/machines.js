// LIFTIQ-FORK: low-poly machine models with the spots where the LiftIQ sensor can go (new file). Pure data + helpers, no
// three.js (Machine3D.jsx draws them). One model per machine TYPE, not per brand; sizes are typical, in metres, y up, the
// user sits or stands near +z. A spot says how the reps are counted from there:
//   stack   the sensor travels in a straight line (weight stack top plate, sled, smith bar): pulse method
//   rotary  the sensor swings with a lever about a horizontal pivot (every model's pivot axis is x, side to side): tilt
//           method; radiusM = distance from the pivot axis, so an
//           angular speed can also be shown as an estimated linear speed (v = omega x r)
// Design: docs/SESSION_RECORDING_DESIGN.md (LiftIQ repo), decision S4.

const box = (size, pos, role = 'frame', rot) => ({ shape: 'box', size, pos, role, ...(rot ? { rot } : {}) })
const cyl = (radius, length, pos, role = 'frame', rot) => ({ shape: 'cyl', radius, length, pos, role, ...(rot ? { rot } : {}) })
// a bar or lever drawn between two points (exact geometry; the viewer orients it)
const rod = (from, to, radius = 0.03, role = 'moving') => ({ shape: 'rod', from, to, radius, role, pos: from.map((x, i) => (x + to[i]) / 2) })
const DEG = Math.PI / 180

// A weight stack behind the machine: guide rods, plates, top plate (where a stack spot goes).
function stack(x, z, height = 1.9, plates = 12) {
  const parts = [
    cyl(0.012, height, [x - 0.12, height / 2, z]), cyl(0.012, height, [x + 0.12, height / 2, z]),
    box([0.36, 0.06, 0.2], [x, height, z]),
  ]
  for (let i = 0; i < plates; i++) parts.push(box([0.3, 0.045, 0.16], [x, 0.08 + i * 0.05, z], 'plate'))
  parts.push(box([0.3, 0.05, 0.16], [x, 0.08 + plates * 0.05 + 0.03, z], 'moving'))
  return { parts, top: [x, 0.08 + plates * 0.05 + 0.08, z] }
}

const cableStack = (() => {
  const s = stack(0, -0.35)
  return {
    id: 'cable-stack', name: 'Cable machine (weight stack)',
    parts: [
      box([0.08, 2.1, 0.08], [-0.3, 1.05, -0.35]), box([0.08, 2.1, 0.08], [0.3, 1.05, -0.35]), box([0.68, 0.08, 0.5], [0, 2.1, -0.2]),
      cyl(0.05, 0.03, [0, 2.0, 0.05], 'frame', [90 * DEG, 0, 0]), cyl(0.004, 1.2, [0, 1.4, 0.05]),
      box([0.5, 0.05, 0.7], [0, 0.02, -0.2]), ...s.parts,
    ],
    spots: [{ id: 'top-plate', label: 'Top plate of the stack', pos: s.top, mount: 'stack' }],
  }
})()

const leverPulldown = {
  id: 'lever-pulldown', name: 'Lat pulldown with a lever arm',
  pivot: [0, 2.15, -0.55],
  parts: [
    box([0.1, 2.2, 0.1], [0, 1.1, -0.7]), box([0.7, 0.06, 0.9], [0, 0.03, -0.1]),
    box([0.42, 0.08, 0.4], [0, 0.48, 0.25], 'pad'), cyl(0.03, 0.45, [0, 0.24, 0.25]),
    box([0.42, 0.1, 0.12], [0, 0.72, 0.42], 'pad'),
    cyl(0.04, 0.12, [0, 2.15, -0.55], 'frame', [0, 0, 90 * DEG]),
    // the arm: pivot -> forward and down to the handles, with a counterweight horn behind
    rod([0, 2.15, -0.55], [0, 1.84, 0.5], 0.035),
    rod([-0.45, 1.82, 0.52], [0.45, 1.82, 0.52], 0.022),
    rod([0, 2.15, -0.55], [0, 2.3, -0.95], 0.03),
    rod([-0.18, 2.3, -0.95], [0.18, 2.3, -0.95], 0.025),
    cyl(0.17, 0.03, [0.17, 2.3, -0.95], 'plate', [0, 0, 90 * DEG]), cyl(0.17, 0.03, [-0.17, 2.3, -0.95], 'plate', [0, 0, 90 * DEG]),
  ],
  spots: [
    { id: 'arm-end', label: 'End of the arm, near the handles', pos: [0, 1.86, 0.45], mount: 'rotary', radiusM: 1.05 },
    { id: 'arm-middle', label: 'Middle of the arm', pos: [0, 2.03, -0.1], mount: 'rotary', radiusM: 0.5 },
    { id: 'weight-horn', label: 'Weight horn behind the pivot', pos: [0, 2.3, -0.95], mount: 'rotary', radiusM: 0.42 },
  ],
}

const tbarRow = {
  id: 'tbar-row', name: 'T-bar row',
  pivot: [0, 0.06, -1.05],
  parts: [
    box([0.3, 0.08, 0.3], [0, 0.04, -1.05]), cyl(0.04, 0.12, [0, 0.08, -1.05], 'frame', [0, 0, 90 * DEG]),
    // the bar: from the floor pivot up and back to the handle; plates on a sleeve near the handle end
    rod([0, 0.06, -1.05], [0, 0.66, 0.3], 0.03),
    rod([-0.25, 0.66, 0.3], [0.25, 0.66, 0.3], 0.025),
    rod([0, 0.5, -0.06], [0, 0.56, 0.08], 0.23, 'plate'),
    box([0.9, 0.04, 0.4], [0, 0.02, 0.45]), box([0.12, 0.04, 0.3], [-0.25, 0.06, 0.45]), box([0.12, 0.04, 0.3], [0.25, 0.06, 0.45]),
  ],
  spots: [
    { id: 'bar-end', label: 'End of the bar, by the handle', pos: [0, 0.66, 0.24], mount: 'rotary', radiusM: 1.45 },
    { id: 'plate-sleeve', label: 'On the plate sleeve', pos: [0, 0.6, 0.14], mount: 'rotary', radiusM: 1.32 },
    { id: 'bar-middle', label: 'Middle of the bar', pos: [0, 0.33, -0.45], mount: 'rotary', radiusM: 0.66 },
  ],
}

const legExtension = (() => {
  const s = stack(0, -0.75, 1.5, 10)
  return {
    id: 'leg-extension', name: 'Leg extension',
    pivot: [0, 0.55, 0.28],
    parts: [
      box([0.5, 0.08, 0.5], [0, 0.48, 0], 'pad'), box([0.5, 0.6, 0.08], [0, 0.85, -0.28], 'pad'),
      box([0.1, 0.45, 0.6], [0, 0.22, -0.05]), box([0.7, 0.05, 1.4], [0, 0.02, -0.3]),
      cyl(0.04, 0.6, [0, 0.55, 0.28], 'frame', [0, 0, 90 * DEG]),
      rod([0.28, 0.55, 0.28], [0.28, 0.16, 0.42], 0.025),
      cyl(0.06, 0.45, [0, 0.16, 0.42], 'pad', [0, 0, 90 * DEG]),
      ...s.parts,
    ],
    spots: [
      { id: 'shin-arm', label: 'On the lever, just above the shin pad', pos: [0.28, 0.24, 0.39], mount: 'rotary', radiusM: 0.33 },
      { id: 'top-plate', label: 'Top plate of the stack', pos: s.top, mount: 'stack' },
    ],
  }
})()

const leverChestPress = {
  id: 'lever-chest-press', name: 'Chest or shoulder press with lever arms',
  pivot: [0, 1.75, -0.45],
  parts: [
    box([0.5, 0.08, 0.45], [0, 0.48, 0.05], 'pad'), box([0.5, 0.75, 0.08], [0, 0.95, -0.2], 'pad'),
    box([0.1, 1.85, 0.1], [0, 0.92, -0.5]), box([0.8, 0.05, 1.2], [0, 0.02, -0.1]),
    cyl(0.04, 0.9, [0, 1.75, -0.45], 'frame', [0, 0, 90 * DEG]),
    rod([0.38, 1.75, -0.45], [0.38, 1.2, 0.36], 0.03), rod([-0.38, 1.75, -0.45], [-0.38, 1.2, 0.36], 0.03),
    cyl(0.02, 0.2, [0.38, 1.2, 0.36], 'moving'), cyl(0.02, 0.2, [-0.38, 1.2, 0.36], 'moving'),
    rod([0.38, 1.75, -0.45], [0.5, 1.92, -0.75], 0.025), rod([0.5, 1.92, -0.75], [0.75, 1.92, -0.75], 0.022),
    cyl(0.17, 0.03, [0.62, 1.92, -0.75], 'plate', [0, 0, 90 * DEG]),
  ],
  spots: [
    { id: 'arm-handle', label: 'On an arm, near its handle', pos: [0.38, 1.27, 0.3], mount: 'rotary', radiusM: 0.85 },
    { id: 'weight-horn', label: 'Weight horn', pos: [0.5, 1.92, -0.75], mount: 'rotary', radiusM: 0.4 },
  ],
}

const legPressSled = {
  id: 'leg-press-sled', name: 'Leg press or hack squat (sled)',
  parts: [
    box([0.8, 0.05, 2.2], [0, 0.02, 0]), box([0.5, 0.08, 0.5], [0, 0.45, -0.75], 'pad'), box([0.5, 0.7, 0.08], [0, 0.7, -1.0], 'pad', [-35 * DEG, 0, 0]),
    box([0.08, 0.08, 2.0], [-0.35, 0.8, 0.25], 'frame', [-45 * DEG, 0, 0]), box([0.08, 0.08, 2.0], [0.35, 0.8, 0.25], 'frame', [-45 * DEG, 0, 0]),
    box([0.75, 0.7, 0.06], [0, 0.95, 0.35], 'moving', [-45 * DEG, 0, 0]),
    cyl(0.025, 0.3, [0.45, 1.1, 0.5], 'moving', [0, 0, 90 * DEG]), cyl(0.2, 0.03, [0.55, 1.1, 0.5], 'plate', [0, 0, 90 * DEG]),
  ],
  spots: [
    { id: 'sled', label: 'On the sled (foot plate frame)', pos: [0.3, 1.25, 0.62], mount: 'stack' },
    { id: 'plate-horn', label: 'On a plate horn of the sled', pos: [0.45, 1.1, 0.5], mount: 'stack' },
  ],
}

export const MACHINES = Object.freeze([cableStack, leverPulldown, tbarRow, legExtension, leverChestPress, legPressSled])
export const MOUNT_OF_SPOT = Object.freeze({ stack: 'stack', rotary: 'rotary' })

export function machineById(id) {
  return MACHINES.find(m => m.id === id) || null
}

export function spotOf(machineId, spotId) {
  return machineById(machineId)?.spots.find(s => s.id === spotId) || null
}

/** The model to show first for an exercise (name / equipment as openGym gives them), or null. */
export function suggestMachine(name = '', equipment = '') {
  const n = String(name).toLowerCase()
  const e = String(equipment).toLowerCase()
  if (/\bt[- ]?bar\b/.test(n)) return 'tbar-row'
  if (/leg extension/.test(n)) return 'leg-extension'
  if (/leg press|hack squat|sled/.test(n)) return 'leg-press-sled'
  if (/pulldown|pull-down|pull down/.test(n)) return /lever|plate|hammer/.test(n + ' ' + e) ? 'lever-pulldown' : 'cable-stack'
  if (/(chest|shoulder|incline|decline).*press/.test(n) && /lever|plate|machine|hammer/.test(n + ' ' + e)) return 'lever-chest-press'
  if (/cable/.test(n + ' ' + e)) return 'cable-stack'
  if (/lever|leverage/.test(e)) return 'lever-chest-press'
  return null
}

/** Rotating spot: angular speed (deg/s) at the spot -> estimated linear speed (m/s) there. */
export function linearFromAngular(degPerS, radiusM) {
  if (!Number.isFinite(degPerS) || !Number.isFinite(radiusM) || radiusM <= 0) return null
  return degPerS * DEG * radiusM
}

/**
 * What the analysis needs from a placement { kind: 'stack' | 'machine' | 'auto', machine, spot }: the mount, and for a lever
 * spot its distance from the pivot axis. A machine without a chosen spot counts as 'auto'.
 */
export function placementMount(pl) {
  if (pl?.kind === 'stack') return { mount: 'stack', radiusM: null }
  if (pl?.kind === 'machine') {
    const spot = spotOf(pl.machine, pl.spot)
    return spot ? { mount: spot.mount, radiusM: spot.radiusM ?? null } : { mount: 'auto', radiusM: null }
  }
  return { mount: 'auto', radiusM: null }
}
