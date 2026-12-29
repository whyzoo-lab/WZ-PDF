import { useState, useRef, useEffect, useCallback, useMemo, memo } from 'react'
import type { OcrWord } from '../../types/ocr'
import { highlightParts, partBox } from '../../services/highlightParts'
import type { TextLayerHighlight, TextEditCommit } from './PdfTextLayer'

interface OcrTextLayerProps {
  words: OcrWord[]
  /** Effective display scale (PDF_RENDER_SCALE * zoom). */
  scale: number
  /** The page as shown (turned box), CSS px. */
  width: number
  height: number
  /** The view's rotation; the words are placed on the unrotated page and turned with it. */
  rotation?: number
  highlights?: TextLayerHighlight[]
  /** When provided (editor mode), double-clicking a recognized region opens an
   *  inline editor; committing fires this with the new text and the region's
   *  bounds (already in PDF points). Omit to keep the layer selection-only. */
  onEditCommit?: (edit: TextEditCommit) => void
  /** Play the staggered reveal flash on mount. True for OCR (signals recognition
   *  finished); pass false for always-present native text (e.g. HWP) so it doesn't
   *  flash on every page scroll. Default true. */
  reveal?: boolean
}

const pct = (share: number) => `${+(share * 100).toFixed(3)}%`

/**
 * Transparent, positioned text overlay built from OCR words. Mirrors
 * PdfTextLayer's contract: one <span> per item, in order, so highlight item
 * indices map to span indices. Spans are selectable/copyable; text is
 * transparent so only the painted canvas underneath is visible.
 *
 * Editor mode: when `onEditCommit` is set, double-clicking a recognized region
 * swaps it for an inline <input>. Because OCR words already carry PDF-point
 * bounds, the commit passes them straight through (no CSS→PDF conversion).
 */
export const OcrTextLayer = memo(function OcrTextLayer({ words, scale, width, height, rotation = 0, highlights, onEditCommit, reveal = true }: OcrTextLayerProps) {
  const parts = useMemo(() => highlightParts(highlights), [highlights])

  // Bring the current match into view, once per match: scrolling on every
  // render held the reader at it (see PdfTextLayer).
  const layerRef = useRef<HTMLDivElement>(null)
  const scrolledToRef = useRef<number | null>(null)
  const active = highlights?.find(h => h.active)
  const activeIndex = active?.index ?? null
  const activeItem = active?.itemStart ?? null
  useEffect(() => {
    if (activeIndex === null || activeItem === null) { scrolledToRef.current = null; return }
    const span = layerRef.current?.children[activeItem]
    if (!span || scrolledToRef.current === activeIndex) return
    scrolledToRef.current = activeIndex
    // The word, not its line: zoomed in, the line can be wider than the view.
    const target = span.querySelector('.wz-search-hl-active') ?? span
    target.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  }, [activeIndex, activeItem, words])

  const [editing, setEditing] = useState<number | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  // Auto-focus + select-all when the inline editor opens.
  useEffect(() => {
    if (editing === null) return
    const id = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true })
      inputRef.current?.select()
    })
    return () => window.cancelAnimationFrame(id)
  }, [editing])

  const commit = useCallback(() => {
    if (editing === null || !onEditCommit) { setEditing(null); return }
    const w = words[editing]
    const newText = inputRef.current?.value ?? ''
    if (w && newText && newText !== w.text) {
      onEditCommit({
        text: newText,
        x: w.x,
        y: w.y,
        width: w.width,
        height: w.height,
        fontSize: w.height * 0.85, // OCR box height ≈ glyph height + a little leading
      })
    }
    setEditing(null)
  }, [editing, onEditCommit, words])

  const cancel = useCallback(() => setEditing(null), [])
  const editable = !!onEditCommit

  return (
    <div
      ref={layerRef}
      className="pdf-text-layer no-print"
      // Turned by the same CSS as the pdf.js layer (index.css): without it the
      // words stayed upright over a turned page.
      data-main-rotation={rotation}
      style={{
        // `clip`, not `hidden` — see PdfTextLayer: a hidden box can be scrolled.
        position: 'absolute', top: 0, left: 0, overflow: 'clip', pointerEvents: 'none',
        width: rotation % 180 === 0 ? width : height,
        height: rotation % 180 === 0 ? height : width,
      }}
    >
      {words.map((w, i) => {
        const cls = ['wz-ocr-span']
        if (editable) cls.push('wz-ocr-editable')
        // One-shot reveal flash that plays when the layer first mounts (i.e.
        // right after recognition completes), staggered so the regions light up
        // in reading order. Capped so large pages still finish quickly. Skipped
        // for always-present native text (HWP) so it doesn't flash on scroll.
        if (reveal) cls.push('wz-ocr-reveal')
        return (
          <span
            key={i}
            className={cls.join(' ')}
            onDoubleClick={editable ? (e) => { e.preventDefault(); e.stopPropagation(); setEditing(i) } : undefined}
            style={{
              position: 'absolute',
              left: w.x * scale,
              top: w.y * scale,
              width: w.width * scale,
              height: w.height * scale,
              fontSize: w.height * scale,
              lineHeight: 1,
              color: 'transparent',
              whiteSpace: 'pre',
              cursor: editable ? 'text' : 'text',
              pointerEvents: 'auto',
              userSelect: 'text',
              animationDelay: `${Math.min(i * 0.04, 0.6)}s`,
            }}
          >
            {w.text}
            {/* Boxes, not a wrapped word: this text only approximates the
                glyphs under it, the word's place in the box is known. */}
            {parts.get(i)?.map((p, k) => {
              const { left, width: share } = partBox(w.text, p.from, p.to, w)
              return (
                <mark
                  key={k}
                  aria-hidden
                  className={p.active ? 'wz-search-hl wz-search-hl-active' : 'wz-search-hl'}
                  style={{ position: 'absolute', top: 0, height: '100%', left: pct(left), width: pct(share), pointerEvents: 'none' }}
                />
              )
            })}
          </span>
        )
      })}

      {editing !== null && words[editing] && (
        <input
          ref={inputRef}
          type="text"
          defaultValue={words[editing].text}
          onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); commit() }
            else if (e.key === 'Escape') { e.preventDefault(); cancel() }
          }}
          onBlur={commit}
          spellCheck={false}
          onMouseDown={e => e.stopPropagation()}
          style={{
            position: 'absolute',
            left: words[editing].x * scale,
            top: words[editing].y * scale,
            width: Math.max(words[editing].width * scale, 80),
            height: Math.max(words[editing].height * scale, 24),
            fontSize: words[editing].height * scale * 0.9,
            lineHeight: 1,
            padding: '1px 3px',
            margin: 0,
            border: '2px solid #38bdf8',
            borderRadius: 2,
            background: 'rgba(255,255,255,0.98)',
            color: '#000',
            outline: 'none',
            boxShadow: '0 2px 8px rgba(0,0,0,0.25)',
            pointerEvents: 'auto',
            fontFamily: 'sans-serif',
            zIndex: 10,
          }}
        />
      )}
    </div>
  )
})
