// @vitest-environment node
//
// A turned stamp, text edit or watermark must land in the saved PDF and on
// paper where it is on screen. Konva turns clockwise about x/y, the top left
// corner; pdf-lib turns counter-clockwise about the bottom left. The saved
// file is read back with pdf.js and its corners compared in what it shows.

import { describe, it, expect, vi } from 'vitest'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { PDFDocument, degrees } from '@cantoo/pdf-lib'
import { exportPdf } from './pdfExporter'
import { drawAnnotations } from './annotationCanvas'
import type { Annotation } from '../types/annotation'

const require = createRequire(import.meta.url)
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
type M = number[]
const mul = (a: M, b: M): M => [
  a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
]
const apply = (m: M, x: number, y: number) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]

/** Where Konva shows the box's corners: top left, top right, bottom left. */
function onScreen(a: { x: number; y: number; width: number; height: number; rotation: number }): number[][] {
  const r = a.rotation * Math.PI / 180
  const at = (u: number, v: number) => [a.x + u * Math.cos(r) - v * Math.sin(r), a.y + u * Math.sin(r) + v * Math.cos(r)]
  return [at(0, 0), at(a.width, 0), at(0, a.height)]
}

async function save(annotation: object, pageTurn: number) {
  const src = await PDFDocument.create()
  const page = src.addPage([500, 700])
  page.setCropBox(20, 30, 400, 600)
  page.setRotation(degrees(pageTurn))
  const bytes = await src.save()
  const blob = await exportPdf(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, [annotation as Annotation])
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise
  const p = await doc.getPage(1)
  return { page: p, viewport: p.getViewport({ scale: 1 }) }
}

const near = (got: number[][], want: number[][]) =>
  got.forEach((p, i) => p.forEach((v, k) => expect(v, `corner ${i}`).toBeCloseTo(want[i][k], 1)))

const box = { id: 'a', page: 1, x: 150, y: 120, width: 90, height: 40 }

describe('saved PDF', () => {
  for (const pageTurn of [0, 90, 180, 270]) for (const rotation of [0, 30, 90]) {
    it(`stamp turned ${rotation}° on a page with /Rotate ${pageTurn}`, async () => {
      const stamp = { ...box, type: 'stamp', src: PNG, rotation }
      const { page, viewport } = await save(stamp, pageTurn)
      const ops = await page.getOperatorList()
      let m: M = [1, 0, 0, 1, 0, 0]
      const stack: M[] = []
      let found: M | null = null
      ops.fnArray.forEach((fn: number, i: number) => {
        if (fn === pdfjs.OPS.save) stack.push(m)
        else if (fn === pdfjs.OPS.restore) m = stack.pop()!
        else if (fn === pdfjs.OPS.transform) m = mul(m, Array.from(ops.argsArray[i] as ArrayLike<number>))
        else if (fn === pdfjs.OPS.paintImageXObject || fn === pdfjs.OPS.paintInlineImageXObject) found = m
      })
      expect(found).not.toBeNull()
      const corner = (u: number, v: number) => { const [x, y] = apply(found!, u, v); return viewport.convertToViewportPoint(x, y) }
      // An image fills the unit square, its top at y = 1.
      near([corner(0, 1), corner(1, 1), corner(0, 0)], onScreen(stamp))
    })

    it(`text edit turned ${rotation}° on a page with /Rotate ${pageTurn}`, async () => {
      const edit = { ...box, type: 'textEdit', text: 'Hello', fontSize: 12, color: '#000000', background: '#ffffff', rotation }
      const { page, viewport } = await save(edit, pageTurn)
      const item = (await page.getTextContent()).items[0] as { transform: number[] }
      const t = pdfjs.Util.transform(viewport.transform, item.transform)
      expect(((Math.atan2(t[1], t[0]) * 180 / Math.PI) + 360) % 360).toBeCloseTo(rotation, 1)
      const [tl, , bl] = onScreen(edit)
      const r = rotation * Math.PI / 180
      // Two points in from the left edge, a fifth of the height above the bottom.
      near([[t[4], t[5]]], [[bl[0] + (tl[0] - bl[0]) * 0.2 + 2 * Math.cos(r), bl[1] + (tl[1] - bl[1]) * 0.2 + 2 * Math.sin(r)]])
    })
  }

  for (const pageTurn of [0, 90]) {
    it(`watermark rises to the right as on screen, centred, on /Rotate ${pageTurn}`, async () => {
      const mark = { ...box, type: 'watermark', text: 'DRAFT', fontSize: 40, opacity: 0.3, color: '#ff0000', allPages: true, rotation: -45 }
      const { page, viewport } = await save(mark, pageTurn)
      const item = (await page.getTextContent()).items[0] as { transform: number[]; width: number }
      const t = pdfjs.Util.transform(viewport.transform, item.transform)
      const angle = Math.atan2(t[1], t[0])
      expect(angle * 180 / Math.PI).toBeCloseTo(-45, 1)
      // Middle of the text: half its width along, about a third of an em up.
      const mid = [t[4] + item.width / 2 * Math.cos(angle) + 14 * Math.sin(angle), t[5] + item.width / 2 * Math.sin(angle) - 14 * Math.cos(angle)]
      expect(mid[0]).toBeCloseTo(viewport.width / 2, 0)
      expect(mid[1]).toBeCloseTo(viewport.height / 2, 0)
    })
  }
})

describe('print, and PDFs of HWP and pictures', () => {
  /** A context that keeps only the transform, and what was drawn under it. */
  function tracking() {
    let m: M = [1, 0, 0, 1, 0, 0]
    const stack: M[] = []
    const drawn: { what: string; corners: number[][] }[] = []
    const rect = (what: string) => (...args: unknown[]) => {
      const [x, y, w, h] = args.filter((v): v is number => typeof v === 'number')
      drawn.push({ what, corners: [apply(m, x, y), apply(m, x + w, y), apply(m, x, y + h)] })
    }
    const own: Record<string, unknown> = {
      canvas: { width: 800, height: 1200 },
      save: () => { stack.push(m) }, restore: () => { m = stack.pop()! },
      translate: (x: number, y: number) => { m = mul(m, [1, 0, 0, 1, x, y]) },
      rotate: (r: number) => { m = mul(m, [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]) },
      drawImage: rect('image'), fillRect: rect('rect'), fillText: () => {},
    }
    return { ctx: own as unknown as CanvasRenderingContext2D, drawn }
  }

  for (const rotation of [0, 30, 90]) {
    it(`draws a stamp and a text edit turned ${rotation}° where the screen has them`, async () => {
      vi.stubGlobal('Image', class { onload: (() => void) | null = null; set src(_v: string) { queueMicrotask(() => this.onload?.()) } })
      try {
        const { ctx, drawn } = tracking()
        const stamp = { ...box, type: 'stamp', src: PNG, rotation }
        const edit = { ...box, id: 'b', type: 'textEdit', text: 'Hello', fontSize: 12, color: '#000', background: '#fff', rotation }
        await drawAnnotations(ctx, [stamp, edit] as unknown as Annotation[], 1, 2)
        const want = onScreen(stamp).map(p => p.map(v => v * 2))
        expect(drawn.map(d => d.what)).toEqual(['image', 'rect'])
        for (const d of drawn) near(d.corners, want)
      } finally { vi.unstubAllGlobals() }
    })
  }
})
