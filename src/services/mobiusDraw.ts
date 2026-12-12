/**
 * The "opening…" animation: a soft pastel tube in the shape of ∞ — the
 * endless loop of a Möbius band — and a white ring threaded on it, travelling
 * along it and leaving a mint tint that fades behind it.
 *
 * How it got here, so nobody walks the same road again. A textbook Möbius
 * strip (a circle with the half twist spread round it) read as two loops when
 * drawn as lines and as a tilted dish when solid. An ∞-shaped ribbon with the
 * half twist at the crossing read as a Möbius strip, and a flattened tube made
 * it feel solid — but the reader found the twist at the centre unnecessary
 * (the tube's endless ∞ already says it), the squarish loops of a lemniscate of
 * Gerono and the flattened tube's sharp sides too angular (it looked like a
 * company logo), and the white lines along those sides too much. So: no twist,
 * a round cross-section, the rounder lemniscate of Bernoulli, no edge lines.
 * The two passes at the crossing are held apart in depth, so the tube goes
 * over and under itself.
 *
 * Drawn on a 2D canvas with its own perspective projection — a 3D library
 * would be hundreds of KB on the startup path for a spinner. The tube's far
 * side is culled, and the rest and the ring's segments are painted back to
 * front together, so the ring passes behind the tube as it really would. Each
 * quad is one opaque fill with its highlight mixed in: added as separate
 * "lighter" fills, the antialiased borders of neighbouring quads took the
 * light twice and the tube showed a grid. Drawn at 30 fps. Nothing is drawn
 * behind or round it: a dark lens on the light theme (1.29.5) read as a grey
 * disc, and the glow, wisps and sparks that followed as a murky haze.
 * Readers who ask for less motion get one still frame.
 *
 * This module is only the drawing; components/MobiusLoader.tsx runs it in a
 * worker (services/mobiusWorker.ts) on an OffscreenCanvas wherever it can —
 * see there for why.
 */

const SEGMENTS = 120         // along the tube, evenly by length
const AROUND = 24              // quads round it (a plump tube shows its facets below this)
const R = 0.23                // the tube's radius: plump, as the reader asked
const SCALE_X = 1.0            // half the width of the ∞
const SCALE_Y = 1.6            // loops' height, against Bernoulli's own: round, chubby loops
const DEPTH = 0.34             // how far apart the two passes at the crossing are (> R, or they meet)
const BREATHE_S = 2.4          // the tube swells and settles a little, like breathing
const RING_POINTS = 44
const LAP_S = 3.6              // one trip of the ring round the tube
const SWAY_S = 8               // one sway, there and back
const TRAIL = 1.3              // radians (of 2π) of tube tinted behind the ring

/** A page canvas's context or a worker's OffscreenCanvas one: drawing is the same. */
export type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

type V3 = [number, number, number]
interface Projected { x: number; y: number; z: number; k: number }

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const unit = (a: V3): V3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l] }
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/** HSL (h in degrees, s and l 0–1) to RGB 0–255. */
function hslRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n: number) => 255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))
  return [f(0), f(8), f(4)]
}

// ── The tube, in its own space (x right, y up, z towards the viewer) ──────

/** Centre line: a lemniscate of Bernoulli, the crossing at t = π/2 and 3π/2. */
const centre = (t: number): V3 => {
  const q = 1 + Math.sin(t) ** 2
  return [SCALE_X * Math.cos(t) / q, SCALE_X * SCALE_Y * Math.sin(t) * Math.cos(t) / q, DEPTH * Math.sin(t)]
}

interface Station { c: V3; n: V3; b: V3 }

/**
 * The centre line sampled evenly by length, with two directions across it at
 * each point to build the tube's rings from. Computed once — the tube itself
 * does not change, only how it is seen.
 */
const STATIONS: Station[] = (() => {
  const FINE = 2000
  const ts: number[] = [], len: number[] = [0]
  for (let i = 0; i <= FINE; i++) ts.push((i / FINE) * Math.PI * 2)
  for (let i = 1; i <= FINE; i++) len.push(len[i - 1] + Math.hypot(...sub(centre(ts[i]), centre(ts[i - 1]))))
  const total = len[FINE]
  const out: Station[] = []
  let k = 0
  for (let i = 0; i <= SEGMENTS; i++) {
    const want = (i / SEGMENTS) * total
    while (k < FINE - 1 && len[k + 1] < want) k++
    const f = (want - len[k]) / (len[k + 1] - len[k] || 1)
    const t = ts[k] + f * (ts[k + 1] - ts[k])
    const tan = unit(sub(centre(t + 1e-4), centre(t - 1e-4)))
    const n = unit(cross([0, 0, 1], tan))
    out.push({ c: centre(t), n, b: cross(tan, n) })
  }
  return out
})()

/** A point on the tube at angle `theta` round station `st`, `r` from its centre. */
const around = (st: Station, theta: number, r: number): V3 => {
  const u = r * Math.cos(theta), v = r * Math.sin(theta)
  return [st.c[0] + u * st.n[0] + v * st.b[0], st.c[1] + u * st.n[1] + v * st.b[1], st.c[2] + u * st.n[2] + v * st.b[2]]
}

// ── Seeing it ─────────────────────────────────────────────────────────────

/** Distance of the eye from the centre, in the tube's units. */
const VIEW_D = 3.6

function makeView(size: number, t: number) {
  // A gentle sway about the vertical and a look from a little above: enough
  // to show it is solid, never so far that a loop turns edge-on.
  const yaw = 0.36 * Math.sin((t / SWAY_S) * Math.PI * 2)
  const pitch = 0.34 + 0.06 * Math.sin((t / SWAY_S) * Math.PI * 4)
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch)
  const f = size * 0.38 * VIEW_D / (SCALE_X + R)
  const turn = ([x, y, z]: V3): V3 => {
    const x1 = x * cy + z * sy, z1 = -x * sy + z * cy
    return [x1, y * cp - z1 * sp, y * sp + z1 * cp]
  }
  const project = ([x, y, z]: V3): Projected => {
    const s = f / (VIEW_D - z)
    // k: line-width scale, 1 at middle depth and 128 px, larger when nearer.
    return { x: size / 2 + x * s, y: size / 2 - y * s, z, k: (s / (f / VIEW_D)) * (size / 128) }
  }
  return { turn, project }
}

const LIGHT = unit([-0.4, 0.6, 0.8])                    // from the upper left, in front

/** How far `s` lies behind `ring`, the way the ring travels, as a fraction in [0, 1). */
const behind = (ring: number, s: number) => {
  const d = (ring - s) % 1
  return d < 0 ? d + 1 : d
}

/** One thing to paint, in depth order. */
interface Piece { z: number; paint: () => void }

// ── The look ──────────────────────────────────────────────────────────────
// Opaque pastel pixels only (1.29.15). The first look — a navy tube whose
// shaded side fell to near-black, an additive aura, wisps, a flare and
// sparks, the canvas at half opacity — read as dull and murky, a purple-grey
// haze on the pale page. Nothing is added with 'lighter' any more and nothing
// is drawn round the tube, so it is the same clean shape on both themes.

const HUE_A = 228              // periwinkle, round one loop
const HUE_SPAN = 34            // … to lavender (262) round the other
const L_SHADE = 0.60           // lightness of the side turned from the light: the ambient floor
const L_LIT = 0.17             // added on the side facing it
const S_SHADE = 0.60
const S_LIT = 0.18
const RIM_DEEPEN = 0.05        // lightness taken off at the silhouette (definition on a pale page)
const SPEC_MAX = 0.7           // how far the highlight goes toward white
const TRAIL_RGB: readonly [number, number, number] = [158, 232, 236]   // mint: what the tube is tinted behind the ring
const TRAIL_MIX = 0.7
const RING_EDGE = 'rgb(122,134,232)' // periwinkle edging: carries the ring on the pale page
const RING_CORE = 'rgb(255,255,255)'

function drawLoader(ctx: Ctx2D, size: number, t: number): void {
  ctx.globalCompositeOperation = 'source-over'
  ctx.clearRect(0, 0, size, size)
  const { turn, project } = makeView(size, t)
  const ring = (t / LAP_S) % 1                          // fraction of the way round

  // The tube's grid — rings of points round the centre line — turned once.
  const r = R * (1 + 0.04 * Math.sin((t / BREATHE_S) * Math.PI * 2))
  const grid = STATIONS.map(st => {
    const row: V3[] = []
    for (let j = 0; j <= AROUND; j++) row.push(turn(around(st, (j / AROUND) * Math.PI * 2, r)))
    return row
  })
  const flat = grid.map(row => row.map(project))
  const pieces: Piece[] = []
  const eye: V3 = [0, 0, VIEW_D]

  for (let i = 0; i < SEGMENTS; i++) {
    const s = (i + 0.5) / SEGMENTS
    // 1 at the ring, fading along the tube behind it; a short lead ahead of it.
    const lit = Math.min(1, Math.exp(-behind(ring, s) * Math.PI * 2 / (TRAIL / 3)) + 0.3 * Math.exp(-behind(s, ring) * Math.PI * 2 / 0.1))
    const hue = HUE_A + HUE_SPAN * (0.5 - 0.5 * Math.cos(s * Math.PI * 2))
    const tm = lit * TRAIL_MIX
    for (let j = 0; j < AROUND; j++) {
      const p00 = grid[i][j], p10 = grid[i + 1][j], p01 = grid[i][j + 1], p11 = grid[i + 1][j + 1]
      const mid: V3 = [(p00[0] + p11[0]) / 2, (p00[1] + p11[1]) / 2, (p00[2] + p11[2]) / 2]
      const n = unit(cross(sub(p01, p00), sub(p10, p00)))
      const toEye = unit(sub(eye, mid))
      const facing = dot(n, toEye)
      if (facing <= 0) continue                          // the far side of the tube
      // Half-Lambert: light wraps round the tube, so no side falls to dark.
      const wrap = (0.5 + 0.5 * dot(n, LIGHT)) ** 1.3
      // A broad, soft highlight.
      const spec = Math.max(0, dot(n, unit([LIGHT[0] + toEye[0], LIGHT[1] + toEye[1], LIGHT[2] + toEye[2]]))) ** 9
      const rim = (1 - facing) ** 3
      const body = hslRgb(hue, S_SHADE + S_LIT * wrap, L_SHADE + L_LIT * wrap - RIM_DEEPEN * rim)
      const sp = Math.min(SPEC_MAX, spec * 0.8)
      // Mint where the ring has just been (keeping the shading), then the highlight toward white.
      const shade = 0.86 + 0.14 * wrap - 0.06 * rim
      const cr = body[0] + (TRAIL_RGB[0] * shade - body[0]) * tm
      const cg = body[1] + (TRAIL_RGB[1] * shade - body[1]) * tm
      const cb = body[2] + (TRAIL_RGB[2] * shade - body[2]) * tm
      const fill = `rgb(${Math.round(cr + (255 - cr) * sp)},${Math.round(cg + (255 - cg) * sp)},${Math.round(cb + (255 - cb) * sp)})`
      const a = flat[i][j], b = flat[i + 1][j], c = flat[i + 1][j + 1], d = flat[i][j + 1]
      pieces.push({
        z: mid[2],
        paint: () => {
          ctx.fillStyle = fill
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(c.x, c.y); ctx.lineTo(d.x, d.y); ctx.closePath()
          ctx.fill()
          ctx.strokeStyle = fill                           // close the hairlines between quads
          ctx.lineWidth = 0.6
          ctx.stroke()
        },
      })
    }
  }

  // The ring, threaded on the tube: a circle round the centre line, in the
  // plane across it, wider than the tube, painted with the tube in depth
  // order so it goes behind it and comes out in front. Opaque strokes only:
  // an edging with butt ends (it must not cover a neighbour's core), then the
  // white core with round ends.
  const at = ring * SEGMENTS
  const i0 = Math.floor(at) % SEGMENTS, i1 = i0 + 1, f = at - Math.floor(at)
  const lerp = (p: V3, q: V3): V3 => [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f, p[2] + (q[2] - p[2]) * f]
  const st: Station = { c: lerp(STATIONS[i0].c, STATIONS[i1].c), n: unit(lerp(STATIONS[i0].n, STATIONS[i1].n)), b: unit(lerp(STATIONS[i0].b, STATIONS[i1].b)) }
  const ringPts: V3[] = []
  for (let i = 0; i <= RING_POINTS; i++) ringPts.push(turn(around(st, (i / RING_POINTS) * Math.PI * 2, r * 1.4)))
  const ringFlat = ringPts.map(project)
  for (let i = 0; i < RING_POINTS; i++) {
    const a = ringFlat[i], b = ringFlat[i + 1]
    pieces.push({
      z: (ringPts[i][2] + ringPts[i + 1][2]) / 2 + 0.01,
      paint: () => {
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y)
        ctx.lineCap = 'butt'
        ctx.strokeStyle = RING_EDGE
        ctx.lineWidth = a.k * 3.4
        ctx.stroke()
        ctx.lineCap = 'round'
        ctx.strokeStyle = RING_CORE
        ctx.lineWidth = a.k * 1.8
        ctx.stroke()
      },
    })
  }

  ctx.lineJoin = 'round'
  pieces.sort((p, q) => p.z - q.z)
  for (const p of pieces) p.paint()
  ctx.lineCap = 'butt'
}

/** What starts the animation, wherever it runs (the page or a worker). */
export interface LoaderStart {
  size: number
  dpr: number
  /** prefers-reduced-motion: one still frame. */
  still: boolean
  /** Seconds the animation has already been running — a loader that replaces
   *  another (the app's "opening…", then a view's "loading…") carries on from
   *  where it was instead of starting over. */
  elapsed: number
}

/**
 * Run the animation on `ctx` (a canvas of `start.size` x `start.dpr` pixels).
 * Returns a handle to stop it.
 */
export function runLoader(
  ctx: Ctx2D,
  start: LoaderStart,
  raf: (cb: (now: number) => void) => number,
  cancel: (id: number) => void,
  now: () => number,
): { stop(): void; frames(): number } {
  const { size, dpr } = start
  let drawnFrames = 0
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  if (start.still) {
    drawLoader(ctx, size, 0.6)
    return { stop: () => {}, frames: () => 1 }
  }
  const origin = now() - start.elapsed * 1000
  let last = -Infinity
  let frame = 0
  const tick = (at: number) => {
    frame = raf(tick)
    // 30 frames a second: the motion is slow, and on the page this shares the
    // main thread with the document being opened.
    if (at - last < 1000 / 30 - 2) return
    const t = (at - origin) / 1000
    last = at
    drawLoader(ctx, size, t)
    drawnFrames++
  }
  // The first frame at once, so something is on screen before any wait.
  drawLoader(ctx, size, (now() - origin) / 1000)
  frame = raf(tick)
  // frames(): how many have been drawn — how a test tells the animation kept
  // going while the page was busy.
  return { stop: () => cancel(frame), frames: () => drawnFrames }
}
