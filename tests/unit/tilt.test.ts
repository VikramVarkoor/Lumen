import { describe, expect, it } from 'vitest'
import { tiltAngles } from '@/lib/fx/tilt'

// How far the middle of the top edge moves on screen under perspective(1000px) rotateX(rx).
function edgeShift(height: number, rxDeg: number) {
  const a = (Math.abs(rxDeg) * Math.PI) / 180
  const half = height / 2
  return Math.max(
    ...[1, -1].map((side) => Math.abs((half * Math.cos(a) * 1000) / (1000 - side * half * Math.sin(a)) - half)),
  )
}

describe('card tilt', () => {
  it('leaves small cards as they were', () => {
    expect(tiltAngles(0.5, -0.5, 300, 500)).toEqual({ rx: 2, ry: 2.5 })
  })

  it('keeps the edges of a very tall card within a few pixels', () => {
    for (const height of [600, 1500, 3000, 8000]) {
      const { rx } = tiltAngles(0, 0.5, 300, height)
      expect(edgeShift(height, rx)).toBeLessThan(8)
    }
  })
})
