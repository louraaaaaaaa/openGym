// LIFTIQ-FORK: machine models and sensor spots (data checks; the 3D drawing is checked in the browser).
import { describe, expect, it } from 'vitest'
import { MACHINES, machineById, spotOf, suggestMachine, linearFromAngular, placementMount } from './machines.js'

describe('machine models', () => {
  it('ids are unique, every model has parts and at least one spot', () => {
    expect(new Set(MACHINES.map(m => m.id)).size).toBe(MACHINES.length)
    for (const m of MACHINES) {
      expect(m.parts.length).toBeGreaterThan(3)
      expect(m.spots.length).toBeGreaterThan(0)
      expect(new Set(m.spots.map(s => s.id)).size).toBe(m.spots.length)
    }
  })

  it('every spot has a mount the analysis knows; rotating spots have a pivot and a radius', () => {
    for (const m of MACHINES) for (const s of m.spots) {
      expect(['stack', 'rotary']).toContain(s.mount)
      expect(s.pos).toHaveLength(3)
      expect(s.label.length).toBeGreaterThan(5)
      if (s.mount === 'rotary') {
        expect(m.pivot).toHaveLength(3)
        expect(s.radiusM).toBeGreaterThan(0.1)
        expect(s.radiusM).toBeLessThan(2)
        // the stated radius is the spot's distance to the pivot axis (every pivot turns about x, side to side), to scale
        const d = Math.hypot(s.pos[1] - m.pivot[1], s.pos[2] - m.pivot[2])
        expect(Math.abs(d - s.radiusM)).toBeLessThan(0.15)
      }
    }
  })

  it('parts are well formed and sit above the floor', () => {
    for (const m of MACHINES) for (const p of m.parts) {
      expect(['box', 'cyl', 'rod']).toContain(p.shape)
      expect(p.pos[1]).toBeGreaterThanOrEqual(0)
      if (p.shape === 'box') expect(p.size.every(x => x > 0)).toBe(true)
      else if (p.shape === 'rod') expect(p.radius > 0 && Math.hypot(...p.to.map((x, i) => x - p.from[i])) > 0.05).toBe(true)
      else expect(p.radius > 0 && p.length > 0).toBe(true)
    }
  })

  it('suggests a model from the exercise name', () => {
    expect(suggestMachine('T-Bar Row')).toBe('tbar-row')
    expect(suggestMachine('Lever Lat Pulldown')).toBe('lever-pulldown')
    expect(suggestMachine('Cable Lat Pulldown', 'cable')).toBe('cable-stack')
    expect(suggestMachine('Lever Leg Extension', 'leverage machine')).toBe('leg-extension')
    expect(suggestMachine('Sled 45 Degree Leg Press', 'sled machine')).toBe('leg-press-sled')
    expect(suggestMachine('Lever Chest Press', 'leverage machine')).toBe('lever-chest-press')
    expect(suggestMachine('Cable Seated Row', 'cable')).toBe('cable-stack')
    expect(suggestMachine('Dumbbell Curl', 'dumbbell')).toBeNull()
  })

  it('lookups and the linear-speed estimate', () => {
    expect(machineById('tbar-row').name).toMatch(/T-bar/)
    expect(spotOf('tbar-row', 'bar-end').mount).toBe('rotary')
    expect(spotOf('tbar-row', 'nope')).toBeNull()
    expect(linearFromAngular(120, 1.05)).toBeCloseTo(2.2, 1)
    expect(linearFromAngular(120, 0)).toBeNull()
  })
})

describe('placement -> how reps are counted', () => {
  it('weight stack, a spot on a model, or decided from the data', () => {
    expect(placementMount({ kind: 'stack' })).toEqual({ mount: 'stack', radiusM: null })
    expect(placementMount({ kind: 'auto' })).toEqual({ mount: 'auto', radiusM: null })
    expect(placementMount({ kind: 'machine', machine: 'lever-pulldown', spot: 'arm-end' })).toEqual({ mount: 'rotary', radiusM: 1.05 })
    expect(placementMount({ kind: 'machine', machine: 'leg-press-sled', spot: 'sled' })).toEqual({ mount: 'stack', radiusM: null })
    expect(placementMount({ kind: 'machine', machine: 'tbar-row', spot: null })).toEqual({ mount: 'auto', radiusM: null })
  })
})
