import React from 'react'
import type { ViewerDoc, DocKind } from '../../types/viewerDoc'
import { LazyPdfPage } from './LazyPdfPage'
import { SpreadView } from './SpreadView'
import { GridView } from './GridView'
import { FullscreenView } from './FullscreenView'
import type { Annotation, ActiveMode, OmitId, PendingStamp } from '../../types/annotation'
import type { AppMode, ViewMode } from '../../types/viewModes'
import type { SearchMatch } from '../../hooks/useSearch'
import type { TextLayerHighlight } from './PdfTextLayer'
import type { OcrPageResult } from '../../types/ocr'
import { usePageSizes } from '../../hooks/usePageSizes'
import { buildSpreads } from '../../utils/spreadLayout'

interface PdfViewerProps {
  pdfDoc: ViewerDoc
  numPages: number
  zoom: number
  rotation: number
  /** Viewer/Editor toggle — enables text editing on double-click in editor mode. */
  appMode?: AppMode
  /** Which engine produced the document — gates PDF-only features like PdfTextLayer. */
  kind: DocKind
  annotations: Annotation[]
  selectedId: string | null
  activeMode: ActiveMode
  viewMode: ViewMode
  /** Layout to use when entering fullscreen: mirrors the pre-fullscreen view mode. */
  fullscreenLayout: 'single' | 'spread'
  /** First page shown when fullscreen opens (Shift+F5 passes the page in view). */
  fullscreenStartPage?: number
  /** The page being read aloud while presenting: fullscreen turns to it. */
  fullscreenFollowPage?: number | null
  pendingStamp: PendingStamp | null
  pendingSignature: string | null
  onAnnotationSelect: (id: string | null) => void
  onAnnotationUpdate: (id: string, updates: Partial<Annotation>) => void
  onAnnotationAdd: (annotation: OmitId<Annotation>) => void
  onGridPageClick: (pageNumber: number) => void
  onFullscreenExit: () => void
  onCurrentPageChange: (page: number) => void
  /** Active search results (single-view highlighting). */
  search?: { matches: SearchMatch[]; activeIndex: number }
  /** Per-page OCR results (single-view text layer + search). */
  ocrResults?: Map<number, OcrPageResult>
  /** Page currently being recognized (drives the scanning animation). */
  ocrActivePage?: number | null
  /** Request OCR for a page (double-click on an un-recognized page). */
  onOcrRequest?: (page: number) => void
  /** Ctrl+drag region → OCR → clipboard (view mode). Receives recognized text. */
  onRegionCopy?: (text: string) => void
}

function PdfViewerImpl({
  pdfDoc,
  numPages,
  zoom,
  rotation,
  appMode,
  kind,
  annotations,
  selectedId,
  activeMode,
  viewMode,
  fullscreenLayout,
  fullscreenStartPage,
  fullscreenFollowPage = null,
  pendingStamp,
  pendingSignature,
  onAnnotationSelect,
  onAnnotationUpdate,
  onAnnotationAdd,
  ocrActivePage,
  onOcrRequest,
  onRegionCopy,
  onGridPageClick,
  onFullscreenExit,
  onCurrentPageChange,
  search,
  ocrResults,
}: PdfViewerProps) {
  // Group search hits by page → highlight descriptors, marking the active one.
  //
  // Built in two steps so moving to the next match re-renders only the pages
  // it touches. Every page keeps the same array (so its memoised page skips
  // the render) except the one holding the active match; the page that held
  // it before gets its plain array back. Rebuilding every array on each Enter
  // re-rendered every page with a match — its Konva stage and text layer.
  const matches = search?.matches
  const activeIndex = search?.activeIndex ?? -1
  const plainByPage = React.useMemo(() => {
    const map = new Map<number, TextLayerHighlight[]>()
    matches?.forEach((m, i) => {
      const arr = map.get(m.page) ?? []
      arr.push({ itemStart: m.itemStart, itemEnd: m.itemEnd, startChar: m.startChar, endChar: m.endChar, active: false, index: i })
      map.set(m.page, arr)
    })
    return map
  }, [matches])
  const activePage = matches?.[activeIndex]?.page
  const highlightsByPage = React.useMemo(() => {
    if (activePage === undefined) return plainByPage
    const map = new Map(plainByPage)
    map.set(activePage, (plainByPage.get(activePage) ?? []).map(h => (h.index === activeIndex ? { ...h, active: true } : h)))
    return map
  }, [plainByPage, activePage, activeIndex])

  // Two-page rows, cut around pages much wider than the rest. Sizes are read
  // only when a two-page layout is actually on screen.
  const twoUp = viewMode === 'spread' || (viewMode === 'fullscreen' && fullscreenLayout === 'spread')
  const pageSizes = usePageSizes(pdfDoc, twoUp)
  const spreads = React.useMemo(() => buildSpreads(numPages, pageSizes, rotation), [numPages, pageSizes, rotation])

  const sharedAnnotationProps = {
    pdfDoc,
    kind,
    zoom,
    rotation,
    appMode,
    annotations,
    selectedId,
    activeMode,
    pendingStamp,
    pendingSignature,
    onAnnotationSelect,
    onAnnotationUpdate,
    onAnnotationAdd,
    onRegionCopy,
  }

  // ── Single-mode scroll container ref for IntersectionObserver page tracking ──
  const singleScrollRef = React.useRef<HTMLDivElement>(null)

  // Track the most visible page in single mode for the ActionBar page indicator.
  // The observer is held in a ref (not stashed on the DOM node) so cleanup is
  // type-safe and not subject to the node being swapped out by React.
  const obsRef = React.useRef<IntersectionObserver | null>(null)
  React.useEffect(() => {
    if (viewMode !== 'single') return
    onCurrentPageChange(1)
    const timer = setTimeout(() => {
      const container = singleScrollRef.current
      if (!container) return
      const pageEls = Array.from(container.querySelectorAll<HTMLElement>('[data-page-num]'))
      if (pageEls.length === 0) return
      const ratios = new Map<number, number>()
      const obs = new IntersectionObserver(
        entries => {
          entries.forEach(entry => {
            const pn = Number((entry.target as HTMLElement).dataset.pageNum)
            if (entry.intersectionRatio > 0) ratios.set(pn, entry.intersectionRatio)
            else ratios.delete(pn)
          })
          let best = 1, bestRatio = -1
          ratios.forEach((ratio, pn) => {
            if (ratio > bestRatio) { bestRatio = ratio; best = pn }
          })
          // Below scrolling in priority: this re-renders the toolbar and the page list.
          if (bestRatio > 0) React.startTransition(() => onCurrentPageChange(best))
        },
        { root: container, threshold: Array.from({ length: 11 }, (_, i) => i / 10) },
      )
      pageEls.forEach(el => obs.observe(el))
      obsRef.current?.disconnect()
      obsRef.current = obs
    }, 100)
    return () => {
      clearTimeout(timer)
      obsRef.current?.disconnect()
      obsRef.current = null
    }
  // onCurrentPageChange is a stable setState dispatcher; re-running only on
  // view/page-count change is intentional.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode, numPages])

  if (viewMode === 'spread') {
    return <SpreadView {...sharedAnnotationProps} numPages={numPages} spreads={spreads} pageSizes={pageSizes} />
  }

  if (viewMode === 'grid') {
    return (
      <GridView
        pdfDoc={pdfDoc}
        kind={kind}
        numPages={numPages}
        rotation={rotation}
        annotations={annotations}
        onPageClick={onGridPageClick}
      />
    )
  }

  if (viewMode === 'fullscreen') {
    return (
      <FullscreenView
        pdfDoc={pdfDoc}
        kind={kind}
        numPages={numPages}
        annotations={annotations}
        selectedId={selectedId}
        layout={fullscreenLayout}
        spreads={spreads}
        startPage={fullscreenStartPage}
        followPage={fullscreenFollowPage}
        rotation={rotation}
        activeMode={activeMode}
        onAnnotationSelect={onAnnotationSelect}
        onAnnotationUpdate={onAnnotationUpdate}
        onAnnotationAdd={onAnnotationAdd}
        onExit={onFullscreenExit}
        onCurrentPageChange={onCurrentPageChange}
      />
    )
  }

  // Default: single mode (vertically stacked pages, lazy-loaded by viewport)
  return (
    <div ref={singleScrollRef} className="flex flex-col items-center-safe gap-4 py-6 px-4 overflow-auto h-full bg-[var(--wz-canvas)]" id="pdf-single-container">
      {Array.from({ length: numPages }, (_, i) => i + 1).map(pageNum => (
        <div key={pageNum} id={`pdf-page-${pageNum}`} data-page-num={pageNum} className="shadow-xl">
          <LazyPdfPage
            {...sharedAnnotationProps}
            pageNumber={pageNum}
            searchHighlights={highlightsByPage.get(pageNum)}
            ocrResult={ocrResults?.get(pageNum)}
            ocrActive={ocrActivePage === pageNum}
            onOcrRequest={onOcrRequest}
          />
        </div>
      ))}
    </div>
  )
}

/**
 * Memoised: every prop App passes is already stable (memoised callbacks, the
 * memoised search), so this skips re-rendering the whole page list — one
 * wrapper per page — on everything in App that has nothing to do with it:
 * the page in view changing, read-aloud ticking, toasts, OCR progress.
 */
export const PdfViewer = React.memo(PdfViewerImpl)
