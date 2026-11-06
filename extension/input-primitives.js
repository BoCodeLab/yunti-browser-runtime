// Geometry for input primitives that CDP needs as coordinates: a range drag
// needs a monotonic path, a wheel needs bounded deltas, and focus/blur need no
// coordinates at all. Pure functions keep the behaviour testable.

export function normalizeWheelDelta({ deltaX = 0, deltaY = 0 } = {}) {
  const clamp = (value) => Math.max(-10_000, Math.min(10_000, Math.round(Number(value) || 0)))
  return { deltaX: clamp(deltaX), deltaY: clamp(deltaY) }
}

export function planRangePath({ from, to, steps = 10 } = {}) {
  if (!from || !to) throw new Error("planRangePath requires from and to points")
  const requested = Number(steps)
  const count = Number.isFinite(requested)
    ? Math.max(1, Math.min(50, Math.floor(requested)))
    : 10
  const path = []
  for (let index = 1; index <= count; index += 1) {
    const ratio = index / count
    path.push({
      x: Math.round(from.x + (to.x - from.x) * ratio),
      y: Math.round(from.y + (to.y - from.y) * ratio),
    })
  }
  return path
}

export function normalizePoint(point) {
  return {
    x: Math.round(Number(point?.x) || 0),
    y: Math.round(Number(point?.y) || 0),
  }
}
