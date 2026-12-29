import { PDFDocument, PDFFont, PDFPage, PDFRef, rgb, degrees, StandardFonts, LineCapStyle } from '@cantoo/pdf-lib'
import { loadPdfForWriting } from './pdfLoad'
import { addGlyphlessFont, charactersOf, glyphlessWidth, splitByFont, type DrawGlyphless } from './glyphlessFont'
import { BASELINE_RATIO, type PlacedRun } from './ocrTextLayer'
import type { OcrWord } from '../types/ocr'
import type { Annotation, FillAnnotation, FormValue } from '../types/annotation'
import { annotationsForPage, isVolatile, isComment } from '../types/annotation'
import { addCommentAnnotations, pageSpaceOf, viewportToPdf } from './pdfComments'
import { FILL_BASELINE, MARK_STROKE, markShape } from './fillMarks'
import { drawAnnotations } from './annotationCanvas'
import { hexToRgb } from '../utils/coordinates'
import { t } from '../i18n'
import type { ViewerDoc } from '../types/viewerDoc'

/** Exported for unit testing */
export function base64ToUint8Array(dataUrl: string): Uint8Array {
  const base64 = dataUrl.split(',')[1]
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

// ── Korean font (lazy) ──────────────────────────────────────────────────────
// Helvetica covers only Latin-1; any CJK text drawn through it would silently
// fall back to glyph 0 (.notdef) and look broken in the exported PDF.
// We ship Noto Sans KR (OFL) and embed it via fontkit on demand
// (fontkit v2, see ./fontkit — not @pdf-lib/fontkit, which drops glyphs).
//
// Fetched at most once per session and cached as a Uint8Array so repeated
// exports don't re-download. Vite serves it from /fonts/.

let _koFontBytes: Uint8Array | null = null
async function loadKoreanFontBytes(): Promise<Uint8Array> {
  if (_koFontBytes) return _koFontBytes
  // Vite sets `base: './'`, so a leading-slash URL resolves correctly under
  // any deployment path (root, sub-path, file://).
  const res = await fetch(new URL('./fonts/NotoSansKR-Regular.otf', document.baseURI))
  if (!res.ok) throw new Error(`Failed to load Korean font: ${res.status}`)
  _koFontBytes = new Uint8Array(await res.arrayBuffer())
  return _koFontBytes
}

/** Remove C0/C1 control characters, which have no glyph in any font. */
function stripControlChars(s: string): string {
  let out = ''
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0
    out += (c < 0x20 || c === 0x7f) ? ' ' : ch
  }
  return out
}

/** True if any character is outside the Latin-1 supplement block — i.e. needs the CJK font. */
function needsKoreanFont(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0xFF) return true
  }
  return false
}

/**
 * A canvas as JPEG bytes. `toBlob` encodes off the main thread; `toDataURL`
 * blocked it, then the base64 had to be decoded back by hand — twice the memory
 * for every page of a long document. Falls back where `toBlob` is missing
 * (jsdom).
 */
/** PNG keeps transparency, which JPEG turns black. */
async function canvasPng(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = typeof canvas.toBlob === 'function'
    ? await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
    : null
  if (blob) return new Uint8Array(await blob.arrayBuffer())
  return base64ToUint8Array(canvas.toDataURL('image/png'))
}

async function canvasJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Uint8Array> {
  const blob = typeof canvas.toBlob === 'function'
    ? await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
    : null
  if (blob) return new Uint8Array(await blob.arrayBuffer())
  return base64ToUint8Array(canvas.toDataURL('image/jpeg', quality))
}

/** Noto Sans KR, embedded once per document and subsetted to the glyphs used. */
export async function embedTextFont(pdfDoc: PDFDocument): Promise<PDFFont> {
  const { loadFontkit } = await import('./fontkit')
  pdfDoc.registerFontkit(await loadFontkit())
  // Subset, or the whole CJK face would be embedded once per export.
  return pdfDoc.embedFont(await loadKoreanFontBytes(), { subset: true })
}

/**
 * Write text that can be selected, copied and searched but is never painted —
 * the technique OCR layers use, over pixels that already show the words.
 *
 * Each run is sized from its measured **width**, not its height: the text is
 * invisible, so vertical distortion never shows, while matching the width keeps
 * selection highlights aligned with the glyphs underneath.
 */
export function drawInvisibleRuns(page: PDFPage, font: PDFFont, runs: PlacedRun[]): void {
  const has = charactersOf(font)
  // Characters the font lacks go into one that only names them (glyphlessFont).
  const lacking = runs.flatMap(run => splitByFont(stripControlChars(run.text), has).filter(p => p.missing).map(p => p.text)).join('')
  const drawGlyphless: DrawGlyphless | null = lacking ? addGlyphlessFont(page, lacking) : null
  for (const run of runs) {
    // Drop control characters — they have no glyph and abort encoding.
    const text = stripControlChars(run.text).trim()
    if (!text || run.height <= 0) continue
    try {
      const parts = splitByFont(text, has).map(part => ({
        ...part,
        unit: part.missing
          ? [...part.text].reduce((sum, ch) => sum + glyphlessWidth(ch) / 10, 0)
          : font.widthOfTextAtSize(part.text, 100),
      }))
      const unit = parts.reduce((sum, part) => sum + part.unit, 0)
      const size = unit > 0
        ? Math.min(Math.max((run.width / unit) * 100, 1), run.height * 2)
        : run.height * 0.8
      const turn = (run.angle * Math.PI) / 180
      let along = 0
      for (const part of parts) {
        const x = run.x + along * Math.cos(turn)
        const y = run.y + along * Math.sin(turn)
        if (part.missing) drawGlyphless?.(part.text, x, y, size, run.angle)
        // Present and selectable, but never painted.
        else page.drawText(part.text, { x, y, size, font, rotate: degrees(run.angle), opacity: 0 })
        along += (part.unit / 100) * size
      }
    } catch {
      // Text that cannot be encoded must not fail the export — that run simply
      // stays unselectable.
    }
  }
}

/**
 * 요청이 있었으면 문서를 암호로 잠근다.
 *
 * owner 암호를 user 암호와 같은 값으로 함께 건다. owner 암호를 비워 두면 어떤
 * 도구든 제한 없이 다시 저장할 수 있어서, "암호를 걸었다"는 말이 첫 번째 왕복까지만
 * 참이 된다. 알고리즘은 라이브러리 기본값인 AES-256을 그대로 쓴다.
 */
function lock(pdfDoc: PDFDocument, password?: string): void {
  if (!password) return
  pdfDoc.encrypt({ userPassword: password, ownerPassword: password })
}

/** How the saved file relates to the document that was opened. */
export interface PdfSaveOptions {
  /** Password that opens `originalBytes`, when the source document is encrypted. */
  sourcePassword?: string
  /**
   * Password to put on the saved file. Leaving it out saves an unlocked file —
   * which is how removing a password works: open the document with the one it
   * has, save it without one.
   */
  password?: string
  /**
   * Annotations of the source (pdf.js ids, "12R") that the app's comments
   * stand for — read from the file when it opened (services/pdfCommentImport).
   * They are taken off their pages and the comments written anew, so an
   * edited comment is not saved twice and a deleted one is gone.
   */
  replacedAnnotations?: ReadonlySet<string>
}

/**
 * A Fill & Sign item, drawn into the page like a stamp. Its box is in the
 * page's viewport, so points go through the viewport transform and text is
 * turned with a /Rotate page (it reads upright where it was typed).
 */
function drawFill(page: PDFPage, a: FillAnnotation, fontFor: (text: string) => PDFFont): void {
  const space = pageSpaceOf(page)
  const at = (x: number, y: number) => viewportToPdf(space, x, y)
  const [r, g, b] = hexToRgb(a.color)
  const color = rgb(r, g, b)
  if (a.mark === 'text') {
    if (!a.text.trim()) return
    const [x, y] = at(a.x, a.y + a.fontSize * FILL_BASELINE)
    try {
      page.drawText(stripControlChars(a.text), { x, y, size: a.fontSize, font: fontFor(a.text), color, rotate: degrees(space.rotate) })
    } catch (err) {
      console.error('Fill text could not be drawn:', err)
    }
    return
  }
  const shape = markShape(a.mark)
  const thickness = MARK_STROKE * a.height
  const pt = ([u, v]: [number, number]) => { const [x, y] = at(a.x + u * a.width, a.y + v * a.height); return { x, y } }
  for (const line of shape.lines) {
    for (let i = 1; i < line.length; i++) {
      page.drawLine({ start: pt(line[i - 1]), end: pt(line[i]), thickness, color, lineCap: LineCapStyle.Round })
    }
  }
  if (shape.dot) {
    const c = pt([shape.dot.cx, shape.dot.cy])
    page.drawCircle({ x: c.x, y: c.y, size: shape.dot.r * a.height, color })
  }
}

/**
 * Where a box on the page goes in the file. On screen (Konva) a stamp turns
 * clockwise about its top left corner, x/y; pdf-lib turns what it draws
 * counter-clockwise about the point it is given. So: the point is found on the
 * turned box, taken through the page's viewport (/Rotate, CropBox), and the
 * angle is the page's turn less the box's.
 */
function boxPlacement(page: PDFPage, a: { x: number; y: number; rotation: number }) {
  const space = pageSpaceOf(page)
  const r = (a.rotation * Math.PI) / 180, cos = Math.cos(r), sin = Math.sin(r)
  return {
    /** A point `u` right and `v` down from the box's own top left corner. */
    at: (u: number, v: number) => {
      const [x, y] = viewportToPdf(space, a.x + u * cos - v * sin, a.y + u * sin + v * cos)
      return { x, y }
    },
    rotate: degrees(space.rotate - a.rotation),
  }
}

/** Whether a PDF carries a signature (a /ByteRange), by a scan of its bytes. */
export function hasSignatures(bytes: ArrayBuffer | Uint8Array): boolean {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const needle = [0x2f, 0x42, 0x79, 0x74, 0x65, 0x52, 0x61, 0x6e, 0x67, 0x65] // "/ByteRange"
  outer: for (let i = 0; i <= b.length - needle.length; i++) {
    if (b[i] !== 0x2f) continue
    for (let j = 1; j < needle.length; j++) if (b[i + j] !== needle[j]) continue outer
    return true
  }
  return false
}

/** pdf.js's name for an object: "12R", or "12R3" for a non-zero generation. */
function pdfjsId(ref: PDFRef): string {
  return ref.generationNumber === 0 ? `${ref.objectNumber}R` : `${ref.objectNumber}R${ref.generationNumber}`
}

function dropAnnotations(page: PDFPage, ids: ReadonlySet<string>): void {
  const annots = page.node.Annots()
  if (!annots) return
  for (let i = annots.size() - 1; i >= 0; i--) {
    const ref = annots.get(i)
    if (ref instanceof PDFRef && ids.has(pdfjsId(ref))) annots.remove(i)
  }
}

export async function exportPdf(
  originalBytes: ArrayBuffer,
  annotations: Annotation[],
  save: PdfSaveOptions = {},
  /**
   * Recognized text to keep, by page (see `placeOcrWords`). OCR lives only in
   * the app's memory; without this a scanned document came back out of Save as
   * the same image-only PDF it went in as, and the recognition was lost.
   */
  textLayer?: Map<number, PlacedRun[]>,
): Promise<Blob> {
  const { sourcePassword, password, replacedAnnotations } = save
  // Marks for redaction cover nothing until applied; a file saved with them
  // pending would still hold every word under them.
  if (annotations.some(a => a.type === 'redact')) throw new Error(t('redact.pendingSave'))
  // A signed file is saved as an incremental update: what was signed stays
  // byte for byte, and the signatures keep covering it. Not when a password is
  // put on or taken off — that rewrites every object, signatures or not.
  const incremental = !sourcePassword && !password && hasSignatures(originalBytes)
  const pdfDoc = incremental
    ? await PDFDocument.load(originalBytes, { forIncrementalUpdate: true, updateMetadata: false })
    : await loadPdfForWriting(originalBytes, sourcePassword)
  const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica)

  // Noto Sans KR, embedded at most once and only when something needs it: a
  // Korean watermark or text edit, or OCR text. One embedding for all of them
  // — two would put the font in the file twice.
  let koFont: PDFFont | null = null
  const koreanFont = async () => (koFont ??= await embedTextFont(pdfDoc))
  const koNeeded = annotations.some(a =>
    (a.type === 'watermark' && needsKoreanFont(a.text)) ||
    (a.type === 'textEdit' && needsKoreanFont(a.text)) ||
    (a.type === 'fill' && needsKoreanFont(a.text)),
  )
  // Form fields first: what the reader filled in, with appearances drawn in
  // the Korean font when a value needs it (Helvetica has no Hangul).
  const fields = new Map<string, FormValue>()
  for (const a of annotations) if (a.type === 'formValue') fields.set(a.fieldName, a.value)
  if (fields.size > 0) {
    const { fillForm } = await import('./pdfFormFill')
    const korean = [...fields.values()].some(v => (Array.isArray(v) ? v : [String(v)]).some(needsKoreanFont))
    fillForm(pdfDoc, fields, korean ? await koreanFont() : null)
  }
  if (koNeeded) await koreanFont()
  const fontFor = (text: string): PDFFont =>
    needsKoreanFont(text) && koFont ? koFont : helvetica

  const pages = pdfDoc.getPages()

  for (let pageIdx = 0; pageIdx < pages.length; pageIdx++) {
    const page = pages[pageIdx]
    const pageNum = pageIdx + 1

    const pageAnnotations = annotationsForPage(annotations, pageNum)
    // Comments are annotations of the page, not ink on it.
    if (replacedAnnotations?.size) dropAnnotations(page, replacedAnnotations)
    addCommentAnnotations(pdfDoc, page, pageAnnotations.filter(isComment))

    for (const annotation of pageAnnotations) {
      if (annotation.type === 'stamp' || annotation.type === 'signature') {
        const place = boxPlacement(page, annotation)
        const bytes = base64ToUint8Array(annotation.src)
        try {
          const image = await pdfDoc.embedPng(bytes)
          page.drawImage(image, {
            ...place.at(0, annotation.height),
            width: annotation.width,
            height: annotation.height,
            rotate: place.rotate,
          })
        } catch (err) {
          console.error(`Failed to embed annotation image (id: ${annotation.id}):`, err)
        }
      }

      if (annotation.type === 'watermark') {
        const wm = annotation
        const [r, g, b] = hexToRgb(wm.color)
        const font = fontFor(wm.text)
        const textWidth = font.widthOfTextAtSize(wm.text, wm.fontSize)
        const { box, rotate } = pageSpaceOf(page)
        const sideways = rotate % 180 !== 0
        const centre = boxPlacement(page, {
          x: (sideways ? box.height : box.width) / 2, y: (sideways ? box.width : box.height) / 2, rotation: wm.rotation,
        })
        page.drawText(wm.text, {
          // Turned about the middle of the page, where its own middle sits.
          ...centre.at(-textWidth / 2, wm.fontSize * 0.35),
          size: wm.fontSize,
          font,
          color: rgb(r, g, b),
          opacity: wm.opacity,
          rotate: centre.rotate,
        })
      }

      if (annotation.type === 'fill') drawFill(page, annotation, fontFor)

      if (annotation.type === 'textEdit') {
        // Cover the original text with a filled rectangle, then draw the new
        // text on top.
        const place = boxPlacement(page, annotation)
        const [br, bg, bb] = hexToRgb(annotation.background)
        page.drawRectangle({
          ...place.at(0, annotation.height),
          width: annotation.width,
          height: annotation.height,
          rotate: place.rotate,
          color: rgb(br, bg, bb),
        })
        const [fr, fg, fb] = hexToRgb(annotation.color)
        // Draw text baselined inside the box: pdf-lib's `y` is the baseline,
        // so offset upward by a fraction of fontSize to roughly vertically
        // centre. Empirical 0.2 works well for both Helvetica and Noto Sans KR.
        page.drawText(annotation.text, {
          ...place.at(2, annotation.height * 0.8),
          rotate: place.rotate,
          size: annotation.fontSize,
          font: fontFor(annotation.text),
          color: rgb(fr, fg, fb),
        })
      }
    }
  }

  if (textLayer && textLayer.size > 0) {
    const font = await koreanFont()
    for (const [pageNum, runs] of textLayer) {
      const page = pages[pageNum - 1]
      if (page) drawInvisibleRuns(page, font, runs)
    }
  }

  lock(pdfDoc, password)
  const pdfBytes = await pdfDoc.save()
  // pdfBytes is a Uint8Array; BlobPart accepts it, but its backing buffer may
  // be a SharedArrayBuffer in some TS lib configs — cast to a plain Uint8Array
  // view to satisfy the BlobPart type without `any`.
  return new Blob([pdfBytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' })
}

/**
 * Build a fresh PDF from a rendered HWP document by compositing each page
 * canvas with its non-volatile annotations.
 *
 * Because HWP bytes are not a PDF we can't load them into pdf-lib directly.
 * Instead we render every page via `getOrRenderPage`, draw the canvas as a
 * JPEG into a pdf-lib page sized to the canvas, and return the resulting bytes.
 * This doubles as an HWP → PDF converter.
 *
 * Volatile annotations (pen / rectangle) are intentionally skipped to match
 * the existing PDF export semantics.
 */
export async function exportHwpToPdf(
  doc: ViewerDoc,
  annotations: Annotation[],
  password?: string,
  /**
   * Words OCR recognized, by page. Used where the source has no text of its
   * own — an image, or a scanned page inside a HWP — so the recognition
   * survives the save instead of leaving an image-only PDF.
   */
  ocrWords?: Map<number, OcrWord[]>,
  /** Only these pages, in this order ("save selection"); all of them when absent. */
  pageNums?: number[],
): Promise<Uint8Array> {
  const { getOrRenderPage } = await import('./pageRender')

  const pdfDoc = await PDFDocument.create()
  // Embedded on first use — a document with no extractable text pays nothing.
  let textFont: PDFFont | null = null

  const order = pageNums ?? Array.from({ length: doc.numPages }, (_, i) => i + 1)
  for (const pageNum of order) {
    const { canvas } = await getOrRenderPage(doc, pageNum)

    // The page in PDF points is the page's own size at scale 1 — not the
    // raster's size: a very large picture's raster is capped (see
    // imageDocAdapter clampRaster) and would have shrunk the page with it.
    // Known limitation: those are scale-1 pixel sizes used directly as points,
    // with no 96→72 DPI conversion; proportions are right, print size may differ.
    const natural = (await doc.getPage(pageNum)).getViewport({ scale: 1 })
    const pageWidth = natural.width
    const pageHeight = natural.height
    const scale = canvas.width / pageWidth   // raster pixels per point
    const page = pdfDoc.addPage([pageWidth, pageHeight])
    const full = { x: 0, y: 0, width: pageWidth, height: pageHeight }
    const onPage = annotationsForPage(annotations, pageNum)
    // Comments become annotations of the new page, so only the rest is ink.
    const marked = onPage.some(a => !isVolatile(a) && !isComment(a))

    // A JPEG or PNG picture goes in as the file it is: no second JPEG pass over
    // a photo (smaller and sharper), and a PNG keeps its transparency. Marks go
    // on top as a transparent layer of their own.
    const encoded = await doc.images?.encoded(pageNum).catch(() => null) ?? null
    let placed = false
    if (encoded) {
      try {
        const picture = encoded.type === 'jpeg' ? await pdfDoc.embedJpg(encoded.bytes) : await pdfDoc.embedPng(encoded.bytes)
        page.drawImage(picture, full)
        placed = true
      } catch { /* a variant pdf-lib cannot read: drawn from the raster below */ }
    }
    if (placed) {
      if (marked) {
        const overlay = document.createElement('canvas')
        overlay.width = canvas.width
        overlay.height = canvas.height
        const octx = overlay.getContext('2d')
        if (octx) {
          await drawAnnotations(octx, annotations, pageNum, scale)
          page.drawImage(await pdfDoc.embedPng(await canvasPng(overlay)), full)
        }
      }
    } else {
      // Composite non-volatile annotations onto a scratch canvas so the
      // exported page contains stamps/signatures/watermarks/textEdits just like
      // print does. `compositedCanvas` stays as `canvas` when 2d context is
      // unavailable (e.g. jsdom in tests).
      let compositedCanvas: HTMLCanvasElement = canvas
      const out = document.createElement('canvas')
      out.width = canvas.width
      out.height = canvas.height
      const ctx = out.getContext('2d')
      if (ctx) {
        compositedCanvas = out
        ctx.drawImage(canvas, 0, 0)
        await drawAnnotations(ctx, annotations, pageNum, scale)
      }
      // JPEG for rendered document pages; PNG where a picture may be
      // transparent — JPEG has no alpha and paints those pixels black.
      const image = doc.images?.mayHaveAlpha(pageNum)
        ? await pdfDoc.embedPng(await canvasPng(compositedCanvas))
        : await pdfDoc.embedJpg(await canvasJpeg(compositedCanvas, 0.92))
      page.drawImage(image, full)
    }

    // The page is the viewport itself (origin 0, no /Rotate), so stored
    // coordinates map straight across.
    addCommentAnnotations(pdfDoc, page, onPage.filter(isComment))

    // ── Selectable text layer ────────────────────────────────────────────────
    // The picture alone would make an image-only PDF: it looks right but no
    // text can be selected, copied or searched. rhwp gives us the real text with
    // its geometry, so each run is drawn invisibly on top of the pixels it
    // corresponds to. Where the source has no text (an image, a scanned page),
    // whatever OCR recognized takes its place. Both are top-down boxes in page
    // points like the canvas; PDF is bottom-up.
    const own = (await doc.getPageText?.(pageNum)) ?? []
    const boxes = own.length > 0 ? own : (ocrWords?.get(pageNum) ?? [])
    if (boxes.length > 0) {
      textFont ??= await embedTextFont(pdfDoc)
      drawInvisibleRuns(page, textFont, boxes.map(b => ({
        text: b.text,
        x: b.x,
        y: pageHeight - b.y - b.height * BASELINE_RATIO,
        width: b.width,
        height: b.height,
        angle: 0,
      })))
    }
  }

  lock(pdfDoc, password)
  return pdfDoc.save()
}
