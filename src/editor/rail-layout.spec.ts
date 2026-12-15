import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutRail, type RailItemGeom } from './rail-layout'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('layoutRail never overlaps for 200 random items across seeded PRNG runs', () => {
  const gap = 8
  const minTop = 4
  for (const seed of [1, 42, 1337, 99999]) {
    const rand = mulberry32(seed)
    const items: RailItemGeom[] = []
    const prioIdx = Math.floor(rand() * 200)
    for (let i = 0; i < 200; i += 1) {
      items.push({
        id: `item-${i.toString().padStart(3, '0')}`,
        desired: Math.floor(rand() * 4000),
        height: 40 + Math.floor(rand() * 140),
        priority: i === prioIdx
      })
    }

    const res = layoutRail(items, gap, minTop)
    assert.equal(res.placements.length, 200)
    const byId = new Map(items.map((it) => [it.id, it]))

    for (let i = 0; i < res.placements.length; i += 1) {
      const p = res.placements[i]
      assert.ok(p.y >= minTop, `y=${p.y} < minTop=${minTop}`)
      if (i > 0) {
        const prev = res.placements[i - 1]
        const prevHeight = byId.get(prev.id)!.height
        assert.ok(
          p.y >= prev.y + prevHeight + gap - 1e-6,
          `Overlap: prev (${prev.y} + ${prevHeight} + ${gap}) > cur (${p.y})`
        )
      }
    }

    const last = res.placements[res.placements.length - 1]
    assert.equal(res.bottom, last.y + byId.get(last.id)!.height)
  }
})

test('priority item lands exactly at desired when there is space above', () => {
  const items: RailItemGeom[] = [
    { id: 'a', desired: 20, height: 60, priority: false },
    { id: 'b', desired: 400, height: 80, priority: true },
    { id: 'c', desired: 410, height: 60, priority: false }
  ]
  const res = layoutRail(items, 8, 4)
  const b = res.placements.find((p) => p.id === 'b')!
  assert.equal(b.y, 400)
  assert.equal(b.displaced, false)
  const c = res.placements.find((p) => p.id === 'c')!
  assert.equal(c.y, 488)
  assert.equal(c.displaced, true)
})

test('top-overflow re-sweep keeps y >= minTop when priority yields', () => {
  const items: RailItemGeom[] = [
    { id: 'a', desired: 10, height: 60, priority: false },
    { id: 'b', desired: 20, height: 60, priority: false },
    { id: 'p', desired: 30, height: 60, priority: true }
  ]
  const res = layoutRail(items, 8, 4)
  assert.ok(res.placements.every((p) => p.y >= 4))
  assert.deepEqual(
    res.placements.map((p) => p.y),
    [4, 72, 140]
  )
})

test('layoutRail is deterministic and stable for identical input', () => {
  const items: RailItemGeom[] = [
    { id: 'x', desired: 100, height: 50, priority: false },
    { id: 'y', desired: 100, height: 50, priority: false },
    { id: 'z', desired: 120, height: 50, priority: true }
  ]
  const r1 = layoutRail(items)
  const r2 = layoutRail([...items].reverse())
  assert.deepEqual(r1, r2)
  assert.equal(layoutRail([]).bottom, 0)
})
