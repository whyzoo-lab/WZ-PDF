// The arithmetic of editing a picture: quarter turns, mirroring, cropping and
// resizing. No canvas here (services/imageEditRuntime.ts draws), so all of it
// is tested as numbers.
//
// An edit is described against what is on screen: the crop is in pixels of the
// turned and mirrored picture, and a further turn turns what is seen.

import type { Annotation, MarkupRect } from '../types/annotation'
import type { ImageFormat } from './imageInfo'

export interface Size { width: number; height: number }
export interface Rect extends Size { x: number; y: number }
export type Turn = 0 | 90 | 180 | 270

export interface PictureEdit {
  /** Clockwise. */
  turn: Turn
  /** Mirrored left-right / top-bottom, after the turn. */
  flipH: boolean
  flipV: boolean
  /** The part kept, in pixels of the turned picture. */
  crop: Rect
}

export const turnedSize = (natural: Size, turn: Turn): Size =>
  turn % 180 === 0 ? { width: natural.width, height: natural.height } : { width: natural.height, height: natural.width }

export const startEdit = (natural: Size): PictureEdit =>
  ({ turn: 0, flipH: false, flipV: false, crop: { x: 0, y: 0, width: natural.width, height: natural.height } })

export const outputSize = (e: PictureEdit): Size => ({ width: e.crop.width, height: e.crop.height })

export function isUnchanged(e: PictureEdit, natural: Size): boolean {
  return e.turn === 0 && !e.flipH && !e.flipV && e.crop.width === natural.width && e.crop.height === natural.height
}

export const cropTo = (e: PictureEdit, crop: Rect): PictureEdit => ({ ...e, crop })

export function turnBy(e: PictureEdit, natural: Size, by: 90 | -90): PictureEdit {
  const { width: w, height: h } = turnedSize(natural, e.turn)
  const c = e.crop
  return {
    turn: ((e.turn + by + 360) % 360) as Turn,
    // A mirror across one axis becomes a mirror across the other once turned.
    flipH: e.flipV,
    flipV: e.flipH,
    crop: by === 90
      ? { x: h - (c.y + c.height), y: c.x, width: c.height, height: c.width }
      : { x: c.y, y: w - (c.x + c.width), width: c.height, height: c.width },
  }
}

export function flip(e: PictureEdit, natural: Size, axis: 'h' | 'v'): PictureEdit {
  const { width: w, height: h } = turnedSize(natural, e.turn)
  return axis === 'h'
    ? { ...e, flipH: !e.flipH, crop: { ...e.crop, x: w - (e.crop.x + e.crop.width) } }
    : { ...e, flipV: !e.flipV, crop: { ...e.crop, y: h - (e.crop.y + e.crop.height) } }
}

/** Where a pixel of the original lands in the edited picture. */
export function mapPoint(e: PictureEdit, natural: Size, p: { x: number; y: number }): { x: number; y: number } {
  const { width: W, height: H } = natural
  let [x, y] = e.turn === 90 ? [H - p.y, p.x] : e.turn === 180 ? [W - p.x, H - p.y] : e.turn === 270 ? [p.y, W - p.x] : [p.x, p.y]
  const t = turnedSize(natural, e.turn)
  if (e.flipH) x = t.width - x
  if (e.flipV) y = t.height - y
  return { x: x - e.crop.x, y: y - e.crop.y }
}

/** The same mapping as a canvas transform (a, b, c, d, e, f). */
export function editMatrix(e: PictureEdit, natural: Size): [number, number, number, number, number, number] {
  const o = mapPoint(e, natural, { x: 0, y: 0 })
  const i = mapPoint(e, natural, { x: 1, y: 0 })
  const j = mapPoint(e, natural, { x: 0, y: 1 })
  return [i.x - o.x, i.y - o.y, j.x - o.x, j.y - o.y, o.x, o.y]
}

// ── Resizing ──────────────────────────────────────────────────────────────

export type SizeUnit = 'px' | 'percent'

/** The size after one side is typed; linked, the other side follows. */
export function resizeSide(
  natural: Size, current: Size, side: 'width' | 'height', value: number, unit: SizeUnit, linked: boolean,
): Size {
  const px = unit === 'px' ? value : natural[side] * value / 100
  const n = (v: number) => Math.max(1, Math.round(v))
  if (!linked) return { ...current, [side]: n(px) }
  const k = px / natural[side]
  return side === 'width'
    ? { width: n(px), height: n(natural.height * k) }
    : { width: n(natural.width * k), height: n(px) }
}

/** Under Chromium's own limits (16,384 x 16,384 in area, 32,767 a side) and what memory a machine has. */
const MAX_SIDE = 32767
const MAX_AREA = 200_000_000

/** Which picture is too large to work on, if either is: never shrunk silently. */
export function limitProblem(natural: Size, out: Size): 'source' | 'output' | null {
  const over = (s: Size) => s.width > MAX_SIDE || s.height > MAX_SIDE || s.width * s.height > MAX_AREA
  return over(natural) ? 'source' : over(out) ? 'output' : null
}

export const qualityLevel = (q: number): 'low' | 'medium' | 'high' | 'best' =>
  q >= 95 ? 'best' : q >= 75 ? 'high' : q >= 40 ? 'medium' : 'low'

// ── Cropping ──────────────────────────────────────────────────────────────

export type CropHandle = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** The crop after dragging `handle` by (dx, dy), kept inside `bounds` and to `ratio`. */
export function dragCrop(c: Rect, handle: CropHandle, dx: number, dy: number, bounds: Size, ratio: number | null): Rect {
  if (handle === 'move') {
    return { ...c, x: Math.round(clamp(c.x + dx, 0, bounds.width - c.width)), y: Math.round(clamp(c.y + dy, 0, bounds.height - c.height)) }
  }
  const west = handle.includes('w'), east = handle.includes('e')
  const north = handle.includes('n'), south = handle.includes('s')
  const right = c.x + c.width, bottom = c.y + c.height
  if (!ratio) {
    const l = Math.round(west ? clamp(c.x + dx, 0, right - 1) : c.x)
    const r = Math.round(east ? clamp(right + dx, c.x + 1, bounds.width) : right)
    const t = Math.round(north ? clamp(c.y + dy, 0, bottom - 1) : c.y)
    const b = Math.round(south ? clamp(bottom + dy, c.y + 1, bounds.height) : bottom)
    return { x: l, y: t, width: r - l, height: b - t }
  }
  // Keep the opposite corner (or edge) where it is and let one side lead.
  const w = c.width + (east ? dx : west ? -dx : 0)
  const h = c.height + (south ? dy : north ? -dy : 0)
  const lead = !(east || west) ? h * ratio : !(north || south) ? w : Math.max(w, h * ratio)
  const maxW = west ? right : bounds.width - c.x
  const maxH = north ? bottom : bounds.height - c.y
  const width = clamp(lead, Math.max(1, ratio), Math.min(maxW, maxH * ratio))
  const rw = Math.max(1, Math.round(width)), rh = Math.max(1, Math.round(width / ratio))
  return { x: west ? right - rw : c.x, y: north ? bottom - rh : c.y, width: rw, height: rh }
}

/** The crop with one side typed: kept inside the picture, moved back if it would stick out. */
export function cropSide(c: Rect, side: 'width' | 'height', value: number, bounds: Size, ratio: number | null): Rect {
  let width = side === 'width' ? value : ratio ? value * ratio : c.width
  let height = side === 'height' ? value : ratio ? value / ratio : c.height
  if (ratio) {
    const k = Math.min(1, bounds.width / width, bounds.height / height)
    width *= k
    height *= k
  }
  width = clamp(Math.round(width), 1, bounds.width)
  height = clamp(Math.round(height), 1, bounds.height)
  return { x: Math.min(c.x, bounds.width - width), y: Math.min(c.y, bounds.height - height), width, height }
}

/** The largest centred area of a ratio (width / height). */
export function largestCrop(bounds: Size, ratio: number): Rect {
  const width = Math.min(bounds.width, Math.max(1, Math.round(bounds.height * ratio)))
  const height = Math.min(bounds.height, Math.max(1, Math.round(width / ratio)))
  return { x: Math.floor((bounds.width - width) / 2), y: Math.floor((bounds.height - height) / 2), width, height }
}

// ── The file written ──────────────────────────────────────────────────────

/** What a browser can write. */
export type OutputFormat = 'jpeg' | 'png' | 'webp'
export const OUTPUT_EXT: Record<OutputFormat, string> = { jpeg: 'jpg', png: 'png', webp: 'webp' }

/** The format an edited picture is kept in: its own where it can be written. */
export function outputFormat(format: ImageFormat, alpha: boolean): OutputFormat {
  if (format === 'jpeg' || format === 'png' || format === 'webp') return format
  return format === 'heic' && !alpha ? 'jpeg' : 'png'
}

const EXT_OF: Record<OutputFormat, RegExp> = { jpeg: /^jpe?g$/i, png: /^png$/i, webp: /^webp$/i }

function split(name: string, format: OutputFormat): { base: string; ext: string } {
  const m = /^(.+)\.([A-Za-z0-9]{1,5})$/.exec(name)
  return { base: m ? m[1] : name, ext: m && EXT_OF[format].test(m[2]) ? m[2] : OUTPUT_EXT[format] }
}

/** `photo_edited.jpg`: saving it in the same folder does not replace the original. */
export function editedFileName(name: string, format: OutputFormat, tiffPage?: number): string {
  const { base, ext } = split(name, format)
  const page = tiffPage === undefined ? base : `${base}_p${tiffPage + 1}`
  return `${page.endsWith('_edited') ? page : `${page}_edited`}.${ext}`
}

export function resizedFileName(name: string, size: Size, format: OutputFormat): string {
  const { base, ext } = split(name, format)
  return `${base}_${size.width}x${size.height}.${ext}`
}

// ── Marks on the page ─────────────────────────────────────────────────────

/**
 * Longest side of a picture's page, in points. A page is otherwise its pixel
 * size, which made a 9000-px photo eleven times the size of the screenshot
 * beside it in the same folder, and a 9000-pt page in the saved PDF. Pictures
 * smaller than this keep their size (an icon is not blown up); the saved PDF
 * still carries every pixel — the page is smaller, its resolution higher.
 */
export const PAGE_MAX = 1600

export function pageSize(width: number, height: number): Size {
  const k = Math.min(1, PAGE_MAX / Math.max(width, height))
  return { width: width * k, height: height * k }
}

/**
 * Annotations after page `page`'s picture is edited: each stays on the spot it
 * marked, one whose middle was cut off goes with it. Stamps and text stay
 * upright when the picture turns.
 */
export function remapForEdit(annotations: Annotation[], page: number, e: PictureEdit, natural: Size): Annotation[] {
  const out = outputSize(e)
  const kIn = natural.width / pageSize(natural.width, natural.height).width   // points → pixels
  const newPage = pageSize(out.width, out.height)
  const kOut = newPage.width / out.width
  const scale = kIn * kOut
  const map = (x: number, y: number) => {
    const p = mapPoint(e, natural, { x: x * kIn, y: y * kIn })
    return { x: p.x * kOut, y: p.y * kOut }
  }
  const mapRect = (r: MarkupRect): MarkupRect => {
    const a = map(r.x, r.y), b = map(r.x + r.width, r.y + r.height)
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) }
  }
  const inside = (p: { x: number; y: number }) => p.x >= 0 && p.y >= 0 && p.x <= newPage.width && p.y <= newPage.height

  const result: Annotation[] = []
  for (const a of annotations) {
    if (a.page !== page || a.type === 'formValue' || a.type === 'watermark') { result.push(a); continue }
    if (a.type === 'pen') {
      const points: number[] = []
      for (let i = 0; i + 1 < a.points.length; i += 2) { const p = map(a.points[i], a.points[i + 1]); points.push(p.x, p.y) }
      result.push({ ...a, points, strokeWidth: a.strokeWidth * scale })
      continue
    }
    if ('rects' in a) {
      const rects = a.rects.map(mapRect).filter(r => inside({ x: r.x + r.width / 2, y: r.y + r.height / 2 }))
      if (rects.length === 0) continue
      const x = Math.min(...rects.map(r => r.x)), y = Math.min(...rects.map(r => r.y))
      const width = Math.max(...rects.map(r => r.x + r.width)) - x, height = Math.max(...rects.map(r => r.y + r.height)) - y
      result.push({ ...a, rects, x, y, width, height })
      continue
    }
    if (a.type === 'rectangle') { result.push({ ...a, ...mapRect(a) }); continue }
    // Boxes that hold an image or text: their middle moves, they stay upright.
    // x/y is the corner they pivot on, so the middle depends on the angle.
    const rad = a.rotation * Math.PI / 180, cos = Math.cos(rad), sin = Math.sin(rad)
    const c = map(a.x + (a.width * cos - a.height * sin) / 2, a.y + (a.width * sin + a.height * cos) / 2)
    if (!inside(c)) continue
    const s = a.type === 'note' ? 1 : scale
    const width = a.width * s, height = a.height * s
    const box = { x: c.x - (width * cos - height * sin) / 2, y: c.y - (width * sin + height * cos) / 2, width, height }
    result.push('fontSize' in a ? { ...a, ...box, fontSize: a.fontSize * s } : { ...a, ...box })
  }
  return result
}
