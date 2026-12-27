import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { openHelp } from '../utils/openHelp'
import type { ViewMode, AppMode } from '../types/viewModes'
import type { ViewerDoc } from '../types/viewerDoc'
import { isVolatile, type Annotation, type ActiveMode, isMarkupMode } from '../types/annotation'

interface GlobalShortcutsDeps {
  pdfDoc: ViewerDoc | null
  /** A reflowing document (Markdown / mail) is open — it has no ViewerDoc but
   *  can still be presented fullscreen. */
  flowDoc: boolean
  viewMode: ViewMode
  appMode: AppMode
  activeMode: ActiveMode
  annotations: Annotation[]
  selectedId: string | null
  /** Page in view — where Shift+F5 starts the presentation. */
  currentPage: number
  setViewMode: (mode: ViewMode) => void
  setShowSearch: (show: boolean) => void
  /** Enter presentation mode, opening on `startPage`. Shared with the toolbar. */
  onEnterFullscreen: (startPage: number) => void
  fileInputRef: RefObject<HTMLInputElement | null>
  removeAnnotation: (id: string) => void
  clearMarkups: () => void
  setActiveMode: (mode: ActiveMode) => void
  /** Select an annotation (or none). Used to keep a stamp selected after Esc. */
  selectAnnotation?: (id: string | null) => void
  /** OCR the page in view. */
  onRunOcr: () => void
  /** OCR every page. */
  onRunOcrAll: () => void
  /** Start or stop reading aloud. Absent outside the desktop build. */
  onToggleSpeech?: () => void
  /** Moving through what is being read. Absent when nothing is being read. */
  onSpeechPrevious?: () => void
  onSpeechNext?: () => void
  onSpeechPlayPause?: () => void
  /** Pause reading aloud — set only while it is actually speaking (Esc). */
  onSpeechPause?: () => void
  /** Undo / redo annotation and page edits. Absent where there is no history. */
  onUndo?: () => void
  onRedo?: () => void
  /** Ctrl+S — save the open document. Absent where there is nothing to save. */
  onSave?: () => void
  /**
   * False where printing is not allowed (a private deployment). Ctrl+P is then
   * swallowed rather than passed on: the browser's own print of the page is a
   * "save as PDF" too.
   */
  canPrint?: boolean
  /**
   * A private viewer (services/privateMode.ts): nothing is opened, changed or
   * saved from the keyboard either. Ctrl+S and Ctrl+O are swallowed rather
   * than passed on — the browser's own "save page as" and "open file" are
   * exactly the save and open this mode forbids — and undo/redo, stamp
   * copy/cut/paste and the 1 / 2 markup tools do nothing. Viewing keys (zoom,
   * find, F5, OCR) keep working; Ctrl+C still copies selected text.
   */
  readOnly?: boolean
  /**
   * Ctrl+C / Ctrl+X / Ctrl+V on stamps, signatures and text edits. Each returns
   * whether it did anything: when it did not (no stamp selected, or text is
   * selected), the key is left alone so copying document text still works.
   */
  onCopyAnnotation?: () => boolean
  onCutAnnotation?: () => boolean
  onPasteAnnotation?: () => boolean
}

/**
 * How long a second `r` still counts as a double press.
 *
 * The single-press action is deliberately delayed by this much, rather than run
 * immediately and then corrected: OCR takes seconds, so a third of one is
 * imperceptible, whereas running the current page and *then* the whole document
 * would recognize the visible page twice.
 */
const DOUBLE_PRESS_MS = 350

/**
 * Global keyboard shortcuts. A single capture-phase listener covers every
 * shortcut so we don't have to reason about ordering between multiple
 * `window.addEventListener` calls — and, crucially, so `stopImmediatePropagation`
 * on the ESC two-step actually blocks FullscreenView's own window listener.
 *
 * Shortcuts: F1 help, Ctrl+P print, Ctrl+F find, F2 open, F5 fullscreen from
 * the first page (Shift+F5 from the page in view),
 * Delete/Backspace remove selection, ESC (two-step: clear markups → exit
 * fullscreen), 1 pen, 2 rectangle, R OCR this page (RR the whole document),
 * S read aloud, and while reading Alt+← / Alt+→ / Alt+Space to move through it.
 */
export function useGlobalShortcuts(deps: GlobalShortcutsDeps) {
  // Set while waiting to see whether an `r` becomes `rr`.
  const ocrTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => { if (ocrTimer.current) clearTimeout(ocrTimer.current) }, [])

  // The listener is registered ONCE and reads the latest values from here.
  // It used to be an effect keyed on the handler's inputs — which include
  // callbacks App rebuilds on every render and the page in view, which changes
  // on every scroll — so the capture-phase keydown listener was torn down and
  // re-added constantly, and the deps it did list were incomplete (hidden
  // behind an exhaustive-deps disable). Updated in a layout effect so it is
  // current before any key event can arrive.
  const latest = useRef(deps)
  useLayoutEffect(() => { latest.current = deps })

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const {
        pdfDoc, flowDoc, viewMode, appMode, activeMode, annotations, selectedId, currentPage,
        setViewMode, setShowSearch, onEnterFullscreen, fileInputRef,
        removeAnnotation, clearMarkups, setActiveMode, selectAnnotation,
        onRunOcr, onRunOcrAll, onToggleSpeech,
        onSpeechPrevious, onSpeechNext, onSpeechPlayPause, onSpeechPause, onUndo, onRedo, onSave, canPrint = true,
        readOnly = false, onCopyAnnotation, onCutAnnotation, onPasteAnnotation,
      } = latest.current
      const tgt = e.target as HTMLElement | null
      // A picture dialog keeps its keys: this listener runs first (capture), and
      // Ctrl+Z, Delete or S meant for the dialog would act on the page behind it.
      if (tgt?.closest?.('[data-wz-keys="own"]')) return
      const inInput = !!tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)

      // ── Esc while reading aloud: pause ───────────────────────────────────
      // Esc is the key everyone reaches for to make something stop. While the
      // document is being read it pauses the voice and does nothing else — not
      // clearing markup, not leaving the presentation — so a second Esc, with
      // the voice paused, does what Esc otherwise does. Captured here first,
      // so the fullscreen views never see this one.
      if (e.key === 'Escape' && onSpeechPause && !inInput) {
        e.preventDefault()
        e.stopImmediatePropagation()
        onSpeechPause()
        return
      }

      // ── App-level shortcuts (work regardless of pdf state) ─────────────────
      if (e.key === 'F1') {
        // Help: open in user's default browser (Electron via IPC + shell;
        // web fallback opens a new tab pointing at the same static asset).
        // Korean locale → help.html, everything else → help.en.html.
        e.preventDefault()
        openHelp()
        return
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'p') {
        e.preventDefault()
        if (!canPrint) return
        document.dispatchEvent(new CustomEvent('wz-print'))
        return
      }
      if (readOnly && (e.ctrlKey || e.metaKey) && !e.altKey && (e.code === 'KeyS' || e.code === 'KeyO' || /^[so]$/i.test(e.key))) {
        e.preventDefault()
        return
      }
      // Ctrl/Cmd+F → open the find bar (replaces the browser's native find).
      // Highlighting is single-view only, so switch out of grid/spread.
      if ((e.ctrlKey || e.metaKey) && e.key === 'f' && (pdfDoc || flowDoc) && viewMode !== 'fullscreen') {
        e.preventDefault()
        if (viewMode === 'grid' || viewMode === 'spread') setViewMode('single')
        setShowSearch(true)
        return
      }
      // Ctrl+S saves — also from inside the Markdown editor's text area, which
      // is where a writer's hand goes for it. The toolbar button says so.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's' && onSave && viewMode !== 'fullscreen') {
        e.preventDefault()
        onSave()
        return
      }
      // Ctrl+Z undoes, Ctrl+Y or Ctrl+Shift+Z redoes — not while typing, where
      // the field's own undo applies, and not while presenting.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !inInput && viewMode !== 'fullscreen' && !readOnly) {
        const k = e.key.toLowerCase()
        if (k === 'z' && !e.shiftKey && onUndo) { e.preventDefault(); onUndo(); return }
        if (((k === 'z' && e.shiftKey) || k === 'y') && onRedo) { e.preventDefault(); onRedo(); return }
        // Copy / cut / paste a stamp. Only claimed when there is one to act on,
        // so Ctrl+C on selected document text still copies the text.
        if (!e.shiftKey) {
          if (k === 'c' && onCopyAnnotation?.()) { e.preventDefault(); return }
          if (k === 'x' && onCutAnnotation?.()) { e.preventDefault(); return }
          if (k === 'v' && onPasteAnnotation?.()) { e.preventDefault(); return }
        }
      }
      if (e.key === 'F2' && viewMode !== 'fullscreen') {
        e.preventDefault()
        if (!readOnly) fileInputRef.current?.click()
        return
      }
      if (e.key === 'F5' && (pdfDoc || flowDoc) && viewMode !== 'fullscreen') {
        e.preventDefault()
        // F5 starts from the beginning, Shift+F5 from where the reader is — a
        // presenter who stopped on slide 12 to take a question resumes there.
        // Shift+F5 is PowerPoint's key for it; Alt+F5 (ours before 1.28.1)
        // still works, so that habit does not suddenly jump to slide 1.
        onEnterFullscreen(e.shiftKey || e.altKey ? currentPage : 1)
        return
      }
      // ── Moving through what is being read ────────────────────────────────
      // Deliberately modifier combinations rather than bare letters. A screen
      // reader in browse mode swallows single letters as its own quick-nav keys
      // (in NVDA `s` is "next separator", `r` "next radio button"), so a plain
      // letter would never reach the app for the readers these controls exist
      // for. Alt+arrow is free in every mode.
      //
      // Only bound while something is being read, so Alt+Left keeps whatever it
      // otherwise means the rest of the time.
      if (e.altKey && !e.ctrlKey && !e.metaKey && !inInput) {
        if (e.key === 'ArrowLeft' && onSpeechPrevious) {
          e.preventDefault(); onSpeechPrevious(); return
        }
        if (e.key === 'ArrowRight' && onSpeechNext) {
          e.preventDefault(); onSpeechNext(); return
        }
        if (e.key === ' ' && onSpeechPlayPause) {
          e.preventDefault(); onSpeechPlayPause(); return
        }
      }

      // Letter shortcuts are case-insensitive. They fire bare **or with Alt**,
      // for the reason given above: a screen reader in browse mode keeps the
      // bare letter for its own quick-nav, so `S` alone never reaches the app
      // for the readers read-aloud exists for. Alt+S and Alt+R do the same
      // thing and pass straight through. Ctrl and Cmd stay excluded, so Ctrl+R
      // (reload) and Ctrl+S (save) keep their usual meaning.
      //
      // They are here, above the PDF-only guard below, because reading aloud
      // works for Markdown and mail as well.
      const letter = e.key.length === 1 ? e.key.toLowerCase() : ''
      const plain = !e.ctrlKey && !e.metaKey && !inInput

      if (letter === 's' && plain && onToggleSpeech && (pdfDoc || flowDoc)) {
        e.preventDefault()
        onToggleSpeech()
        return
      }

      // OCR is page-only, and pointless while presenting.
      if (letter === 'r' && plain && pdfDoc && viewMode !== 'fullscreen') {
        e.preventDefault()
        if (ocrTimer.current) {
          // Second press within the window: the whole document, and the pending
          // single-page run is dropped so the visible page is not done twice.
          clearTimeout(ocrTimer.current)
          ocrTimer.current = null
          onRunOcrAll()
        } else {
          ocrTimer.current = setTimeout(() => { ocrTimer.current = null; onRunOcr() }, DOUBLE_PRESS_MS)
        }
        return
      }

      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId && appMode === 'editor') {
        removeAnnotation(selectedId)
        return
      }

      // ── Markup shortcuts — require a PDF and not typing in an input ────────
      if (!pdfDoc || inInput) return

      // In fullscreen, FullscreenView owns the (ZoomIt-style) presenter keymap,
      // so skip the normal-view markup shortcuts (Esc two-step, 1=pen, 2=rect).
      const inPresentation = viewMode === 'fullscreen'

      // ESC two-step priority:
      //   1st press — drawing mode active OR pen/rectangle markups exist:
      //               exit drawing mode + clear all markups (fullscreen stays).
      //   2nd press — nothing to clear, falls through to FullscreenView which
      //               exits fullscreen.
      // Keyboard Lock API (in FullscreenView) keeps the browser from
      // auto-exiting fullscreen on ESC, giving this handler first crack.
      // Esc puts the stamp down: the stamp tool stays armed after each stamp
      // (so pages can be stamped one after another), and this is how it ends.
      const armedTool = activeMode === 'stamp' || activeMode === 'note' || activeMode === 'fill'
        || activeMode === 'redact' || activeMode === 'redactArea' || activeMode === 'signArea' || isMarkupMode(activeMode)
      if (e.key === 'Escape' && !inPresentation && armedTool) {
        e.preventDefault()
        e.stopImmediatePropagation()
        setActiveMode('select')
        // Changing mode clears the selection; the stamp just placed stays
        // selected, so Ctrl+C right after Esc copies it.
        if (selectedId) selectAnnotation?.(selectedId)
        return
      }
      if (e.key === 'Escape' && !inPresentation) {
        const drawingMode = activeMode === 'pen' || activeMode === 'rectangle'
        const hasMarkups  = annotations.some(isVolatile)
        if (drawingMode || hasMarkups) {
          e.preventDefault()
          e.stopImmediatePropagation()
          if (drawingMode) setActiveMode(null)
          if (hasMarkups)  clearMarkups()
          return
        }
      }

      // "1" → highlighter pen, "2" → red rectangle. Toggle off when re-pressed.
      if (readOnly) return
      if (e.key === '1' && !inPresentation) {
        setActiveMode(activeMode === 'pen' ? null : 'pen')
        return
      }
      if (e.key === '2' && !inPresentation) {
        setActiveMode(activeMode === 'rectangle' ? null : 'rectangle')
        return
      }
    }
    // Capture phase ensures App's handler runs BEFORE FullscreenView's window
    // listener, so stopImmediatePropagation() above actually blocks it.
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
}
