// src/services/hwpDocAdapter.ts
import type { HwpDocument } from '@rhwp/core'
import type { ViewerDoc, ViewerPage, HwpTextRun } from '../types/viewerDoc'

/** One run as emitted by rhwp's getPageTextLayout JSON. */
interface RhwpRun {
  text: string; x: number; y: number; w: number; h: number
  /** What is drawn where it is not `text`: a number the document generates
   *  (a caption's, a footnote's), for which `text` holds only a blank. */
  displayText?: string
  charX?: number[]
  displayCharX?: number[]
  // Where in the document it is; the last five only inside a table or text box.
  secIdx?: number; paraIdx?: number; charStart?: number
  parentParaIdx?: number; controlIdx?: number; cellIdx?: number; cellParaIdx?: number; cellPath?: unknown
}

const paragraphOf = (r: RhwpRun) =>
  JSON.stringify([r.secIdx, r.paraIdx, r.parentParaIdx, r.controlIdx, r.cellIdx, r.cellParaIdx, r.cellPath])

/** Whether `next` starts at the very character `run` ends before. */
function goesOn(run: RhwpRun | undefined, next: RhwpRun): boolean {
  return run?.charStart !== undefined && next.charStart === run.charStart + [...run.text].length
    && paragraphOf(run) === paragraphOf(next)
}

interface Bbox { x: number; y: number; width: number; height: number }

/** What the app needs of a page's layer tree; boxes in scale-1 page px, the
 *  space renderPageToCanvas draws in at scale 1. */
interface PageMarks {
  /** The first embedded picture, null when the page has none. */
  image: Bbox | null
  /** Footnote and endnote marks in the body; the text layout leaves them out. */
  notes: HwpTextRun[]
}

function readMarks(tree: unknown): PageMarks {
  const marks: PageMarks = { image: null, notes: [] }
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    const { type, bbox, text } = node as { type?: unknown; bbox?: Bbox; text?: unknown }
    if (bbox && typeof bbox.x === 'number' && typeof bbox.width === 'number') {
      if (type === 'image') marks.image ??= bbox
      else if (type === 'footnoteMarker' && typeof text === 'string' && text) {
        marks.notes.push({ text, x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height })
      }
    }
    for (const child of Object.values(node)) walk(child)
  }
  walk(tree)
  return marks
}

/** The runs with each note mark at its place in the reading order. */
function withNotes(runs: HwpTextRun[], notes: HwpTextRun[]): HwpTextRun[] {
  const out = [...runs]
  for (const note of notes) {
    const middle = note.y + note.height / 2
    const onLine = (r: HwpTextRun) => r.y <= middle && middle <= r.y + r.height
    const before = out.findLastIndex(r => onLine(r) && r.x < note.x)
    const first = before < 0 ? out.findIndex(onLine) : before + 1
    out.splice(first < 0 ? out.length : first, 0, note)
  }
  return out
}

/** Fraction of non-(near-white) pixels in a canvas region. */
function paintedFraction(canvas: HTMLCanvasElement, x: number, y: number, w: number, h: number): number {
  const ctx = canvas.getContext('2d')
  if (!ctx) return 1 // can't measure — assume painted so we don't spin
  const cx = Math.max(0, Math.min(canvas.width - 1, Math.round(x)))
  const cy = Math.max(0, Math.min(canvas.height - 1, Math.round(y)))
  const cw = Math.max(1, Math.min(canvas.width - cx, Math.round(w)))
  const ch = Math.max(1, Math.min(canvas.height - cy, Math.round(h)))
  const d = ctx.getImageData(cx, cy, cw, ch).data
  let c = 0
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] > 10 && !(d[i] > 245 && d[i + 1] > 245 && d[i + 2] > 245)) c++
  }
  return c / (d.length / 4)
}

/**
 * Adapt rhwp's HwpDocument to the pdfjs-shaped ViewerDoc the app consumes.
 * rhwp pages are 0-based; pdfjs/the app are 1-based — translate at the boundary.
 */
export function createHwpViewerDoc(doc: HwpDocument): ViewerDoc {
  const naturalCache = new Map<number, { width: number; height: number }>()
  // Per page, parsed once.
  const marksCache = new Map<number, PageMarks>()

  /** Scale-1 page size, read once and cached; a throwaway render if rhwp will not say. */
  function natural(idx0: number): { width: number; height: number } {
    const hit = naturalCache.get(idx0)
    if (hit) return hit
    // The page's own size, without drawing it. A grid or two-page view asks
    // for every page at once, on the main thread.
    try {
      const { width, height } = JSON.parse(doc.getPageInfo(idx0)) as { width?: number; height?: number }
      if (width && height) {
        const vp = { width, height }
        naturalCache.set(idx0, vp)
        return vp
      }
    } catch { /* measured below */ }
    const probe = document.createElement('canvas')
    doc.renderPageToCanvas(idx0, probe, 1)           // sizes probe to page×1
    const vp = { width: probe.width, height: probe.height }
    probe.width = 0; probe.height = 0                // release
    naturalCache.set(idx0, vp)
    return vp
  }

  function marksOf(idx0: number): PageMarks {
    const hit = marksCache.get(idx0)
    if (hit) return hit
    let marks: PageMarks = { image: null, notes: [] }
    // Without the bytes of pictures and fonts: 3-4 times faster than the whole tree.
    try { marks = readMarks(JSON.parse(doc.getPageLayerTreeWithProfile(idx0, 'screen', true, true))) } catch { /* none */ }
    marksCache.set(idx0, marks)
    return marks
  }

  /**
   * rhwp paints text/shapes AND embedded pictures (logos, header bands), but it
   * decodes those pictures ASYNCHRONOUSLY: a page's first render(s) within
   * ~200 ms of first touching that page paint the text but omit the image
   * (confirmed by pixel-sampling — 5 back-to-back renders all miss the logo, yet
   * one 200 ms later includes it; it is time-, not render-count-based, and the
   * decode is per-page). Without waiting, the app's first visible render drops
   * the picture. So after the initial render, if the page has an image that is
   * not yet painted, re-render in place until it appears (or a cap is hit). This
   * keeps rhwp's own single, correctly-positioned draw — NO getLayerTree
   * compositing, which would double-draw and produce a misplaced gray blob.
   */
  async function ensureImagePainted(idx0: number, canvas: HTMLCanvasElement, scale: number): Promise<void> {
    const bbox = marksOf(idx0).image
    if (!bbox) return // no picture on this page
    for (let i = 0; i < 18; i++) { // ≤ ~1.5 s, then give up gracefully
      if (paintedFraction(canvas, bbox.x * scale, bbox.y * scale, bbox.width * scale, bbox.height * scale) > 0.1) return
      await new Promise(r => setTimeout(r, 80))
      doc.renderPageToCanvas(idx0, canvas, scale) // re-render in place once decode advances
    }
  }

  return {
    numPages: doc.pageCount(),
    destroy: () => doc.free(),
    // Native positioned text (page-point coords = scale-1 px), so HWP text is
    // selectable/copyable without OCR. Empty runs (layout-only) are dropped.
    getPageText: async (pageNumber: number): Promise<HwpTextRun[]> => {
      const idx0 = pageNumber - 1
      try {
        const parsed = JSON.parse(doc.getPageTextLayout(idx0)) as { runs?: RhwpRun[] }
        const runs = (parsed.runs ?? [])
          .map((r, i, all) => ({
            text: r.displayText || r.text, x: r.x, y: r.y, width: r.w, height: r.h,
            ...(goesOn(all[i - 1], r) ? { goesOn: true } : {}),
            charX: r.displayText ? r.displayCharX : r.charX,
          }))
          .filter(r => r.text && r.text.length > 0)
        return withNotes(runs, marksOf(idx0).notes)
      } catch {
        return []
      }
    },
    // Its real size, so pages drawn later do not move what the reader (or a
    // find that has just scrolled to its match) is looking at.
    pageSizeHint: (page: number) => natural(page - 1),
    pageHasImages: (pageNumber: number) => marksOf(pageNumber - 1).image !== null,
    getPage: async (pageNumber: number): Promise<ViewerPage> => {
      const idx0 = pageNumber - 1
      return {
        getViewport: ({ scale }) => {
          const n = natural(idx0)
          return { width: n.width * scale, height: n.height * scale, scale }
        },
        render: ({ canvas, viewport }) => {
          // renderPageToCanvas sizes the canvas to page×scale and paints text /
          // shapes / pictures (sync). Pictures decode async, so poll a re-render
          // until the page's embedded image is actually painted.
          doc.renderPageToCanvas(idx0, canvas, viewport.scale)
          return { promise: ensureImagePainted(idx0, canvas, viewport.scale) }
        },
        getTextContent: async () => ({ items: [] }),
      }
    },
  }
}
