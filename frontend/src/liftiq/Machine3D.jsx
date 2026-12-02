// LIFTIQ-FORK: 3D view of a machine model with tappable sensor spots (new file). three.js is only loaded with this file,
// which SessionSheet imports lazily, so nothing of it reaches the rest of the app. Drag to turn the model, tap a spot.
// The spots are also listed as buttons under the view: that list works without WebGL and with a screen reader.
import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'

function cssColor(name, fallback) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    return v ? new THREE.Color(v) : new THREE.Color(fallback)
  } catch { return new THREE.Color(fallback) }
}

function buildModel(model, colors) {
  const group = new THREE.Group()
  const mats = {
    frame: new THREE.MeshStandardMaterial({ color: 0x6b7178, roughness: 0.6, metalness: 0.4 }),
    pad: new THREE.MeshStandardMaterial({ color: 0x55606e, roughness: 0.9 }),
    plate: new THREE.MeshStandardMaterial({ color: 0x3d434b, roughness: 0.5, metalness: 0.5 }),
    moving: new THREE.MeshStandardMaterial({ color: colors.moving, roughness: 0.5, metalness: 0.3 }),
  }
  for (const p of model.parts) {
    let mesh
    if (p.shape === 'rod') {
      const from = new THREE.Vector3(...p.from)
      const dir = new THREE.Vector3(...p.to).sub(from)
      mesh = new THREE.Mesh(new THREE.CylinderGeometry(p.radius, p.radius, dir.length(), 20), mats[p.role] || mats.frame)
      mesh.position.copy(from).addScaledVector(dir, 0.5)
      mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize())
    } else {
      const geo = p.shape === 'box' ? new THREE.BoxGeometry(...p.size) : new THREE.CylinderGeometry(p.radius, p.radius, p.length, 20)
      mesh = new THREE.Mesh(geo, mats[p.role] || mats.frame)
      mesh.position.set(...p.pos)
      if (p.rot) mesh.rotation.set(...p.rot)
    }
    group.add(mesh)
  }
  return { group, mats }
}

/** props: model (machines.js), selected (spot id), onSelect(spotId) */
export default function Machine3D({ model, selected, onSelect }) {
  const host = useRef(null)
  const spotsRef = useRef([])
  const selectRef = useRef(onSelect)
  const [webgl, setWebgl] = useState(true)
  selectRef.current = onSelect

  useEffect(() => {
    const el = host.current
    if (!el) return undefined
    let renderer
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    } catch { setWebgl(false); return undefined }
    const accent = cssColor('--acc', '#34c759')
    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(40, 1, 0.05, 50)
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1))
    el.appendChild(renderer.domElement)
    renderer.domElement.style.touchAction = 'none'
    scene.add(new THREE.HemisphereLight(0xffffff, 0x222222, 1.6))
    const sun = new THREE.DirectionalLight(0xffffff, 1.4)
    sun.position.set(2, 4, 3)
    scene.add(sun)
    const { group } = buildModel(model, { moving: 0xc9d1d9 })
    scene.add(group)
    // frame on the machine (before the floor goes in)
    const bbox = new THREE.Box3().setFromObject(group)
    const center = bbox.getCenter(new THREE.Vector3())
    const size = bbox.getSize(new THREE.Vector3()).length()
    const floor = new THREE.Mesh(new THREE.CircleGeometry(size * 0.75, 48), new THREE.MeshStandardMaterial({ color: 0x1b1e22, roughness: 1 }))
    floor.rotation.x = -Math.PI / 2
    scene.add(floor)
    // from the side and a little in front: every lever swings in the y-z plane (pivots turn about x)
    camera.position.set(center.x + size * 1.25, center.y + size * 0.45, center.z + size * 0.55)

    // spots: a sphere and a ring each
    const spotObjs = model.spots.map(s => {
      const g = new THREE.Group()
      g.position.set(...s.pos)
      const ball = new THREE.Mesh(new THREE.SphereGeometry(0.055, 20, 14), new THREE.MeshBasicMaterial({ color: accent }))
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.012, 8, 32), new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.6 }))
      g.add(ball, ring)
      g.userData.spotId = s.id
      ball.userData.spotId = s.id
      scene.add(g)
      return { id: s.id, g, ball, ring }
    })
    spotsRef.current = spotObjs

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.target.copy(center)
    controls.enablePan = false
    controls.minDistance = size * 0.6
    controls.maxDistance = size * 3
    controls.maxPolarAngle = Math.PI * 0.49
    controls.enableDamping = true
    controls.update()

    const resize = () => {
      const w = el.clientWidth || 300
      const h = Math.round(w * 0.75)
      renderer.setSize(w, h)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
    }
    resize()
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null
    ro?.observe(el)

    // tap (not drag) on a spot selects it
    const ray = new THREE.Raycaster()
    let down = null
    const onDown = e => { down = { x: e.clientX, y: e.clientY } }
    const onUp = e => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) { down = null; return }
      down = null
      const r = renderer.domElement.getBoundingClientRect()
      const p = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
      ray.setFromCamera(p, camera)
      // generous hit area: the nearest spot within 30 px on screen
      let best = null
      for (const s of spotObjs) {
        const v = s.g.position.clone().project(camera)
        const dx = (v.x - p.x) * r.width / 2, dy = (v.y - p.y) * r.height / 2
        const d = Math.hypot(dx, dy)
        if (d < 30 && (!best || d < best.d)) best = { id: s.id, d }
      }
      if (best) selectRef.current?.(best.id)
    }
    renderer.domElement.addEventListener('pointerdown', onDown)
    renderer.domElement.addEventListener('pointerup', onUp)

    let raf = 0
    let t = 0
    const loop = () => {
      t += 0.05
      for (const s of spotsRef.current) {
        s.ring.lookAt(camera.position)
        const on = s.g.userData.selected
        const k = on ? 1.35 : 1 + 0.12 * Math.sin(t * 2)
        s.g.scale.setScalar(k)
        s.ring.material.opacity = on ? 1 : 0.55
      }
      controls.update()
      renderer.render(scene, camera)
      raf = requestAnimationFrame(loop)
    }
    loop()

    return () => {
      cancelAnimationFrame(raf)
      ro?.disconnect()
      renderer.domElement.removeEventListener('pointerdown', onDown)
      renderer.domElement.removeEventListener('pointerup', onUp)
      controls.dispose()
      scene.traverse(o => { o.geometry?.dispose?.(); if (o.material) [].concat(o.material).forEach(m => m.dispose?.()) })
      renderer.dispose()
      renderer.domElement.remove()
    }
  }, [model])

  // mark the selected spot (drawn by the loop)
  useEffect(() => {
    for (const s of spotsRef.current) s.g.userData.selected = s.id === selected
  }, [selected, model])

  return <div>
    {webgl && <div ref={host} data-testid="liftiq-machine-3d" style={{ width: '100%', borderRadius: 12, overflow: 'hidden', background: 'var(--fill-2, #1c1c1e)' }} />}
    {!webgl && <div className="muted small" style={{ marginBottom: 6 }}>3D view not available in this browser; pick the spot below.</div>}
    {webgl && <div className="dim small" style={{ margin: '6px 0' }}>Drag to turn the machine. Tap the dot where the sensor is.</div>}
    <div role="radiogroup" aria-label="Where the sensor is" style={{ display: 'grid', gap: 6 }}>
      {model.spots.map(s => (
        <button key={s.id} type="button" role="radio" aria-checked={s.id === selected} onClick={() => onSelect(s.id)}
          style={{ display: 'block', width: '100%', textAlign: 'left', minHeight: 44, borderRadius: 10, padding: '8px 12px', font: 'inherit', cursor: 'pointer',
            border: '1px solid ' + (s.id === selected ? 'var(--acc)' : 'var(--sep, #333)'), background: s.id === selected ? 'rgba(52,199,89,.14)' : 'transparent', color: 'var(--label, #fff)' }}>
          <span style={{ fontWeight: 600, display: 'block' }}>{s.id === selected ? '● ' : ''}{s.label}</span>
          <span className="dim small" style={{ display: 'block' }}>
            {s.mount === 'rotary' ? 'Swings with the lever: reps from its angle' : 'Moves in a straight line: reps from its travel'}
          </span>
        </button>
      ))}
    </div>
  </div>
}
