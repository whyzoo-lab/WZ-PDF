import { memo, useContext, useMemo, useRef, useState, useEffect, useCallback } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { Stage, Layer, Image as KonvaImage, Line, Rect } from 'react-konva'
import type Konva from 'konva'
import type { ViewerDoc, DocKind } from '../../types/viewerDoc'
import { usePdfPage } from '../../hooks/usePdfPage'
import { usePageAnimation } from '../../hooks/usePageAnimation'
import { AnnotationLayer } from '../annotations/AnnotationLayer'
import { PdfTextLayer } from './PdfTextLayer'
import type { TextLayerHighlight, TextEditCommit } from './PdfTextLayer'
import { OcrTextLayer } from './OcrTextLayer'
import type { OcrPageResult, OcrWord } from '../../types/ocr'
import { t } from '../../i18n'
import type { Annotation, ActiveMode, OmitId, PendingStamp, TextMarkupAnnotation } from '../../types/annotation'
import { annotationsForPage, isComment, isMarkupMode, isTextMarkup, MARKUP_COLORS, NOTE_SIZE } from '../../types/annotation'
import { CommentMarks } from '../comments/CommentMarks'
import { PageComments } from '../comments/PageComments'
import { CommentContext } from '../comments/commentContext'
import { FormLayer } from '../forms/FormLayer'
import { FillLayer } from '../fill/FillLayer'
import { FillContext } from '../fill/fillContext'
import { CompareContext } from '../compare/compareContext'
import { CompareMarks } from '../compare/CompareMarks'
import { FILL_MARK_SIZE, FILL_TEXT_SIZE, textBox, todayText } from '../../services/fillMarks'
import type { FillAnnotation, RedactAnnotation } from '../../types/annotation'
import { RedactMarks } from '../redact/RedactMarks'
import { SignAreaContext } from '../sign/signContext'
import { formValuesOf } from '../../services/pdfForms'
import { boundsOf, commentAt, fromDisplayed, rangeText, selectionToRects } from '../../utils/pageGeometry'
import type { AppMode } from '../../types/viewModes'
import { toStoredCoords } from '../../utils/coordinates'
import { PAGE_ATTR, PDF_RENDER_SCALE } from '../../utils/constants'
import { pagePlaceholder } from '../../utils/pagePlaceholder'
import { sampleBackgroundColor } from '../../utils/sampleBgColor'

// Visual constants for volatile markups
/** Long enough for a page just drawn to reach the screen. */
const AFTER_PAINT_MS = 30
const PEN_COLOR        = '#FFFF00'
const PEN_STROKE_WIDTH = 14   // PDF points → renders ~21px at zoom=1
const PEN_OPACITY      = 0.4
const RECT_COLOR        = '#FF0000'
const RECT_STROKE_WIDTH = 2   // PDF points

const NO_MARKS: never[] = []

/** Light grey squares behind a transparent picture. */
const CHECKERBOARD = {
  backgroundColor: '#ffffff',
  backgroundImage: 'conic-gradient(#e5e7eb 25%, transparent 0 50%, #e5e7eb 0 75%, transparent 0)',
  backgroundSize: '16px 16px',
}

interface PdfPageProps {
  pdfDoc: ViewerDoc
  /** Which engine produced the document — gates PDF-only features like PdfTextLayer. */
  kind: DocKind
  pageNumber: number
  zoom: number
  rotation?: number  // 0 | 90 | 180 | 270 (degrees, clockwise)
  appMode?: AppMode
  annotations: Annotation[]
  selectedId: string | null
  activeMode: ActiveMode
  pendingStamp: PendingStamp | null
  pendingSignature: string | null
  onAnnotationSelect: (id: string | null) => void
  onAnnotationUpdate: (id: string, updates: Partial<Annotation>) => void
  onAnnotationAdd: (annotation: OmitId<Annotation>) => void
  /** Search hits to highlight on this page (single-view search). */
  searchHighlights?: TextLayerHighlight[]
  ocrResult?: OcrPageResult
  /** True while OCR is recognizing this page — shows the scanning animation. */
  ocrActive?: boolean
  /** Request OCR for this page (e.g. on double-click of an un-recognized page). */
  onOcrRequest?: (page: number) => void
  /** Ctrl+drag a region in view mode → OCR that crop → deliver the text (clipboard). */
  onRegionCopy?: (text: string) => void
}

function PdfPageInner({
  pdfDoc,
  kind,
  pageNumber,
  zoom,
  rotation = 0,
  appMode = 'viewer',
  annotations,
  selectedId,
  activeMode,
  pendingStamp,
  pendingSignature,
  onAnnotationSelect,
  onAnnotationUpdate,
  onAnnotationAdd,
  searchHighlights,
  ocrResult,
  ocrActive,
  onOcrRequest,
  onRegionCopy,
}: PdfPageProps) {
  // Rasterize the page to match how big it's actually shown: logical scale ×
  // current zoom × the display's pixel density. Quantized (round up to 0.5) so
  // small zoom nudges don't re-render; capped by MAX_RENDER_SCALE inside the hook.
  // Zooming out keeps the higher-res canvas (the hook only upgrades), so this is
  // effectively "max scale shown so far".
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  // Quantised to 0.25 (not 0.5): the coarser step overshot badly at small
  // zooms — at 41% it asked for 1.5x the pixels the screen would show.
  const desiredRenderScale = Math.ceil(PDF_RENDER_SCALE * zoom * dpr * 4) / 4
  const { pageData, isLoading } = usePdfPage(pdfDoc, pageNumber, desiredRenderScale)

  // ── Drawing state for volatile markups (pen / rectangle) ─────────────────────
  // Stored in PDF points so it scales naturally during in-flight zoom.
  // Hooks must be declared before any early return, so we keep state + the
  // commit fn + the window-level mouseup safety net all here at the top.
  type PenDraw  = { kind: 'pen'; points: number[] }
  type RectDraw = { kind: 'rect'; x: number; y: number; w: number; h: number }
  // Zooming out keeps the higher-resolution canvas (the cache only upgrades), so
  // the compositor still has to shrink it. Canvas defaults to a low-quality
  // filter, which is what mangles small glyphs; ask for the good one. Konva has
  // no config for this, so we reach the underlying 2D context once after mount —
  // read-only access to a field, not a patched library.
  const pageLayerRef = useRef<import('konva/lib/Layer').Layer>(null)
  // An animated GIF / WebP plays in place of its first frame (images only).
  const animated = usePageAnimation(pdfDoc, pageNumber, pageData?.canvas ?? null, pageLayerRef)
  // Transparent pictures sit on a checkerboard, as image viewers show them;
  // the raster itself stays transparent, so saving and printing are not affected.
  const checkerboard = kind === 'image' && !!pdfDoc.images?.mayHaveAlpha(pageNumber)
  useEffect(() => {
    const raw = (pageLayerRef.current?.getCanvas()?.getContext() as unknown as
      { _context?: CanvasRenderingContext2D } | undefined)?._context
    if (raw) raw.imageSmoothingQuality = 'high'
  }, [])

  const [draft, setDraft] = useState<PenDraw | RectDraw | null>(null)
  // Read when a drag ends: a box drawn with the redaction tool is a mark.
  const activeModeRef = useRef(activeMode)
  const signArea = useContext(SignAreaContext)
  useEffect(() => { activeModeRef.current = activeMode })
  const draftRef = useRef<PenDraw | RectDraw | null>(null)

  // ── Ctrl+drag region → OCR → clipboard (view mode) ───────────────────────────
  // A transient highlighter rectangle: stored in PDF points like the markup draft.
  type Region = { x: number; y: number; w: number; h: number }
  const [region, setRegion] = useState<Region | null>(null)
  const regionRef = useRef<Region | null>(null)
  const [regionBusy, setRegionBusy] = useState(false)

  // Origin point (CSS px, relative to the page box) for the OCR scanning
  // animation when it was kicked off by a double-click. null → the default
  // top→bottom sweep (e.g. when triggered from the toolbar button).
  const [ocrOrigin, setOcrOrigin] = useState<{ x: number; y: number } | null>(null)
  // Drop the origin once recognition ends so the next run starts clean.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- intentional reset when OCR finishes
  useEffect(() => { if (!ocrActive) setOcrOrigin(null) }, [ocrActive])

  // The OCR reveal flash means "recognition just finished here", so it plays
  // only for a result that arrived while this page was on screen. Pages are
  // unmounted once they are two screens away and mounted again on the way
  // back, and a whole-document run finishes pages nobody is looking at — both
  // used to replay the flash on every scroll, as if the page were being
  // recognized again. Kept before the early return below (hook order).
  const [ocrResultAtMount] = useState(ocrResult)
  const revealOcr = ocrResult !== ocrResultAtMount

  // ── HWP native text layer ────────────────────────────────────────────────
  // HWP pages have no pdfjs text layer, but rhwp exposes positioned text runs.
  // Fetch them and render the same selectable overlay OCR uses — so HWP text is
  // selectable / copyable with no OCR pass. PDF and image-only HWP are unaffected.
  // Once the page is drawn: reading them takes the main thread ~250 ms on the
  // first page, and the reader is waiting for the page.
  const [hwpWords, setHwpWords] = useState<OcrWord[] | null>(null)
  const drawn = pageData !== null
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync reset on dep change
    if (kind !== 'hwp' || !pdfDoc.getPageText) { setHwpWords(null); return }
    if (!drawn) { setHwpWords(null); return }
    let cancelled = false
    const timer = setTimeout(() => pdfDoc.getPageText?.(pageNumber)
      .then(runs => {
        if (cancelled) return
        setHwpWords(runs.map(r => ({
          text: r.text, score: 1, x: r.x, y: r.y, width: r.width, height: r.height, rotation: 0, charX: r.charX,
        })))
      })
      .catch(() => { if (!cancelled) setHwpWords([]) }), AFTER_PAINT_MS)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [pdfDoc, pageNumber, kind, drawn])
  const hasHwpText = !!hwpWords?.some(w => w.text.trim())

  // Whether this page has text a screen reader could actually read. Declared up
  // here with the other hooks: everything below the loading early-return would
  // change hook order between renders.
  const [hasPdfText, setHasPdfText] = useState(false)

  // Ctrl+drag region → OCR the crop → hand the text back (clipboard). useCallback
  // so the Stage's onMouseUp and the window-mouseup net (for drags that end off
  // the Stage, e.g. on the gray margin) share one implementation.
  const finishRegion = useCallback(() => {
    const r = regionRef.current
    regionRef.current = null
    setRegion(null)
    if (!r || !pageData || !onRegionCopy) return
    const x = Math.min(r.x, r.x + r.w), y = Math.min(r.y, r.y + r.h)
    const w = Math.abs(r.w), h = Math.abs(r.h)
    if (w < 6 || h < 6) return   // ignore tiny drags / stray Ctrl-clicks
    const s = pageData.renderScale
    const sw = Math.max(1, Math.round(w * s)), sh = Math.max(1, Math.round(h * s))
    const crop = document.createElement('canvas')
    crop.width = sw; crop.height = sh
    crop.getContext('2d')?.drawImage(pageData.canvas, Math.round(x * s), Math.round(y * s), sw, sh, 0, 0, sw, sh)
    setRegionBusy(true)
    void (async () => {
      try {
        const { predict } = await import('../../services/ocrEngine')
        const lines = await predict(crop)
        onRegionCopy(lines.map(l => l.text).join(' ').replace(/\s+/g, ' ').trim())
      } catch {
        onRegionCopy('')
      } finally {
        setRegionBusy(false)
        crop.width = 0; crop.height = 0
      }
    })()
  }, [pageData, onRegionCopy])

  useEffect(() => {
    if (!region) return
    window.addEventListener('mouseup', finishRegion)
    return () => window.removeEventListener('mouseup', finishRegion)
  }, [region, finishRegion])

  // Commit the in-progress draft as a real annotation. Reused by Stage's
  // own onMouseUp and the window-level safety net below.
  const commitDraft = useCallback(() => {
    const d = draftRef.current
    if (!d) return
    draftRef.current = null
    setDraft(null)
    if (d.kind === 'pen') {
      if (d.points.length >= 4) {
        onAnnotationAdd({
          type: 'pen',
          page: pageNumber,
          x: 0, y: 0, width: 0, height: 0,
          rotation: 0,
          points: d.points,
          color: PEN_COLOR,
          strokeWidth: PEN_STROKE_WIDTH,
          opacity: PEN_OPACITY,
        })
      }
    } else {
      const nx = d.w < 0 ? d.x + d.w : d.x
      const ny = d.h < 0 ? d.y + d.h : d.y
      const nw = Math.abs(d.w)
      const nh = Math.abs(d.h)
      if (nw > 4 && nh > 4 && activeModeRef.current === 'signArea') {
        signArea?.(pageNumber, { x: nx, y: ny, width: nw, height: nh })
      } else if (nw > 2 && nh > 2 && activeModeRef.current === 'redactArea') {
        const r = { x: nx, y: ny, width: nw, height: nh }
        onAnnotationAdd({ type: 'redact', page: pageNumber, ...r, rotation: 0, rects: [r], text: '' })
      } else if (nw > 2 && nh > 2) {
        onAnnotationAdd({
          type: 'rectangle',
          page: pageNumber,
          x: nx, y: ny, width: nw, height: nh,
          rotation: 0,
          color: RECT_COLOR,
          strokeWidth: RECT_STROKE_WIDTH,
        })
      }
    }
  }, [pageNumber, onAnnotationAdd, signArea])

  // Window-level mouseup safety net: in spread mode the cursor often crosses
  // from one page's Stage to the other (or to gray margin) before release,
  // which means the originating Stage never sees mouseup and the stroke is
  // orphaned. Listening on window guarantees we always commit on release.
  useEffect(() => {
    const isDrawingNow = activeMode === 'pen' || activeMode === 'rectangle' || activeMode === 'redactArea' || activeMode === 'signArea'
    if (!isDrawingNow) return
    const onUp = () => commitDraft()
    window.addEventListener('mouseup', onUp)
    return () => window.removeEventListener('mouseup', onUp)
  }, [activeMode, commitDraft])

  // Memoized per-page filter so AnnotationLayer keeps a stable prop reference
  // when unrelated annotations change. Comments are drawn by their own
  // overlays (CommentMarks, PageComments), not on a Konva layer.
  const pageAnnotations = useMemo(
    () => annotationsForPage(annotations, pageNumber),
    [annotations, pageNumber],
  )
  const layerAnnotations = useMemo(() => pageAnnotations.filter(a => !isComment(a) && a.type !== 'formValue' && a.type !== 'fill' && a.type !== 'redact'), [pageAnnotations])
  const redactMarks = useMemo(() => pageAnnotations.filter((a): a is RedactAnnotation => a.type === 'redact'), [pageAnnotations])
  const fillItems = useMemo(() => pageAnnotations.filter((a): a is FillAnnotation => a.type === 'fill'), [pageAnnotations])
  const { tool: fillTool } = useContext(FillContext)
  const compare = useContext(CompareContext)
  // Form values are kept by field name, not page: a field can have a widget on several pages.
  const formValues = useMemo(() => formValuesOf(annotations), [annotations])
  const pageComments = useMemo(() => pageAnnotations.filter(isComment), [pageAnnotations])
  const pageMarkups = useMemo(() => pageComments.filter(isTextMarkup), [pageComments])

  // ── Highlight / underline / strike-through from a text selection ─────────
  // With one of those tools armed, letting go of a selection marks it. The
  // selection can start on another page or end in the margin, so this listens
  // on the document and takes only the part of it that lies on this page:
  // a selection across a page break marks both pages.
  const pageRef = useRef<HTMLDivElement>(null)
  const { author } = useContext(CommentContext)
  useEffect(() => {
    if (!(isMarkupMode(activeMode) || activeMode === 'redact') || !pageData) return
    const type = activeMode
    const onUp = () => {
      const sel = window.getSelection()
      const el = pageRef.current
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !el) return
      const range = sel.getRangeAt(0)
      if (!range.intersectsNode(el)) return
      const mine = range.cloneRange()
      if (!el.contains(mine.startContainer)) mine.setStart(el, 0)
      if (!el.contains(mine.endContainer)) mine.setEnd(el, el.childNodes.length)
      const z = PDF_RENDER_SCALE * zoom
      const rects = selectionToRects(mine.getClientRects(), el.getBoundingClientRect(), pageData.width * zoom, pageData.height * zoom, rotation, z)
      if (rects.length === 0) return
      const b = boundsOf(rects)
      if (type === 'redact') {
        onAnnotationAdd({ type: 'redact', page: pageNumber, ...b, rotation: 0, rects, text: rangeText(mine) })
        setTimeout(() => window.getSelection()?.removeAllRanges(), 0)
        return
      }
      const markup: OmitId<TextMarkupAnnotation> = {
        type, page: pageNumber, ...b, rotation: 0, rects,
        color: MARKUP_COLORS[type], text: rangeText(mine),
        contents: '', author, createdAt: Date.now(), replies: [],
      }
      onAnnotationAdd(markup)
      // Cleared once every page has had its look at the selection.
      setTimeout(() => window.getSelection()?.removeAllRanges(), 0)
    }
    document.addEventListener('mouseup', onUp)
    document.addEventListener('touchend', onUp)
    return () => {
      document.removeEventListener('mouseup', onUp)
      document.removeEventListener('touchend', onUp)
    }
  }, [activeMode, pageData, zoom, rotation, pageNumber, onAnnotationAdd, author])

  const isRotated90 = rotation === 90 || rotation === 270

  if (isLoading || !pageData) {
    const box = pagePlaceholder(pdfDoc, pageNumber, zoom, rotation)
    return (
      <div
        style={{ width: box.width, height: box.height }}
        className="bg-gray-100 animate-pulse flex items-center justify-center"
      >
        <span className="text-gray-400 text-sm">{t('page.loading', { n: pageNumber })}</span>
      </div>
    )
  }

  // When rotation is 90 or 270, the displayed width/height swap.
  const renderedW = pageData.width * zoom
  const renderedH = pageData.height * zoom
  const stageWidth  = isRotated90 ? renderedH : renderedW
  const stageHeight = isRotated90 ? renderedW : renderedH
  const effectiveZoom = PDF_RENDER_SCALE * zoom

  // CSS transform: rotate around centre and then shift back so top-left aligns.
  // translateX/Y shift compensates for the origin moving during rotation.
  const rotationStyle: React.CSSProperties = rotation === 0 ? {} : {
    transform: `rotate(${rotation}deg)`,
    transformOrigin: 'top left',
    // After rotating, translate so the element stays in its layout box.
    ...(rotation === 90  && { transform: `rotate(90deg) translateY(-${renderedH}px)` }),
    ...(rotation === 180 && { transform: `rotate(180deg) translate(-${renderedW}px, -${renderedH}px)` }),
    ...(rotation === 270 && { transform: `rotate(270deg) translateX(-${renderedW}px)` }),
  }

  const handleStageClick = (e: Konva.KonvaEventObject<MouseEvent | Event>) => {
    const stage = e.target.getStage()
    const pos = stage?.getPointerPosition()
    // A click on the page itself — the stage or the page picture — as opposed
    // to on a stamp or a resize handle. The stamp tool stays armed after each
    // placement, so the stamp just placed must be selectable and resizable
    // without every click on it stamping a new one on top.
    const onPage = e.target === stage || e.target.getLayer() === pageLayerRef.current

    if (pos && activeMode === 'stamp' && pendingStamp) {
      if (!onPage) return
      const stored = toStoredCoords(pos.x, pos.y, effectiveZoom)
      const { width, height } = pendingStamp
      onAnnotationAdd({
        type: 'stamp',
        page: pageNumber,
        x: stored.x - width / 2,
        y: stored.y - height / 2,
        width,
        height,
        rotation: 0,
        src: pendingStamp.src,
        presetId: pendingStamp.presetId,
      })
      return
    }

    if (pos && activeMode === 'fill') {
      if (!onPage) return
      const at = toStoredCoords(pos.x, pos.y, effectiveZoom)
      if (fillTool === 'text' || fillTool === 'date') {
        const text = fillTool === 'date' ? todayText() : ''
        const size = textBox(text, FILL_TEXT_SIZE)
        // The click is where the line of text starts, at its middle.
        onAnnotationAdd({ type: 'fill', mark: 'text', text, fontSize: FILL_TEXT_SIZE, color: '#000000', page: pageNumber, x: at.x, y: at.y - size.height / 2, ...size, rotation: 0 })
      } else {
        const h = FILL_MARK_SIZE, w = fillTool === 'line' ? h * 3 : h
        onAnnotationAdd({ type: 'fill', mark: fillTool, text: '', fontSize: 0, color: '#000000', page: pageNumber, x: at.x - w / 2, y: at.y - h / 2, width: w, height: h, rotation: 0 })
      }
      return
    }

    if (pos && activeMode === 'note') {
      if (!onPage) return
      const stored = toStoredCoords(pos.x, pos.y, effectiveZoom)
      onAnnotationAdd({
        type: 'note', page: pageNumber,
        x: stored.x, y: stored.y, width: NOTE_SIZE, height: NOTE_SIZE, rotation: 0,
        color: MARKUP_COLORS.note, contents: '', author, createdAt: Date.now(), replies: [],
      })
      return
    }

    if (pos && activeMode === 'signature' && pendingSignature) {
      const stored = toStoredCoords(pos.x, pos.y, effectiveZoom)
      onAnnotationAdd({
        type: 'signature',
        page: pageNumber,
        x: stored.x - 75,
        y: stored.y - 25,
        width: 150,
        height: 50,
        rotation: 0,
        src: pendingSignature,
      })
      return
    }

    if (e.target === stage) {
      onAnnotationSelect(null)
    }
  }

  const cursor =
    (activeMode === 'stamp' && pendingStamp) ||
    (activeMode === 'signature' && pendingSignature) ||
    activeMode === 'note' ||
    activeMode === 'fill' ||
    activeMode === 'pen' ||
    activeMode === 'rectangle' ||
    activeMode === 'redactArea' ||
    activeMode === 'signArea'
      ? 'crosshair'
      : 'default'

  // ── Drawing handlers (pen / rectangle) ─────────────────────────────────────
  // Mouse and touch both go through the same handlers; Konva normalizes the
  // pointer position via stage.getPointerPosition(), so the event payload only
  // matters for the stage reference.
  type PointerEvt = Konva.KonvaEventObject<MouseEvent | TouchEvent>
  const getPointerStored = (e: PointerEvt): { x: number; y: number } | null => {
    const stage = e.target.getStage()
    const pos = stage?.getPointerPosition()
    if (!pos) return null
    return toStoredCoords(pos.x, pos.y, effectiveZoom)
  }

  const handleMouseDown = (e: PointerEvt) => {
    if (activeMode === 'pen') {
      const p = getPointerStored(e)
      if (!p) return
      const next: PenDraw = { kind: 'pen', points: [p.x, p.y] }
      draftRef.current = next
      setDraft(next)
    } else if (activeMode === 'rectangle' || activeMode === 'redactArea' || activeMode === 'signArea') {
      const p = getPointerStored(e)
      if (!p) return
      const next: RectDraw = { kind: 'rect', x: p.x, y: p.y, w: 0, h: 0 }
      draftRef.current = next
      setDraft(next)
    }
  }

  const handleMouseMove = (e: PointerEvt) => {
    const d = draftRef.current
    if (!d) return
    const p = getPointerStored(e)
    if (!p) return
    if (d.kind === 'pen') {
      const next: PenDraw = { kind: 'pen', points: [...d.points, p.x, p.y] }
      draftRef.current = next
      setDraft(next)
    } else {
      const next: RectDraw = { kind: 'rect', x: d.x, y: d.y, w: p.x - d.x, h: p.y - d.y }
      draftRef.current = next
      setDraft(next)
    }
  }

  const handleMouseUp = commitDraft

  const isDrawing = activeMode === 'pen' || activeMode === 'rectangle' || activeMode === 'redactArea' || activeMode === 'signArea'

  // ── Ctrl+drag region → OCR → clipboard ─────────────────────────────────────
  // Active only in view/select mode (not while a markup tool is selected) and
  // only for mouse + Ctrl, so it never interferes with normal clicks or touch.
  const regionTrigger = (e: PointerEvt) =>
    !isDrawing && !!onRegionCopy && (activeMode === null || activeMode === 'select') &&
    e.evt instanceof MouseEvent && e.evt.ctrlKey

  const startRegion = (e: PointerEvt) => {
    const p = getPointerStored(e)
    if (!p) return
    const r: Region = { x: p.x, y: p.y, w: 0, h: 0 }
    regionRef.current = r; setRegion(r)
  }
  const updateRegion = (e: PointerEvt) => {
    const r = regionRef.current
    if (!r) return
    const p = getPointerStored(e)
    if (!p) return
    const next: Region = { x: r.x, y: r.y, w: p.x - r.x, h: p.y - r.y }
    regionRef.current = next; setRegion(next)
  }
  // finishRegion is the useCallback defined in the hooks section above.

  // Combined Stage pointer handlers: markup drawing when a tool is active,
  // otherwise Ctrl+drag region selection.
  const onStageDown = (e: PointerEvt) => { if (isDrawing) handleMouseDown(e); else if (regionTrigger(e)) startRegion(e) }
  const onStageMove = (e: PointerEvt) => { if (draftRef.current) handleMouseMove(e); else if (regionRef.current) updateRegion(e) }
  const onStageUp   = ()             => { if (draftRef.current) commitDraft(); else if (regionRef.current) finishRegion() }

  // Shared by the pdfjs text layer and the OCR text layer: turn an inline text
  // edit into a `textEdit` annotation. The patch is filled with the region's
  // sampled background colour (not plain white) so it blends into coloured /
  // off-white / scanned paper; falls back to white if the canvas can't be read.
  const commitTextEdit = (edit: TextEditCommit) => {
    // Index into the canvas in its own pixel space: canvas px = PDF points ×
    // the scale the page was actually rasterized at (not the logical scale).
    const px = pageData.renderScale
    const background =
      sampleBackgroundColor(
        pageData.canvas,
        edit.x * px,
        edit.y * px,
        edit.width * px,
        edit.height * px,
      ) ?? '#FFFFFF'
    onAnnotationAdd({
      type: 'textEdit',
      page: pageNumber,
      x: edit.x,
      y: edit.y,
      width: edit.width,
      height: edit.height,
      rotation: 0,
      text: edit.text,
      fontSize: edit.fontSize,
      color: '#000000',
      background,
    })
  }

  // Click an un-recognized page four times quickly (not while a drawing or
  // placement tool is active) to OCR it, with the scanning animation radiating
  // from the click. `event.detail` is the consecutive-click count, so the 4th
  // rapid click arrives as a click event with detail === 4 — no manual timer.
  //
  // Four rather than three because three is the browser's own select-a-paragraph
  // gesture: on a page that *does* have text, the third click selects a line and
  // starting OCR on top of that is not what the reader asked for.
  const handleQuadClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.detail !== 4) return
    if (!onOcrRequest || ocrResult || ocrActive) return
    if (!(activeMode === null || activeMode === 'select')) return
    const rect = e.currentTarget.getBoundingClientRect()
    setOcrOrigin({ x: e.clientX - rect.left, y: e.clientY - rect.top })
    onOcrRequest(pageNumber)
  }

  const readableText = hasPdfText || hasHwpText || !!(ocrResult && ocrResult.words.length > 0)

  // A click on a highlight opens its comment; a click elsewhere on the page
  // closes the one that is open. Found by position, because the text layer
  // lies over the marks (they must not block selecting text through them).
  const handlePageClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    handleQuadClick(e)
    if (!(activeMode === null || activeMode === 'select')) return
    // A click on the Konva stage is the stage's (handleStageClick). Konva acts
    // on pointerup, before this click arrives: a note placed by that very
    // click is selected by then, and would be closed again here.
    if ((e.target as Element).closest?.('.konvajs-content')) return
    if (e.detail > 1 || !window.getSelection()?.isCollapsed) return
    const box = e.currentTarget.getBoundingClientRect()
    const p = fromDisplayed(e.clientX - box.left, e.clientY - box.top, renderedW, renderedH, rotation)
    const px = p.x / effectiveZoom, py = p.y / effectiveZoom
    const mark = redactMarks.find(m => m.rects.some(r => px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height))
    const hit = mark ?? commentAt(pageMarkups, pageNumber, px, py)
    if (hit) onAnnotationSelect(hit.id)
    else if (selectedId && (pageComments.some(c => c.id === selectedId) || fillItems.some(f => f.id === selectedId) || redactMarks.some(m => m.id === selectedId))) onAnnotationSelect(null)
  }

  // The outer div holds the layout box (swapped dimensions for 90/270).
  // The inner Stage is rendered at the original orientation and rotated via CSS.
  return (
    <div
      ref={pageRef}
      onClick={handlePageClick}
      // `clip`, not `hidden`: a hidden box is still a scroll container, and
      // scrollIntoView on a search match inside it scrolled the box itself —
      // see PdfTextLayer.
      style={{ width: stageWidth, height: stageHeight, overflow: 'clip', position: 'relative' }}
      role="group"
      aria-label={t('page.a11yPage', { n: pageNumber })}
      // Which page the pointer is over — where Ctrl+V pastes (see App).
      {...{ [PAGE_ATTR]: pageNumber }}
    >
      {/* A page with no text is a picture, and a picture of a document is
          nothing at all to someone using a screen reader — the canvas has no
          text to expose and no name of its own. Saying what it is, and that OCR
          can turn it into words, is the difference between an empty document
          and a document that needs one more step. */}
      {/* A heading per page, so the H key moves page to page — the only
          structure a paginated document has, and the way screen reader users
          skim. Hidden: the page number is already painted in the panel and the
          counter. */}
      <h2 className="sr-only">{t('page.a11yPage', { n: pageNumber })}</h2>
      {!readableText && (
        <p className="sr-only">{t('page.a11yImageOnly', { n: pageNumber })}</p>
      )}
      {/* The canvas is either duplicated by the text layer above it or carries
          nothing readable at all, so it is never worth announcing on its own. */}
      <div aria-hidden style={{ position: 'absolute', top: 0, left: 0, ...rotationStyle, ...(checkerboard ? CHECKERBOARD : null) }}>
        <Stage
          width={renderedW}
          height={renderedH}
          onClick={handleStageClick}
          onTap={handleStageClick}
          // Mouse handlers are always attached: they route to markup drawing or
          // Ctrl+drag region selection internally (and ignore plain clicks).
          onMouseDown={onStageDown}
          onMouseMove={onStageMove}
          onMouseUp={onStageUp}
          // Touch equivalents — markup only (region selection is mouse+Ctrl).
          onTouchStart={isDrawing ? handleMouseDown : undefined}
          onTouchMove={isDrawing ? handleMouseMove : undefined}
          onTouchEnd={isDrawing ? handleMouseUp : undefined}
          style={{ cursor }}
        >
          <Layer ref={pageLayerRef}>
            <KonvaImage
              image={animated ?? pageData.canvas}
              x={0}
              y={0}
              width={renderedW}
              height={renderedH}
              // Konva calls preventDefault() on a touchstart that lands on a
              // shape with this on (every shape's default), and the picture
              // covers the whole page: on a phone a swipe on the page never
              // scrolled, only one in the grey margin did. The pen and the
              // rectangle still hold the page so a stroke does not scroll it.
              preventDefault={isDrawing}
            />
          </Layer>
          {/* Only on pages that have annotations. Every Konva layer allocates a
              scene canvas (page size × dpr) and a hit canvas, whether or not
              anything is drawn on it — ~3.5 MB per A4 page at fit-page and
              ~22 MB at fit-width, for the many pages that have none. */}
          {layerAnnotations.length > 0 && (
            <AnnotationLayer
              annotations={layerAnnotations}
              selectedId={selectedId}
              effectiveZoom={effectiveZoom}
              stageWidth={renderedW}
              stageHeight={renderedH}
              onSelect={onAnnotationSelect}
              onUpdate={onAnnotationUpdate}
            />
          )}
          {/* In-progress drawing preview */}
          {draft && (
            <Layer listening={false}>
              {draft.kind === 'pen' ? (
                <Line
                  points={draft.points.map(p => p * effectiveZoom)}
                  stroke={PEN_COLOR}
                  strokeWidth={PEN_STROKE_WIDTH * effectiveZoom}
                  opacity={PEN_OPACITY}
                  lineCap="round"
                  lineJoin="round"
                  tension={0.3}
                />
              ) : (
                <Rect
                  x={(draft.w < 0 ? draft.x + draft.w : draft.x) * effectiveZoom}
                  y={(draft.h < 0 ? draft.y + draft.h : draft.y) * effectiveZoom}
                  width={Math.abs(draft.w) * effectiveZoom}
                  height={Math.abs(draft.h) * effectiveZoom}
                  stroke={RECT_COLOR}
                  strokeWidth={RECT_STROKE_WIDTH * effectiveZoom}
                  // A redaction box shows what it will cover.
                  fill={activeMode === 'redactArea' ? 'rgba(0,0,0,0.35)' : activeMode === 'signArea' ? 'rgba(37,99,235,0.15)' : 'transparent'}
                />
              )}
            </Layer>
          )}
          {/* Ctrl+drag region selection (yellow highlighter) */}
          {region && (
            <Layer listening={false}>
              <Rect
                x={(region.w < 0 ? region.x + region.w : region.x) * effectiveZoom}
                y={(region.h < 0 ? region.y + region.h : region.y) * effectiveZoom}
                width={Math.abs(region.w) * effectiveZoom}
                height={Math.abs(region.h) * effectiveZoom}
                fill={PEN_COLOR}
                opacity={0.3}
                stroke={PEN_COLOR}
                strokeWidth={1}
              />
            </Layer>
          )}
        </Stage>
        <CommentMarks markups={pageMarkups} scale={effectiveZoom} selectedId={selectedId} width={renderedW} height={renderedH} />
        <RedactMarks marks={redactMarks} selectedId={selectedId} scale={effectiveZoom} width={renderedW} height={renderedH} />
        <CompareMarks marks={compare.marks.get(pageNumber) ?? NO_MARKS} active={compare.active} scale={effectiveZoom} width={renderedW} height={renderedH} />
      </div>

      {/* Region OCR busy badge */}
      {regionBusy && (
        <div className="wz-ocr-badge no-print" style={{ position: 'absolute', top: 8, left: 8 }}>
          <span className="wz-ocr-badge-dot" />
          {t('region.recognizing')}
        </div>
      )}

      {/* Selectable text overlay — shown when no tool is active (so it doesn't
          steal drag events from drawing/placement tools), OR whenever there are
          search highlights to render on this page.
          In editor mode, double-clicking a text span opens an edit prompt
          and creates a text-patch annotation. */}
      {kind === 'pdf' && (activeMode === null || activeMode === 'select' || isMarkupMode(activeMode) || activeMode === 'redact' || (searchHighlights && searchHighlights.length > 0)) && (
        <PdfTextLayer
          pdfDoc={pdfDoc}
          pageNumber={pageNumber}
          scale={effectiveZoom}
          rotation={rotation}
          width={stageWidth}
          height={stageHeight}
          highlights={searchHighlights}
          onEditCommit={appMode === 'editor' ? commitTextEdit : undefined}
          onTextPresence={setHasPdfText}
        />
      )}
      {/* HWP native selectable text — replaces OCR for HWP pages that carry text. */}
      {hasHwpText && (
        <OcrTextLayer
          words={hwpWords!}
          scale={effectiveZoom}
          width={stageWidth}
          height={stageHeight}
          rotation={rotation}
          highlights={searchHighlights}
          reveal={false}
        />
      )}
      {/* OCR text — skipped when HWP native text is already shown (avoids overlap). */}
      {!hasHwpText && ocrResult && ocrResult.words.length > 0 && (
        <OcrTextLayer
          words={ocrResult.words}
          scale={effectiveZoom}
          width={stageWidth}
          height={stageHeight}
          rotation={rotation}
          // Search numbers a PDF page's own text items when it has any
          // (useSearch), so on such a page the indices are not OCR words —
          // applied here they lit unrelated words beside the real hits.
          highlights={kind === 'pdf' && hasPdfText ? undefined : searchHighlights}
          onEditCommit={appMode === 'editor' ? commitTextEdit : undefined}
          reveal={revealOcr}
        />
      )}
      <FillLayer items={fillItems} selectedId={selectedId} scale={effectiveZoom} rotation={rotation}
        width={stageWidth} height={stageHeight} onSelect={onAnnotationSelect} />
      {kind === 'pdf' && (
        <FormLayer pdfDoc={pdfDoc} pageNumber={pageNumber} scale={effectiveZoom} rotation={rotation}
          width={stageWidth} height={stageHeight} values={formValues} />
      )}
      {pageComments.length > 0 && (
        <PageComments comments={pageComments} selectedId={selectedId} scale={effectiveZoom}
          width={renderedW} height={renderedH} rotation={rotation}
          onSelect={onAnnotationSelect} onUpdate={onAnnotationUpdate} />
      )}
      {/* Scanning animation while OCR recognizes this page. A double-click
          origin radiates a ripple from the click; otherwise a top→bottom sweep. */}
      {ocrActive && (
        <div
          className="wz-ocr-scanning no-print"
          style={{ position: 'absolute', top: 0, left: 0, width: stageWidth, height: stageHeight }}
        >
          {ocrOrigin ? (
            <div className="wz-ocr-radial" style={{ left: ocrOrigin.x, top: ocrOrigin.y }} />
          ) : (
            <div className="wz-ocr-scanline" />
          )}
          <span className="wz-ocr-badge">
            <span className="wz-ocr-badge-dot" />
            {t('ocr.recognizing')}
          </span>
        </div>
      )}
    </div>
  )
}

// React.memo with default shallow compare — skips re-renders when only
// unrelated state in App changes (e.g. modal toggles).
export const PdfPage = memo(PdfPageInner)
