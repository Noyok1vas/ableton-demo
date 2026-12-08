/**
 * A shape's nodal lines as a distance field, for surfacing a pad in
 * Grasshopper (see tools/pad-field/README.md).
 *
 * The same figure the sand is poured on: every set of lines traced where
 * ψ = 0 (chladni2/sand.ts `trace`), kept where the set's `inside` holds, the
 * drawn outline added, then each copy placed and TWIST / SPREAD / size applied
 * just as `pour` moves the grains. No sand, noise, halo or fill: only the
 * lines a surface would follow.
 *
 * From those segments, on a res × res grid over ±span (figure units: body
 * radius × size, y down, as the canvas draws it), four channels:
 *
 *   dLine   distance to the nearest main line
 *   wLine   that line's weight (mode cross-fade × copy weight), 0..1
 *   dFaint  distance to the nearest faint (TEXTURE) line
 *   wFaint  its weight
 *   psi     the main vibration itself, signed, peak |psi| = 1 inside the body
 *   dZero   distance to psi = 0 (the same lines, but as one smooth field's zero set:
 *           continuous, no loose ends; TWIST / SPREAD / copies are not applied)
 *   gZero   that zero line's strength, 0..1 (|grad psi| there, normalised): weak,
 *           glancing lines fade, strong ones stay
 *
 * Distances are exact to the nearest segment, found by seeding each segment's
 * cells and sweeping nearest-segment ids across the grid twice (8SSEDT).
 * Where a channel has no lines at all, its distance is NO_LINE.
 */

import { SAND_TUNING, trace, type Figure } from '../chladni2/sand.ts'
import { buildShape, type ShapeParams } from './shape.ts'

export const FIELD_CHANNELS = ['dLine', 'wLine', 'dFaint', 'wFaint', 'psi', 'dZero', 'gZero'] as const
export const NO_LINE = 1000

export type FieldOptions = {
  /** Samples per side. */
  res?: number
  /** Half-width of the sampled square, in figure units. */
  span?: number
  /** Cells per side the lines are traced on (finer = smoother lines). */
  traceCells?: number
}

/** Segments as x0, y0, x1, y1, weight — five numbers each. */
export type Segments = number[]

export type PadField = {
  res: number
  span: number
  /** Channels one after another, each res × res, row 0 at y = −span (top). */
  data: Float32Array
  line: Segments
  faint: Segments
}

const SEG = 5

/** Where `pour` would move a grain at (x, y): TWIST, SPREAD, size. */
function finalWarp(fig: Figure): (x: number, y: number) => [number, number] {
  const T = { ...SAND_TUNING, ...fig.tuning }
  const twist = fig.twist
  const stretch = 1 + T.spreadStretch * fig.spread
  return (x, y) => {
    if (twist > 0) {
      const r = Math.hypot(x, y)
      const theta = Math.atan2(y, x)
      const u = ((((theta + Math.PI / 2) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) / (2 * Math.PI)
      const r2 = r * (1 - T.spiralDrop * twist * u)
      const t2 = theta + T.vortexTurn * twist * Math.max(0, 1 - r2)
      x = Math.cos(t2) * r2
      y = Math.sin(t2) * r2
    }
    return [x * stretch * fig.size, y * fig.size]
  }
}

/** The figure's lines, placed and warped, split into main and faint. */
export function figureSegments(fig: Figure, traceCells = 260): { line: Segments; faint: Segments } {
  const line: Segments = []
  const faint: Segments = []
  const warp = finalWarp(fig)
  const copies = fig.copies ?? [{ dx: 0, dy: 0, rot: 0, scale: 1, weight: 1 }]
  const step = (2 * fig.reach) / traceCells

  // Body-unit pieces of each set, before copies.
  const sets: { segs: number[]; weight: number; faint: boolean }[] = []
  for (const lines of fig.lines) {
    if (lines.weight <= 0) continue
    const raw = trace(lines.psi, fig.reach, traceCells)
    const segs: number[] = []
    for (let s = 0; s < raw.length; s += 4) {
      if (lines.inside((raw[s] + raw[s + 2]) / 2, (raw[s + 1] + raw[s + 3]) / 2)) {
        segs.push(raw[s], raw[s + 1], raw[s + 2], raw[s + 3])
      }
    }
    sets.push({ segs, weight: lines.weight, faint: !!lines.faint })
  }
  if (fig.outline && fig.outline.weight > 0) {
    const { length, at } = fig.outline
    const n = Math.max(32, Math.ceil(length / step))
    const segs: number[] = []
    let prev = at(0)
    for (let k = 1; k <= n; k++) {
      const p = at((k % n) / n)
      segs.push(prev.x, prev.y, p.x, p.y)
      prev = p
    }
    sets.push({ segs, weight: fig.outline.weight, faint: false })
  }

  for (const copy of copies) {
    const cs = Math.cos(copy.rot) * copy.scale
    const sn = Math.sin(copy.rot) * copy.scale
    const place = (x: number, y: number) => warp(x * cs - y * sn + copy.dx, x * sn + y * cs + copy.dy)
    for (const set of sets) {
      const out = set.faint ? faint : line
      const w = Math.min(1, set.weight * copy.weight)
      for (let s = 0; s < set.segs.length; s += 4) {
        const [x0, y0] = place(set.segs[s], set.segs[s + 1])
        const [x1, y1] = place(set.segs[s + 2], set.segs[s + 3])
        // TWIST tears the plane at 12 o'clock: drop pieces it pulls apart.
        if (Math.hypot(x1 - x0, y1 - y0) > 6 * step * fig.size * Math.max(1, copy.scale)) continue
        out.push(x0, y0, x1, y1, w)
      }
    }
  }
  return { line, faint }
}

/** Distance from (px, py) to segment k of `segs`. */
function segDist(segs: Segments, k: number, px: number, py: number): number {
  const o = k * SEG
  const ax = segs[o]
  const ay = segs[o + 1]
  const dx = segs[o + 2] - ax
  const dy = segs[o + 3] - ay
  const len2 = dx * dx + dy * dy
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0
  t = t < 0 ? 0 : t > 1 ? 1 : t
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}

/** Nearest-segment distance and weight on the grid, into `d` and `w`. */
function distanceField(segs: Segments, res: number, span: number, d: Float32Array, w: Float32Array) {
  const count = segs.length / SEG
  if (count === 0) {
    d.fill(NO_LINE)
    w.fill(0)
    return
  }
  const h = (2 * span) / res
  const cx = (i: number) => -span + (i + 0.5) * h
  const near = new Int32Array(res * res).fill(-1)
  const best = new Float32Array(res * res).fill(Infinity)

  const offer = (i: number, j: number, k: number) => {
    if (i < 0 || j < 0 || i >= res || j >= res) return
    const c = j * res + i
    const dist = segDist(segs, k, cx(i), cx(j))
    if (dist < best[c]) {
      best[c] = dist
      near[c] = k
    }
  }

  // Seed: every cell a segment passes through, and its eight neighbours.
  for (let k = 0; k < count; k++) {
    const o = k * SEG
    const len = Math.hypot(segs[o + 2] - segs[o], segs[o + 3] - segs[o + 1])
    const n = Math.max(1, Math.ceil((2 * len) / h))
    for (let s = 0; s <= n; s++) {
      const x = segs[o] + ((segs[o + 2] - segs[o]) * s) / n
      const y = segs[o + 1] + ((segs[o + 3] - segs[o + 1]) * s) / n
      const i = Math.floor((x + span) / h)
      const j = Math.floor((y + span) / h)
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) offer(i + a, j + b, k)
    }
  }

  // Sweep nearest ids forward then back (and once more, to settle corners).
  const pull = (i: number, j: number, a: number, b: number) => {
    const ni = i + a
    const nj = j + b
    if (ni < 0 || nj < 0 || ni >= res || nj >= res) return
    const k = near[nj * res + ni]
    if (k >= 0) offer(i, j, k)
  }
  for (let pass = 0; pass < 2; pass++) {
    for (let j = 0; j < res; j++) {
      for (let i = 0; i < res; i++) {
        pull(i, j, -1, 0)
        pull(i, j, -1, -1)
        pull(i, j, 0, -1)
        pull(i, j, 1, -1)
      }
      for (let i = res - 1; i >= 0; i--) pull(i, j, 1, 0)
    }
    for (let j = res - 1; j >= 0; j--) {
      for (let i = res - 1; i >= 0; i--) {
        pull(i, j, 1, 0)
        pull(i, j, 1, 1)
        pull(i, j, 0, 1)
        pull(i, j, -1, 1)
      }
      for (let i = 0; i < res; i++) pull(i, j, -1, 0)
    }
  }

  for (let c = 0; c < res * res; c++) {
    d[c] = near[c] >= 0 ? best[c] : NO_LINE
    w[c] = near[c] >= 0 ? segs[near[c] * SEG + 4] : 0
  }
}

/** The main sets' ψ summed by weight, in figure units (body radius × size). */
function mainPsi(fig: Figure): (x: number, y: number) => number {
  const main = fig.lines.filter((l) => !l.faint && l.weight > 0)
  return (x, y) => {
    let p = 0
    for (const l of main) p += l.weight * l.psi(x / fig.size, y / fig.size)
    return p
  }
}

/** ψ's zero set inside the body, as weighted segments: weight = |∇ψ| there,
    normalised so the strongest lines sit at 1. */
function zeroSegments(psi: (x: number, y: number) => number, bodyR: number, span: number, cells: number): Segments {
  const raw = trace(psi, span, cells)
  const e = (2 * span) / cells / 4
  const out: Segments = []
  const grads: number[] = []
  for (let s = 0; s < raw.length; s += 4) {
    const mx = (raw[s] + raw[s + 2]) / 2
    const my = (raw[s + 1] + raw[s + 3]) / 2
    if (Math.hypot(mx, my) > bodyR) continue
    const gx = (psi(mx + e, my) - psi(mx - e, my)) / (2 * e)
    const gy = (psi(mx, my + e) - psi(mx, my - e)) / (2 * e)
    const g = Math.hypot(gx, gy)
    grads.push(g)
    out.push(raw[s], raw[s + 1], raw[s + 2], raw[s + 3], g)
  }
  if (grads.length) {
    const ref = grads.slice().sort((a, b) => a - b)[Math.floor(grads.length * 0.8)] || 1
    for (let k = 4; k < out.length; k += SEG) out[k] = Math.min(1, out[k] / ref)
  }
  return out
}

/** A shape as the channels above. */
export function padField(shape: ShapeParams, opts: FieldOptions = {}): PadField {
  const res = opts.res ?? 256
  const span = opts.span ?? 1.6
  const fig = buildShape(shape)
  const { line, faint } = figureSegments(fig, opts.traceCells ?? 260)
  const plane = res * res
  const data = new Float32Array(plane * FIELD_CHANNELS.length)
  const ch = (i: number) => data.subarray(i * plane, (i + 1) * plane)
  distanceField(line, res, span, ch(0), ch(1))
  distanceField(faint, res, span, ch(2), ch(3))

  // ψ itself, normalised inside the body.
  const psi = mainPsi(fig)
  const bodyR = fig.size
  const h = (2 * span) / res
  const out = ch(4)
  let peak = 0
  for (let j = 0; j < res; j++) {
    const y = -span + (j + 0.5) * h
    for (let i = 0; i < res; i++) {
      const x = -span + (i + 0.5) * h
      const v = psi(x, y)
      out[j * res + i] = v
      if (Math.hypot(x, y) <= bodyR) peak = Math.max(peak, Math.abs(v))
    }
  }
  if (peak > 0) for (let c = 0; c < plane; c++) out[c] /= peak
  distanceField(zeroSegments(psi, bodyR, span, opts.traceCells ?? 260), res, span, ch(5), ch(6))
  return { res, span, data, line, faint }
}

/** Round to 4 decimals, so the JSON stays small. */
const r4 = (v: number) => Math.round(v * 1e4) / 1e4

/** What `/__pad/field` takes: the header as JSON, the channels as base64. */
export function fieldPayload(name: string, shape: ShapeParams, field: PadField) {
  const bytes = new Uint8Array(field.data.buffer, field.data.byteOffset, field.data.byteLength)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return {
    name,
    meta: {
      version: 1,
      name,
      res: field.res,
      span: field.span,
      units: 'figure units: body radius x size; y down',
      layout: 'float32 little-endian, channel-major, row 0 at y = -span',
      channels: FIELD_CHANNELS,
      noLine: NO_LINE,
      segments: { line: field.line.map(r4), faint: field.faint.map(r4), stride: SEG },
      shape,
    },
    bin: btoa(bin),
  }
}
